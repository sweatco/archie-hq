/**
 * `/mcp` over a real Express app and a real MCP client: who gets through, what the two tools
 * answer, and that a refusal starts no task.
 */

import { createRequire } from 'module';
import type { Server } from 'http';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const require = createRequire(import.meta.url);

vi.mock('../../../system/logger.js', () => ({
  logger: { system: vi.fn(), error: vi.fn(), warn: vi.fn(), plain: vi.fn() },
}));
vi.mock('../access-assertion.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../access-assertion.js')>()),
  verifyAccessAssertion: vi.fn(),
}));
vi.mock('../caller.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../caller.js')>()),
  resolveCaller: vi.fn(),
}));
vi.mock('../ask.js', () => ({ startAsk: vi.fn() }));
vi.mock('../result.js', () => ({
  ASK_WAIT_MS: 45_000,
  callerOwnsTask: vi.fn(),
  readResult: vi.fn(),
  waitForResult: vi.fn(),
}));

import { MCP_REQUESTS_PER_MINUTE, mountMcpRoutes } from '../routes.js';
import { verifyAccessAssertion, type AccessIdentity } from '../access-assertion.js';
import { resolveCaller, type MemberCaller, type ServiceCaller } from '../caller.js';
import { startAsk } from '../ask.js';
import { callerOwnsTask, readResult, waitForResult, type AskResult } from '../result.js';
import { registerSlackRuntime } from '../../slack/runtime.js';
import { fakeSlackRuntime } from '../../../test-support/slack-runtime.js';

const MASTER = fakeSlackRuntime('master');
registerSlackRuntime(MASTER);

const express = require('express') as typeof import('express');

const ASSERTION = 'signed.access.assertion';
const CALLER: MemberCaller = {
  kind: 'member',
  slackUserId: 'U07ALICE01',
  displayName: 'Alice',
  dmChannelId: 'D07ALICE01',
};
const RESULT: AskResult = {
  task_id: 'task-20261203-1200-abc123',
  state: 'idle',
  replies: ['Billing moved to the new provider on Monday.'],
  thread_url: 'https://example.slack.com/archives/D07ALICE01/p1764763200000100',
};
const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '1.0.0' },
  },
};

let server: Server | undefined;
let baseUrl: string;

async function startServer(): Promise<void> {
  const app = express();
  mountMcpRoutes(app);
  const listening = await new Promise<Server>((resolve) => {
    const started = app.listen(0, () => resolve(started));
  });
  server = listening;
  const address = listening.address();
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
}

function postInitialize(headers: Record<string, string> = {}): Promise<globalThis.Response> {
  return fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(INITIALIZE),
  });
}

const SERVICE: ServiceCaller = {
  kind: 'service',
  clientId: 'e367826f93b8d71185e03fe518aff3b4.access',
  name: 'data-agent',
  channelId: 'C0123ABCD',
};

function registerService(): void {
  vi.stubEnv(
    'ARCHIE_MCP_SERVICE_CALLERS',
    JSON.stringify({ [SERVICE.clientId]: { name: SERVICE.name, channel: SERVICE.channelId } }),
  );
}

function assertService(clientId: string): void {
  vi.mocked(verifyAccessAssertion).mockResolvedValue({ kind: 'service', clientId });
}

async function connectClient(): Promise<Client> {
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { 'Cf-Access-Jwt-Assertion': ASSERTION } },
    }),
  );
  return client;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('ARCHIE_MCP_ACCESS_ISSUER', 'https://archie.cloudflareaccess.com');
  vi.stubEnv('ARCHIE_MCP_ACCESS_AUDIENCE', 'archie-mcp-aud');
  vi.mocked(verifyAccessAssertion).mockResolvedValue({
    kind: 'member',
    email: 'alice@example.com',
  });
  vi.mocked(resolveCaller).mockResolvedValue(CALLER);
  vi.mocked(startAsk).mockResolvedValue({ taskId: RESULT.task_id });
  vi.mocked(waitForResult).mockResolvedValue(RESULT);
  vi.mocked(readResult).mockResolvedValue(RESULT);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  const running = server;
  server = undefined;
  if (!running) return;
  running.closeAllConnections();
  await new Promise<void>((resolve) => running.close(() => resolve()));
});

function expectNothingStarted(): void {
  expect(startAsk).not.toHaveBeenCalled();
  expect(waitForResult).not.toHaveBeenCalled();
  expect(readResult).not.toHaveBeenCalled();
}

