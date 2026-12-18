/** `/mcp`: lets a full workspace member, or a registered service, ask Archie from an MCP client. */

import type { Application, NextFunction, Request, Response } from 'express';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const express = require('express') as typeof import('express');

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { z } from 'zod';
import { logger } from '../../system/logger.js';
import {
  readAccessConfig,
  verifyAccessAssertion,
  type AccessConfig,
  type AccessIdentity,
} from './access-assertion.js';
import { readServiceCallers, resolveCaller, type Caller, type ServiceRegistry } from './caller.js';
import { startAsk } from './ask.js';
import { MASTER_BOT_KEY } from '../../agents/bots.js';
import { slackFor } from '../slack/runtime.js';
import {
  ASK_WAIT_MS,
  callerOwnsTask,
  readResult,
  waitForResult,
  type AskResult,
} from './result.js';

const ACCESS_ASSERTION_HEADER = 'Cf-Access-Jwt-Assertion';

// Counted per verified caller; requests that fail verification share their address's count.
export const MCP_REQUESTS_PER_MINUTE = 300;

// Slack's own limit for one message.
const ASK_MESSAGE_MAX_CHARS = 40_000;

const REPLY_STATES = `The result has \`state\`:
- \`idle\`: Archie's turn has ended; \`replies\` holds what Archie said.
- \`working\`: Archie is still on it; call \`status\` with \`task_id\` later.
- \`waiting_for_approval\`: a person must approve in Slack at \`thread_url\` before Archie continues; call \`status\` after that.`;

const askResultShape = {
  task_id: z.string(),
  state: z.enum(['working', 'waiting_for_approval', 'idle']),
  replies: z.array(z.string()),
  thread_url: z.string(),
};

function toolResult(result: AskResult): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(result) }],
    structuredContent: { ...result },
  };
}

function toolError(text: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text }] };
}

function createMcpServer(caller: Caller): McpServer {
  const server = new McpServer({ name: 'archie', version: '1.0.0' });
  const asker = caller.kind === 'member' ? caller.slackUserId : `service ${caller.name}`;
  const askedIn =
    caller.kind === 'member' ? 'your DM with Archie' : 'the Slack channel this service asks in';

  server.registerTool(
    'ask',
    {
      description: `Ask Archie, as yourself. Each call starts a new task in a new thread of ${askedIn} and waits up to ${ASK_WAIT_MS / 1000} seconds for the answer.\n\n${REPLY_STATES}`,
      inputSchema: {
        message: z
          .string()
          .min(1)
          .max(ASK_MESSAGE_MAX_CHARS)
          .describe('The request, as you would write it to Archie in Slack'),
      },
      outputSchema: askResultShape,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ message }) => {
      let taskId: string;
      try {
        ({ taskId } = await startAsk(slackFor(MASTER_BOT_KEY), caller, message));
      } catch (error) {
        logger.error('MCP', `ask could not start a task for ${asker}`, error);
        return toolError('Archie could not start this request. Try again later.');
      }
      return toolResult(await waitForResult(taskId));
    },
  );

  server.registerTool(
    'status',
    {
      description: `Read where a task started with \`ask\` stands now, without waiting.\n\n${REPLY_STATES}`,
      inputSchema: { task_id: z.string().describe('The `task_id` that `ask` returned') },
      outputSchema: askResultShape,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ task_id }) => {
      // An unknown task and someone else's task get the same answer, so IDs cannot be probed.
      if (!(await callerOwnsTask(caller, task_id))) {
        return toolError(`No such task in ${askedIn}.`);
      }
      return toolResult(await readResult(task_id));
    },
  );

  return server;
}

function sendRpcError(res: Response, status: number, message: string): void {
  res.status(status).json({ jsonrpc: '2.0', error: { code: -32000, message }, id: null });
}

const REFUSALS = {
  unauthenticated: { status: 401, message: 'Sign in through Cloudflare Access' },
  not_a_member: { status: 403, message: 'Only full members of the workspace can ask Archie' },
  unregistered_service: { status: 403, message: 'This service is not registered to ask Archie' },
} as const;

