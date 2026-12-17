import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Application } from 'express';

const bolt = vi.hoisted(() => {
  const handlers = new Map<
    string,
    (arg: { event: unknown; body?: { event_id?: string } }) => unknown
  >();
  class FakeApp {
    constructor(_opts: unknown) {}
    event(
      name: string,
      handler: (arg: { event: unknown; body?: { event_id?: string } }) => unknown,
    ) {
      handlers.set(name, handler);
    }
    action(_name: string, _handler: unknown) {}
    async start() {}
    async stop() {}
  }
  class FakeReceiver {
    constructor(_opts: unknown) {}
  }
  return {
    handlers,
    exports: { App: FakeApp, ExpressReceiver: FakeReceiver, SocketModeReceiver: FakeReceiver },
  };
});

vi.mock('module', async (importOriginal) => {
  const actual = await importOriginal<typeof import('module')>();
  return {
    ...actual,
    createRequire: (url: string | URL) => {
      const real = actual.createRequire(url);
      const patched = (id: string): unknown => (id === '@slack/bolt' ? bolt.exports : real(id));
      return Object.assign(patched, real);
    },
  };
});

vi.mock('../client.js', () => ({
  initSlackClient: vi.fn(),
  setSlackDryRun: vi.fn(),
}));
vi.mock('../channel-canvas.js', () => ({ ensureChannelCanvas: vi.fn() }));
vi.mock('../channel-pins.js', () => ({ ensureChannelPins: vi.fn() }));
vi.mock('../../../system/shutdown.js', () => ({
  getIsShuttingDown: vi.fn().mockReturnValue(false),
}));
vi.mock('../../../proactivity/index.js', () => ({
  observeSlack: vi.fn().mockResolvedValue(false),
  initiativeAction: vi.fn(),
  initiativeOrigin: vi.fn(),
  attachInitiativeOrigin: vi.fn(),
}));

import { mountSlackApp } from '../events.js';
import { observeSlack } from '../../../proactivity/index.js';
import { ensureChannelCanvas } from '../channel-canvas.js';
import { ensureChannelPins } from '../channel-pins.js';
import { expectDefined } from '../../../test-support/assertions.js';

describe('channel_left', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await mountSlackApp({} as Application, {
      slackBotToken: 'xoxb-test',
      slackAppToken: 'xapp-test',
    });
  });

  it("passes the bot's removal to proactivity", async () => {
    const leave = expectDefined(bolt.handlers.get('channel_left'));
    const event = {
      type: 'channel_left',
      channel: 'C1',
      actor_id: 'U_ADMIN',
      event_ts: '1.000001',
    };
    await leave({ event, body: { event_id: 'Ev1' } });
    expect(observeSlack).toHaveBeenCalledExactlyOnceWith({ ...event, event_id: 'Ev1' });
    expect(ensureChannelCanvas).not.toHaveBeenCalled();
    expect(ensureChannelPins).not.toHaveBeenCalled();
  });
});
