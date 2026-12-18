/**
 * Several Slack apps mounted on one Express app: each answers on its own webhook path, verifies
 * with its own signing secret, and its handlers act for its own bot. Routing and verification are
 * Bolt's real `ExpressReceiver`; only the Bolt `App` is a fake that dispatches events to handlers.
 */

import { createHmac } from 'node:crypto';
import type { Server } from 'node:http';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReceiverEvent } from '@slack/bolt';

type EventHandler = (args: { event: { type: string }; body: unknown }) => Promise<void>;

// events.ts loads Bolt through `createRequire`, which bypasses vitest's module registry.
vi.mock('module', async (importOriginal) => {
  const actual = await importOriginal<typeof import('module')>();
  return {
    ...actual,
    createRequire: (url: string | URL) => {
      const real = actual.createRequire(url);
      const patched = (id: string): unknown => {
        if (id !== '@slack/bolt') return real(id);
        const bolt = real(id) as typeof import('@slack/bolt');
        class FakeApp {
          private readonly handlers = new Map<string, EventHandler>();
          constructor({ receiver }: { receiver: { init: (app: unknown) => void } }) {
            receiver.init(this);
          }
          event(name: string, handler: EventHandler) {
            this.handlers.set(name, handler);
          }
          action() {}
          async processEvent({ body, ack }: ReceiverEvent) {
            await ack();
            const event = (body as { event: { type: string } }).event;
            await this.handlers.get(event.type)?.({ event, body });
          }
        }
        return { ...bolt, App: FakeApp };
      };
      return Object.assign(patched, real);
    },
  };
});

vi.mock('../status.js', () => ({ setSlackThreadStatus: vi.fn() }));
vi.mock('../title.js', () => ({ setAssistantThreadTitle: vi.fn() }));
vi.mock('../channel-canvas.js', () => ({ ensureChannelCanvas: vi.fn() }));
vi.mock('../channel-pins.js', () => ({ ensureChannelPins: vi.fn() }));
vi.mock('../../../system/workdir.js', () => ({ SESSIONS_DIR: '/tmp/sessions' }));
vi.mock('../../../tasks/task.js', () => ({ Task: { get: vi.fn() }, activeTasks: new Map() }));
vi.mock('../../../tasks/persistence.js', () => ({ findTaskByThread: vi.fn() }));
vi.mock('../../../system/logger.js', () => ({
  logger: {
    plain: vi.fn(),
    slack: vi.fn(),
    system: vi.fn(),
    server: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

import { mountSlackApp, slackWebhookPath } from '../events.js';
import { __resetSlackRuntimesForTests, slackFor } from '../runtime.js';
import { findTaskByThread } from '../../../tasks/persistence.js';

const SECRETS = { master: 'master-secret', eng: 'eng-secret' };

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  __resetSlackRuntimesForTests();
  const app = express();
  // Each mount asks Slack who it is; answer without leaving the process.
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ ok: true, user_id: 'UBOT', bot_id: 'BBOT', team_id: 'T1' })),
  );
  await mountSlackApp(app, {
    key: 'master',
    slackBotToken: 'xoxb-master',
    slackSigningSecret: SECRETS.master,
    dryRun: true,
  });
  await mountSlackApp(app, {
    key: 'eng',
    slackBotToken: 'xoxb-eng',
    slackSigningSecret: SECRETS.eng,
  });
  vi.unstubAllGlobals();
  server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, () => resolve(listening));
  });
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  __resetSlackRuntimesForTests();
});

beforeEach(() => {
  vi.mocked(findTaskByThread).mockReset().mockResolvedValue(null);
});

/** Delivers a stop-button event signed with `secret`, as Slack would. */
function deliverStop(path: string, secret: string, threadTs: string): Promise<Response> {
  const body = JSON.stringify({
    type: 'event_callback',
    event: { type: 'agent_session_stopped', channel: 'D1', thread_ts: threadTs, user: 'U1' },
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', secret).update(`v0:${timestamp}:${body}`).digest('hex');
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-slack-request-timestamp': timestamp,
      'x-slack-signature': `v0=${signature}`,
    },
    body,
  });
}

describe('slackWebhookPath', () => {
  it("keeps master's path and gives every other bot its own", () => {
    expect(slackWebhookPath('master')).toBe('/webhooks/slack');
    expect(slackWebhookPath('eng')).toBe('/webhooks/slack/eng');
  });
});

describe('two Slack apps on one Express app', () => {
  it("routes master's path to master's handlers only", async () => {
    const response = await deliverStop('/webhooks/slack', SECRETS.master, '1.1');

    expect(response.status).toBe(200);
    await vi.waitFor(() => expect(findTaskByThread).toHaveBeenCalledWith('1.1', 'master'));
    expect(findTaskByThread).toHaveBeenCalledOnce();
  });

  it("routes a bot's path to that bot's handlers only", async () => {
    const response = await deliverStop('/webhooks/slack/eng', SECRETS.eng, '2.2');

    expect(response.status).toBe(200);
    await vi.waitFor(() => expect(findTaskByThread).toHaveBeenCalledWith('2.2', 'eng'));
    expect(findTaskByThread).toHaveBeenCalledOnce();
  });

  it('verifies each path with its own app signing secret', async () => {
    const response = await deliverStop('/webhooks/slack/eng', SECRETS.master, '3.3');

    expect(response.status).toBe(401);
    expect(findTaskByThread).not.toHaveBeenCalled();
  });

  it('answers 404 on the path of a bot that has no app', async () => {
    const response = await deliverStop('/webhooks/slack/ops', SECRETS.master, '4.4');

    expect(response.status).toBe(404);
    expect(findTaskByThread).not.toHaveBeenCalled();
  });

  it('reports the dry run given when master was mounted', () => {
    expect(slackFor('master').dryRun).toBe(true);
    expect(slackFor('eng').dryRun).toBe(false);
  });
});
