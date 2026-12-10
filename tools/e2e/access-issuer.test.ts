/**
 * The test issuer must mint what Archie's real Access verifier accepts, or the local `/mcp`
 * path proves nothing.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decodeJwt } from 'jose';
import { verifyAccessAssertion } from '../../src/connectors/mcp/access-assertion.js';
import { startAccessIssuer, type AccessIssuer } from './access-issuer.js';

const AUDIENCE = 'archie-local-mcp';

let accessIssuer: AccessIssuer;

beforeAll(async () => {
  accessIssuer = await startAccessIssuer();
});

afterAll(async () => {
  await accessIssuer.close();
});

describe('access test issuer', () => {
  it('mints an assertion that Archie verifies', async () => {
    const assertion = await accessIssuer.mint('alice@example.com', AUDIENCE);

    await expect(
      verifyAccessAssertion(assertion, { issuer: accessIssuer.issuer, audience: AUDIENCE }),
    ).resolves.toEqual({ kind: 'member', email: 'alice@example.com' });
  });

  it('mints over HTTP for the configured audience only', async () => {
    const res = await fetch(
      `${accessIssuer.issuer}/mint?email=alice%40example.com&aud=${AUDIENCE}`,
    );
    const assertion = await res.text();

    expect(res.status).toBe(200);
    await expect(
      verifyAccessAssertion(assertion, { issuer: accessIssuer.issuer, audience: AUDIENCE }),
    ).resolves.toEqual({ kind: 'member', email: 'alice@example.com' });
    await expect(
      verifyAccessAssertion(assertion, { issuer: accessIssuer.issuer, audience: 'another-app' }),
    ).rejects.toThrow();
  });

  it('mints a service token assertion over HTTP that Archie verifies as a service', async () => {
    const res = await fetch(
      `${accessIssuer.issuer}/mint?common_name=e367826f93b8d71185e03fe518aff3b4.access&aud=${AUDIENCE}`,
    );
    const assertion = await res.text();

    expect(res.status).toBe(200);
    expect(decodeJwt(assertion)).toMatchObject({
      type: 'app',
      sub: '',
      common_name: 'e367826f93b8d71185e03fe518aff3b4.access',
    });
    expect(decodeJwt(assertion)).not.toHaveProperty('email');
    await expect(
      verifyAccessAssertion(assertion, { issuer: accessIssuer.issuer, audience: AUDIENCE }),
    ).resolves.toEqual({ kind: 'service', clientId: 'e367826f93b8d71185e03fe518aff3b4.access' });
  });

  it('refuses to mint without an email and audience', async () => {
    const res = await fetch(`${accessIssuer.issuer}/mint?email=alice%40example.com`);

    expect(res.status).toBe(404);
  });
});
