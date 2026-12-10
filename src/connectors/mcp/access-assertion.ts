/** Verifies the Cloudflare Access assertion, the only source of an MCP caller's identity. */
import { createRemoteJWKSet, jwtVerify } from 'jose';

export interface AccessConfig {
  issuer: string;
  audience: string;
}

export function readAccessConfig(env: NodeJS.ProcessEnv = process.env): AccessConfig | null {
  const issuer = env.ARCHIE_MCP_ACCESS_ISSUER?.trim().replace(/\/+$/, '');
  const audience = env.ARCHIE_MCP_ACCESS_AUDIENCE?.trim();
  if (!issuer || !audience) return null;
  return { issuer, audience };
}

const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function accessKeySet(issuer: string): ReturnType<typeof createRemoteJWKSet> {
  let keySet = keySets.get(issuer);
  if (!keySet) {
    keySet = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`));
    keySets.set(issuer, keySet);
  }
  return keySet;
}

/** A member signs in with an identity provider; a service presents an Access service token. */
export type AccessIdentity =
  { kind: 'member'; email: string } | { kind: 'service'; clientId: string };

export async function verifyAccessAssertion(
  token: string,
  config: AccessConfig,
): Promise<AccessIdentity> {
  const { payload } = await jwtVerify(token, accessKeySet(config.issuer), {
    issuer: config.issuer,
    audience: config.audience,
    algorithms: ['RS256'],
    requiredClaims: ['exp'],
  });
  const email = payload.email;
  if (typeof email === 'string' && email.trim() !== '') return { kind: 'member', email };
  // A service token's assertion has no email; `common_name` holds the token's client ID.
  const clientId = payload.common_name;
  if (typeof clientId === 'string' && clientId.trim() !== '') return { kind: 'service', clientId };
  throw new Error('Access assertion has neither an email nor a service token claim');
}