type Authentication = { caller: Caller } | { refusal: keyof typeof REFUSALS };

function refuse(res: Response, refusal: keyof typeof REFUSALS): void {
  const { status, message } = REFUSALS[refusal];
  sendRpcError(res, status, message);
}

const verifiedIdentities = new WeakMap<Request, AccessIdentity>();

function verifiedIdentity(req: Request): AccessIdentity {
  const identity = verifiedIdentities.get(req);
  if (!identity) throw new Error('MCP request has no verified identity');
  return identity;
}

/** Identity comes only from the verified Access assertion. */
async function verifyIdentity(
  req: Request,
  config: AccessConfig,
): Promise<AccessIdentity | undefined> {
  const assertion = req.get(ACCESS_ASSERTION_HEADER);
  if (!assertion) return undefined;
  try {
    return await verifyAccessAssertion(assertion, config);
  } catch (error) {
    logger.warn('MCP', `Refused an Access assertion: ${String(error)}`);
    return undefined;
  }
}

function requireIdentity(req: Request, res: Response, next: NextFunction): void {
  if (!verifiedIdentities.has(req)) {
    refuse(res, 'unauthenticated');
    return;
  }
  next();
}

function rateLimitKey(identity: AccessIdentity): string {
  return identity.kind === 'member'
    ? `member:${identity.email.trim().toLowerCase()}`
    : `service:${identity.clientId}`;
}

/** A Slack failure propagates. */
async function resolveIdentity(
  identity: AccessIdentity,
  services: ServiceRegistry,
): Promise<Authentication> {
  if (identity.kind === 'service') {
    const service = services.get(identity.clientId);
    if (!service) {
      logger.warn('MCP', 'Refused a service token that is not registered');
      return { refusal: 'unregistered_service' };
    }
    return { caller: service };
  }

  const caller = await resolveCaller(slackFor(MASTER_BOT_KEY), identity.email);
  if (!caller) {
    logger.warn('MCP', 'Refused a caller who is not a full member of the workspace');
    return { refusal: 'not_a_member' };
  }
  return { caller };
}

async function handleMcpRequest(
  req: Request,
  res: Response,
  services: ServiceRegistry,
): Promise<void> {
  const resolution = await resolveIdentity(verifiedIdentity(req), services);
  if ('refusal' in resolution) {
    refuse(res, resolution.refusal);
    return;
  }

  const server = createMcpServer(resolution.caller);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => {
    server.close().catch((error: unknown) => logger.error('MCP', 'Server close failed', error));
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}

export function mountMcpRoutes(app: Application): void {
  const config = readAccessConfig();
  if (!config) return;
  const services = readServiceCallers();

  const limiter = rateLimit({
    windowMs: 60_000,
    limit: MCP_REQUESTS_PER_MINUTE,
    // Code scanning wants the limiter ahead of anything that authenticates, so it verifies here.
    keyGenerator: async (req) => {
      const identity = await verifyIdentity(req, config);
      if (!identity) return ipKeyGenerator(req.ip ?? 'unknown');
      verifiedIdentities.set(req, identity);
      return rateLimitKey(identity);
    },
    handler: (_req, res) => sendRpcError(res, 429, 'Too many requests'),
  });

  app.post(
    '/mcp',
    limiter,
    requireIdentity,
    express.json({ limit: '1mb' }),
    async (req: Request, res: Response) => {
      try {
        await handleMcpRequest(req, res, services);
      } catch (error) {
        logger.error('MCP', 'Request failed', error);
        if (!res.headersSent) sendRpcError(res, 500, 'Internal error');
      }
    },
  );
  app.all('/mcp', (_req: Request, res: Response) => {
    res.set('Allow', 'POST');
    sendRpcError(res, 405, 'Method not allowed');
  });
  logger.plain('MCP endpoint mounted at POST /mcp (Cloudflare Access)');
}
