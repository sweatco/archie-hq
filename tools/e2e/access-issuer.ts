/**
 * Test stand-in for Cloudflare Access, so `/mcp` runs locally end to end.
 *
 * Usage: npx tsx tools/e2e/access-issuer.ts [--port 8788]
 *
 * It serves its public key at `/cdn-cgi/access/certs`, as Access does, and mints assertions at
 * `GET /mint?email=<email>&aud=<audience>`. Point Archie at it with
 * `ARCHIE_MCP_ACCESS_ISSUER=http://127.0.0.1:<port>`, mint, and send the result in the
 * `Cf-Access-Jwt-Assertion` header. It listens on loopback only and keeps its key in memory,
 * so its assertions stop verifying when it exits.
 */

import http from 'node:http';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';

const KEY_ID = 'archie-e2e-access';
const ASSERTION_TTL = '12h';

export interface AccessIssuer {
  /** The `iss` claim and the value for `ARCHIE_MCP_ACCESS_ISSUER`. */
  issuer: string;
  mint(email: string, audience: string): Promise<string>;
  close(): Promise<void>;
}

export async function startAccessIssuer(port = 0): Promise<AccessIssuer> {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwks = { keys: [{ ...(await exportJWK(publicKey)), kid: KEY_ID, alg: 'RS256' }] };
  let issuer = '';

  const mint = (email: string, audience: string): Promise<string> =>
    new SignJWT({ email })
      .setProtectedHeader({ alg: 'RS256', kid: KEY_ID })
      .setIssuer(issuer)
      .setAudience([audience])
      .setSubject(email)
      .setIssuedAt()
      .setExpirationTime(ASSERTION_TTL)
      .sign(privateKey);

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', issuer);
    if (req.method === 'GET' && url.pathname === '/cdn-cgi/access/certs') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(jwks));
      return;
    }
    const email = url.searchParams.get('email');
    const audience = url.searchParams.get('aud');
    if (req.method === 'GET' && url.pathname === '/mint' && email && audience) {
      mint(email, audience).then(
        (assertion) => res.writeHead(200, { 'content-type': 'text/plain' }).end(assertion),
        (error: unknown) => res.writeHead(500).end(String(error)),
      );
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Issuer is not listening on TCP');
  issuer = `http://127.0.0.1:${address.port}`;

  return {
    issuer,
    mint,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { port: { type: 'string', default: '8788' } } });
  const { issuer } = await startAccessIssuer(Number(values.port));
  console.log(`Access test issuer: ${issuer}`);
  console.log(`  ARCHIE_MCP_ACCESS_ISSUER=${issuer}`);
  console.log(`  mint: curl -s '${issuer}/mint?email=<email>&aud=<ARCHIE_MCP_ACCESS_AUDIENCE>'`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
