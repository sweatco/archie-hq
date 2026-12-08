import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { SignJWT, exportJWK, generateKeyPair, type CryptoKey, type JWK } from 'jose';
import { readAccessConfig, verifyAccessAssertion, type AccessConfig } from '../access-assertion.js';

const ISSUER = 'https://acme.cloudflareaccess.com';
const AUDIENCE = 'aud-tag-123';
const KID = 'access-key-1';
const config: AccessConfig = { issuer: ISSUER, audience: AUDIENCE };

let signingKey: CryptoKey;
let otherKey: CryptoKey;
let publicJwk: JWK;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  signingKey = pair.privateKey;
  publicJwk = { ...(await exportJWK(pair.publicKey)), kid: KID, alg: 'RS256', use: 'sig' };
  otherKey = (await generateKeyPair('RS256')).privateKey;
});

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== `${ISSUER}/cdn-cgi/access/certs`) return new Response('not found', { status: 404 });
    return Response.json({ keys: [publicJwk] });
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

interface AssertionOptions {
  key?: CryptoKey;
  issuer?: string;
  audience?: string[];
  expiresAt?: number;
  claims?: Record<string, unknown>;
}

function signAssertion(options: AssertionOptions = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT(options.claims ?? { email: 'ada@acme.com' })
    .setProtectedHeader({ alg: 'RS256', kid: KID })
    .setIssuer(options.issuer ?? ISSUER)
    .setAudience(options.audience ?? [AUDIENCE])
    .setIssuedAt(now - 60)
    .setExpirationTime(options.expiresAt ?? now + 600)
    .sign(options.key ?? signingKey);
}

describe('readAccessConfig', () => {
  it('is null unless both settings are present', () => {
    expect(readAccessConfig({})).toBeNull();
    expect(readAccessConfig({ ARCHIE_MCP_ACCESS_ISSUER: ISSUER })).toBeNull();
    expect(readAccessConfig({ ARCHIE_MCP_ACCESS_AUDIENCE: AUDIENCE })).toBeNull();
    expect(
      readAccessConfig({ ARCHIE_MCP_ACCESS_ISSUER: ' ', ARCHIE_MCP_ACCESS_AUDIENCE: AUDIENCE }),
    ).toBeNull();
  });

  it('drops a trailing slash so the issuer matches the iss claim', () => {
    expect(
      readAccessConfig({
        ARCHIE_MCP_ACCESS_ISSUER: `${ISSUER}/`,
        ARCHIE_MCP_ACCESS_AUDIENCE: AUDIENCE,
      }),
    ).toEqual({ issuer: ISSUER, audience: AUDIENCE });
  });
});

describe('verifyAccessAssertion', () => {
  it('yields the member email of a valid assertion, using the issuer certs', async () => {
    const token = await signAssertion({ audience: ['other-app', AUDIENCE] });

    await expect(verifyAccessAssertion(token, config)).resolves.toEqual({
      kind: 'member',
      email: 'ada@acme.com',
    });
    const requested = fetchMock.mock.calls.map(([input]) =>
      input instanceof Request ? input.url : String(input),
    );
    expect(requested).toContain(`${ISSUER}/cdn-cgi/access/certs`);
  });

  it('refuses a bad signature', async () => {
    const token = await signAssertion({ key: otherKey });
    await expect(verifyAccessAssertion(token, config)).rejects.toThrow();
  });

  it('refuses a wrong issuer', async () => {
    const token = await signAssertion({ issuer: 'https://evil.cloudflareaccess.com' });
    await expect(verifyAccessAssertion(token, config)).rejects.toThrow();
  });

  it('refuses a wrong audience', async () => {
    const token = await signAssertion({ audience: ['other-app'] });
    await expect(verifyAccessAssertion(token, config)).rejects.toThrow();
  });

  it('refuses an expired assertion', async () => {
    const token = await signAssertion({ expiresAt: Math.floor(Date.now() / 1000) - 60 });
    await expect(verifyAccessAssertion(token, config)).rejects.toThrow();
  });

  it('yields the client ID of a service token assertion, which has no email', async () => {
    const token = await signAssertion({
      claims: { type: 'app', sub: '', common_name: 'e367826f93b8d71185e03fe518aff3b4.access' },
    });

    await expect(verifyAccessAssertion(token, config)).resolves.toEqual({
      kind: 'service',
      clientId: 'e367826f93b8d71185e03fe518aff3b4.access',
    });
  });

  it('takes the email when an assertion carries both', async () => {
    const token = await signAssertion({
      claims: { email: 'ada@acme.com', common_name: 'e367826f93b8d71185e03fe518aff3b4.access' },
    });

    await expect(verifyAccessAssertion(token, config)).resolves.toEqual({
      kind: 'member',
      email: 'ada@acme.com',
    });
  });

  it('refuses an assertion with neither an email nor a client ID', async () => {
    const missing = await signAssertion({ claims: { sub: 'service-token' } });
    await expect(verifyAccessAssertion(missing, config)).rejects.toThrow(/email/);

    const blank = await signAssertion({ claims: { email: '', common_name: ' ' } });
    await expect(verifyAccessAssertion(blank, config)).rejects.toThrow(/email/);
  });

  it('refuses a service token assertion that does not verify', async () => {
    const token = await signAssertion({ key: otherKey, claims: { common_name: 'c.access' } });
    await expect(verifyAccessAssertion(token, config)).rejects.toThrow();
  });

  it('refuses garbage', async () => {
    await expect(verifyAccessAssertion('not-a-jwt', config)).rejects.toThrow();
  });
});