describe('mounting', () => {
  it('does not mount /mcp without both Access settings', async () => {
    vi.stubEnv('ARCHIE_MCP_ACCESS_AUDIENCE', '');
    await startServer();

    const res = await postInitialize({ 'Cf-Access-Jwt-Assertion': ASSERTION });

    expect(res.status).toBe(404);
    expect(verifyAccessAssertion).not.toHaveBeenCalled();
  });

  it('answers 405 to other methods', async () => {
    await startServer();

    const res = await fetch(`${baseUrl}/mcp`, {
      headers: { 'Cf-Access-Jwt-Assertion': ASSERTION },
    });

    expect(res.status).toBe(405);
    expect(verifyAccessAssertion).not.toHaveBeenCalled();
  });
});

describe('authentication', () => {
  beforeEach(startServer);

  it('refuses a request without an assertion with 401', async () => {
    const res = await postInitialize();

    expect(res.status).toBe(401);
    expect(verifyAccessAssertion).not.toHaveBeenCalled();
    expect(resolveCaller).not.toHaveBeenCalled();
    expectNothingStarted();
  });

  it('refuses an assertion that does not verify with 401', async () => {
    vi.mocked(verifyAccessAssertion).mockRejectedValue(new Error('signature verification failed'));

    const res = await postInitialize({ 'Cf-Access-Jwt-Assertion': ASSERTION });

    expect(res.status).toBe(401);
    expect(verifyAccessAssertion).toHaveBeenCalledWith(ASSERTION, {
      issuer: 'https://archie.cloudflareaccess.com',
      audience: 'archie-mcp-aud',
    });
    expect(resolveCaller).not.toHaveBeenCalled();
    expectNothingStarted();
  });

  it('refuses a caller who is not a full member with 403', async () => {
    vi.mocked(resolveCaller).mockResolvedValue(null);

    const res = await postInitialize({ 'Cf-Access-Jwt-Assertion': ASSERTION });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Only full members of the workspace can ask Archie' },
      id: null,
    });
    expect(resolveCaller).toHaveBeenCalledWith(MASTER, 'alice@example.com');
    expectNothingStarted();
  });

  it('answers 500 when the caller cannot be resolved', async () => {
    vi.mocked(resolveCaller).mockRejectedValue(new Error('cannot_dm_bot'));

    const res = await postInitialize({ 'Cf-Access-Jwt-Assertion': ASSERTION });

    expect(res.status).toBe(500);
    expectNothingStarted();
  });
});

describe('rate limit', () => {
  const IDENTITIES: Record<string, AccessIdentity> = {
    alice: { kind: 'member', email: 'alice@example.com' },
    bob: { kind: 'member', email: 'bob@example.com' },
    service: { kind: 'service', clientId: SERVICE.clientId },
  };

  beforeEach(async () => {
    vi.mocked(verifyAccessAssertion).mockImplementation(async (assertion) => {
      const identity = IDENTITIES[assertion];
      if (!identity) throw new Error('signature verification failed');
      return identity;
    });
    registerService();
    await startServer();
  });

  async function sendLimit(
    headers: Record<string, string>,
    count = MCP_REQUESTS_PER_MINUTE,
  ): Promise<number[]> {
    const statuses: number[] = [];
    const BATCH = 50;
    for (let sent = 0; sent < count; sent += BATCH) {
      const batch = Array.from({ length: Math.min(BATCH, count - sent) }, () =>
        postInitialize(headers),
      );
      statuses.push(...(await Promise.all(batch)).map((res) => res.status));
    }
    return statuses;
  }

  function as(assertion: string): Promise<globalThis.Response> {
    return postInitialize({ 'Cf-Access-Jwt-Assertion': assertion });
  }

  it('answers 429 to a caller who used the limit while others are still served', async () => {
    await sendLimit({ 'Cf-Access-Jwt-Assertion': 'alice' });

    const res = await as('alice');

    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Too many requests' },
      id: null,
    });
    expect((await as('bob')).status).toBe(200);
    expect((await as('service')).status).toBe(200);
  });

  it('counts a service apart from the members', async () => {
    await sendLimit({ 'Cf-Access-Jwt-Assertion': 'service' });

    expect((await as('service')).status).toBe(429);
    expect((await as('alice')).status).toBe(200);
  });

  it('counts requests without a valid assertion per address, apart from every caller', async () => {
    const half = MCP_REQUESTS_PER_MINUTE / 2;
    const missing = await sendLimit({}, half);
    const invalid = await sendLimit({ 'Cf-Access-Jwt-Assertion': 'forged' }, half);

    expect(new Set([...missing, ...invalid])).toEqual(new Set([401]));
    expect((await postInitialize()).status).toBe(429);
    expect((await as('forged')).status).toBe(429);
    expect((await as('alice')).status).toBe(200);
    expect((await as('service')).status).toBe(200);
  });
});

