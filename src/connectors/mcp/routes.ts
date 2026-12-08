/** `/mcp`: lets a full workspace member ask Archie from an MCP client. */

import type { Application, Request, Response } from 'express';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const express = require('express') as typeof import('express');

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { logger } from '../../system/logger.js';
import { readAccessConfig, verifyAccessAssertion, type AccessConfig } from './access-assertion.js';
import { resolveCaller, type Caller } from './caller.js';
import { startAsk } from './ask.js';
import {
  ASK_WAIT_MS,
  callerOwnsTask,
  readResult,
  waitForResult,
  type AskResult,
} from './result.js';

const ACCESS_ASSERTION_HEADER = 'Cf-Access-Jwt-Assertion';

// Counted per connecting address: behind a proxy that is every caller, so sized for the workspace.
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

  server.registerTool(
    'ask',
    {
      description: `Ask Archie, as yourself. Each call starts a new task in a new thread of your DM with Archie and waits up to ${ASK_WAIT_MS / 1000} seconds for the answer.\n\n${REPLY_STATES}`,
      inputSchema: {
        message: z
          .string()
          .min(1)
          .max(ASK_MESSAGE_MAX_CHARS)
          .describe('The request, as you would write it to Archie in Slack'),
      },
      outputSchema: askResultShape,
    },
    async ({ message }) => {
      let taskId: string;
      try {
        ({ taskId } = await startAsk(caller, message));
      } catch (error) {
        logger.error('MCP', `ask could not start a task for ${caller.slackUserId}`, error);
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
    },
    async ({ task_id }) => {
      // An unknown task and someone else's task get the same answer, so IDs cannot be probed.
      if (!(await callerOwnsTask(caller, task_id))) {
        return toolError('No such task in your DM with Archie.');
      }
      return toolResult(await readResult(task_id));
    },
  );

  return server;
}

function sendRpcError(res: Response, status: number, message: string): void {
  res.status(status).json({ jsonrpc: '2.0', error: { code: -32000, message }, id: null });
}

type Authentication = { caller: Caller } | { refusal: 401 | 403 };

/** Identity comes only from the verified Access assertion. A Slack failure propagates. */
async function authenticate(req: Request, config: AccessConfig): Promise<Authentication> {
  const assertion = req.get(ACCESS_ASSERTION_HEADER);
  if (!assertion) return { refusal: 401 };

  let email: string;
  try {
    ({ email } = await verifyAccessAssertion(assertion, config));
  } catch (error) {
    logger.warn('MCP', `Refused an Access assertion: ${String(error)}`);
    return { refusal: 401 };
  }

  const caller = await resolveCaller(email);
  if (!caller) {
    logger.warn('MCP', 'Refused a caller who is not a full member of the workspace');
    return { refusal: 403 };
  }
  return { caller };
}

const REFUSALS = {
  401: 'Sign in through Cloudflare Access',
  403: 'Only full members of the workspace can ask Archie',
} as const;

async function handleMcpRequest(req: Request, res: Response, config: AccessConfig): Promise<void> {
  const authentication = await authenticate(req, config);
  if ('refusal' in authentication) {
    sendRpcError(res, authentication.refusal, REFUSALS[authentication.refusal]);
    return;
  }

  const server = createMcpServer(authentication.caller);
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

  const limiter = rateLimit({
    windowMs: 60_000,
    limit: MCP_REQUESTS_PER_MINUTE,
    handler: (_req, res) => sendRpcError(res, 429, 'Too many requests'),
    // `trust proxy` is off, so the library would log an error on the first proxied request.
    validate: { xForwardedForHeader: false },
  });

  app.post('/mcp', limiter, express.json({ limit: '1mb' }), async (req: Request, res: Response) => {
    try {
      await handleMcpRequest(req, res, config);
    } catch (error) {
      logger.error('MCP', 'Request failed', error);
      if (!res.headersSent) sendRpcError(res, 500, 'Internal error');
    }
  });
  app.all('/mcp', (_req: Request, res: Response) => {
    res.set('Allow', 'POST');
    sendRpcError(res, 405, 'Method not allowed');
  });
  logger.plain('MCP endpoint mounted at POST /mcp (Cloudflare Access)');
}
