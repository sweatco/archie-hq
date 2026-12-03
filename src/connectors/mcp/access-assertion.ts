/**
 * Verifies the Cloudflare Access assertion (`Cf-Access-Jwt-Assertion`) that
 * identifies an MCP caller. The assertion is the only source of identity.
 */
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

export async function verifyAccessAssertion(
  token: string,
  config: AccessConfig,
): Promise<{ email: string }> {
  const { payload } = await jwtVerify(token, accessKeySet(config.issuer), {
    issuer: config.issuer,
    audience: config.audience,
    algorithms: ['RS256'],
    requiredClaims: ['exp'],
  });
  const email = payload.email;
  if (typeof email !== 'string' || email.trim() === '') {
    throw new Error('Access assertion has no email claim');
  }
  return { email };
}