describe('tools', () => {
  let client: Client;

  beforeEach(async () => {
    await startServer();
    client = await connectClient();
  });

  afterEach(async () => {
    await client.close();
  });

  it('offers exactly ask and status', async () => {
    const { tools } = await client.listTools();

    expect(tools.map((tool) => tool.name).sort()).toEqual(['ask', 'status']);
  });

  it('ask reports a request it could not start as a tool error', async () => {
    vi.mocked(startAsk).mockRejectedValue(new Error('channel_not_found'));

    const result = await client.callTool({ name: 'ask', arguments: { message: 'Hello' } });

    expect(result.isError).toBe(true);
    expect(waitForResult).not.toHaveBeenCalled();
  });

  it('ask refuses a message longer than Slack allows and starts nothing', async () => {
    const result = await client.callTool({
      name: 'ask',
      arguments: { message: 'x'.repeat(40_001) },
    });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('Input validation error');
    expect(startAsk).not.toHaveBeenCalled();
  });

  it('ask starts a task as the verified caller and returns its result', async () => {
    const result = await client.callTool({
      name: 'ask',
      arguments: { message: 'What changed in billing?' },
    });

    expect(startAsk).toHaveBeenCalledExactlyOnceWith(MASTER, CALLER, 'What changed in billing?');
    expect(waitForResult).toHaveBeenCalledWith(RESULT.task_id);
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual(RESULT);
  });

  it('status returns the result of a task in the caller DM', async () => {
    vi.mocked(callerOwnsTask).mockResolvedValue(true);

    const result = await client.callTool({
      name: 'status',
      arguments: { task_id: RESULT.task_id },
    });

    expect(callerOwnsTask).toHaveBeenCalledWith(CALLER, RESULT.task_id);
    expect(result.structuredContent).toEqual(RESULT);
  });

  it('status gives the same refusal for an unknown task and another member task', async () => {
    vi.mocked(callerOwnsTask).mockResolvedValue(false);

    const unknown = await client.callTool({
      name: 'status',
      arguments: { task_id: 'task-20261203-1200-zzz999' },
    });
    const someoneElses = await client.callTool({
      name: 'status',
      arguments: { task_id: 'task-20261203-1100-bob001' },
    });

    expect(unknown.isError).toBe(true);
    expect(someoneElses).toEqual(unknown);
    expect(readResult).not.toHaveBeenCalled();
    expect(startAsk).not.toHaveBeenCalled();
  });
});

describe('service callers', () => {
  it('refuses a service that is not registered with 403 and starts nothing', async () => {
    registerService();
    assertService('unknown.access');
    await startServer();

    const res = await postInitialize({ 'Cf-Access-Jwt-Assertion': ASSERTION });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'This service is not registered to ask Archie' },
      id: null,
    });
    expect(resolveCaller).not.toHaveBeenCalled();
    expectNothingStarted();
  });

  it('refuses every service when none is registered', async () => {
    assertService(SERVICE.clientId);
    await startServer();

    const res = await postInitialize({ 'Cf-Access-Jwt-Assertion': ASSERTION });

    expect(res.status).toBe(403);
    expectNothingStarted();
  });

  it('lets a registered service ask, as itself, without resolving a member', async () => {
    registerService();
    assertService(SERVICE.clientId);
    await startServer();
    const client = await connectClient();

    try {
      const { tools } = await client.listTools();
      const result = await client.callTool({
        name: 'ask',
        arguments: { message: 'Weekly active users?' },
      });

      expect(tools.map((tool) => tool.description).join('\n')).not.toContain('your DM');
      expect(startAsk).toHaveBeenCalledExactlyOnceWith(MASTER, SERVICE, 'Weekly active users?');
      expect(resolveCaller).not.toHaveBeenCalled();
      expect(result.structuredContent).toEqual(RESULT);
    } finally {
      await client.close();
    }
  });

  it('declares the same tool annotations to a member and to a service', async () => {
    registerService();
    await startServer();

    async function listAnnotations(): Promise<Record<string, unknown>> {
      const client = await connectClient();
      try {
        const { tools } = await client.listTools();
        return Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations]));
      } finally {
        await client.close();
      }
    }

    const expected = {
      ask: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      status: { readOnlyHint: true, openWorldHint: false },
    };
    expect(await listAnnotations()).toEqual(expected);
    assertService(SERVICE.clientId);
    expect(await listAnnotations()).toEqual(expected);
  });

  it('keeps members working when the registry is malformed', async () => {
    vi.stubEnv('ARCHIE_MCP_SERVICE_CALLERS', '{not json');
    await startServer();
    const client = await connectClient();

    try {
      await client.callTool({ name: 'ask', arguments: { message: 'Hello' } });
      expect(startAsk).toHaveBeenCalledExactlyOnceWith(MASTER, CALLER, 'Hello');
    } finally {
      await client.close();
    }
  });
});
