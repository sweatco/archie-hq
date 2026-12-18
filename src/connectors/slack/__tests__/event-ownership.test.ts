/**
 * Who handles an event when several Archie apps share a channel (#382, "Who handles an event"): every app
 * receives its own copy, and exactly one acts. Two fake apps are mounted through the real handlers; an app that
 * leaves its copy alone must make no Slack call at all, so nothing it does is visible.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Application } from 'express';
import type { Trigger } from '../../../types/trigger.js';
import type { SlackAttachment, SlackThread } from '../../../types/index.js';

type Handler = (arg: Record<string, unknown>) => unknown;

// events.ts loads Bolt through `createRequire`; the fake keeps each mounted app's handlers apart.
const bolt = vi.hoisted(() => {
  const apps: Array<{ events: Map<string, Handler>; actions: Map<string, Handler> }> = [];
  class FakeApp {
    events = new Map<string, Handler>();
    actions = new Map<string, Handler>();
    constructor(_opts: unknown) {
      apps.push(this);
    }
    event(name: string, handler: Handler) {
      this.events.set(name, handler);
    }
    action(name: unknown, handler: Handler) {
      if (typeof name === 'string') this.actions.set(name, handler);
    }
    async start() {}
    async stop() {}
  }
  class FakeReceiver {
    constructor(_opts: unknown) {}
  }
  return {
    apps,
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
  updateMessage: vi.fn().mockResolvedValue(undefined),
  fetchSlackThread: vi.fn(),
  addReaction: vi.fn().mockResolvedValue(undefined),
  getUserInfo: vi.fn().mockResolvedValue({ name: 'dev', realName: 'A Dev', teamId: 'T_HOME' }),
  isExternalUser: vi.fn().mockReturnValue(false),
  isChannelShared: vi.fn().mockResolvedValue(false),
  postEphemeral: vi.fn(),
  invalidateMemoryMemberTrust: vi.fn(),
  cleanSlackText: vi.fn((s: string) => s),
  extractMessageContent: vi.fn(
    async (message: unknown): Promise<{ text: string; attachments?: SlackAttachment[] }> => ({
      text: ((message ?? {}) as { text?: string }).text ?? '',
    }),
  ),
}));

vi.mock('../channel-canvas.js', () => ({ ensureChannelCanvas: vi.fn() }));
vi.mock('../channel-pins.js', () => ({ ensureChannelPins: vi.fn() }));
vi.mock('../../../tasks/title-generator.js', () => ({
  generateTitleAndSync: () => Promise.resolve(),
}));
vi.mock('../../../system/shutdown.js', () => ({
  getIsShuttingDown: vi.fn().mockReturnValue(false),
}));
vi.mock('../../../system/event-bus.js', () => ({
  onEvent: vi.fn(),
  offEvent: vi.fn(),
  emitEvent: vi.fn(),
}));
vi.mock('../../../system/workdir.js', () => ({ SESSIONS_DIR: '/tmp/sessions' }));
vi.mock('../../../proactivity/index.js', () => ({
  observeSlack: vi.fn().mockResolvedValue(false),
  initiativeAction: vi.fn(),
  initiativeOrigin: vi.fn().mockResolvedValue(null),
  attachInitiativeOrigin: vi.fn(),
}));
vi.mock('../../../tasks/task.js', () => ({
  Task: { get: vi.fn(), create: vi.fn() },
  activeTasks: new Map(),
}));

/** Tasks on threads, as Archie's store holds them: bot, thread and when the bot was last engaged there. */
const store = vi.hoisted(
  () => [] as Array<{ taskId: string; bot: string; thread: string; engagedAt?: number }>,
);
vi.mock('../../../tasks/persistence.js', () => ({
  findTaskByThread: vi.fn(
    async (thread: string, bot: string) =>
      store.find((t) => t.thread === thread && t.bot === bot)?.taskId ?? null,
  ),
  findThreadBots: vi.fn(async (thread: string) => {
    const onThread = store.filter((t) => t.thread === thread);
    const newest = [...onThread].sort(
      (a, b) => (b.engagedAt ?? -Infinity) - (a.engagedAt ?? -Infinity),
    )[0];
    return { bots: [...new Set(onThread.map((t) => t.bot))], owner: newest?.bot };
  }),
  readKnowledgeLog: vi.fn(),
  loadMetadata: vi.fn(),
  appendCliMessage: vi.fn(),
  readEvents: vi.fn(),
}));

vi.mock('../../../system/trigger-scheduler.js', () => ({
  getChannelMessageTriggers: vi.fn().mockReturnValue([]),
  fireTrigger: vi.fn().mockResolvedValue(undefined),
  triggerWhat: vi.fn((t: Trigger) => t.summary ?? ''),
  buildTriggerApprovalBlocks: vi.fn(() => []),
}));

vi.mock('../../../system/logger.js', () => ({
  logger: {
    system: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    plain: vi.fn(),
    server: vi.fn(),
    slack: vi.fn(),
  },
}));

import { mountSlackApp } from '../events.js';
import {
  addReaction,
  fetchSlackThread,
  getUserInfo,
  initSlackClient,
  isChannelShared,
} from '../client.js';
import { ensureChannelCanvas } from '../channel-canvas.js';
import { fireTrigger, getChannelMessageTriggers } from '../../../system/trigger-scheduler.js';
import { observeSlack } from '../../../proactivity/index.js';
import { logger } from '../../../system/logger.js';
import { Task } from '../../../tasks/task.js';
import {
  __resetSlackRuntimesForTests,
  registerSlackRuntime,
  type SlackRuntime,
} from '../runtime.js';
import { expectDefined } from '../../../test-support/assertions.js';
import { fakeSlackRuntime } from '../../../test-support/slack-runtime.js';

const MASTER = fakeSlackRuntime('master', {
  identity: { botUserId: 'U_MASTER', botId: 'B_MASTER', teamId: 'T_HOME' },
});
const ENG = fakeSlackRuntime('engineering', {
  identity: { botUserId: 'U_ENG', botId: 'B_ENG', teamId: 'T_HOME' },
});

const CHANNEL = 'C0SHARED';
const ROOT = '1700000000.000100';
const REPLY = '1700000000.000200';

/** The app whose post roots the thread a test delivers into; nobody when a person started it. */
let threadStarter: SlackRuntime | undefined;

interface FakeTask {
  metadata: { task_id: string; title: string; channels: Record<string, unknown> };
  append: ReturnType<typeof vi.fn>;
  ackMessage: ReturnType<typeof vi.fn>;
  sendMessage: ReturnType<typeof vi.fn>;
  debouncedSave: ReturnType<typeof vi.fn>;
  noteEngaged: ReturnType<typeof vi.fn>;
  handleEditModeApproval: ReturnType<typeof vi.fn>;
  updateSlackMessageSafely: ReturnType<typeof vi.fn>;
}

const tasks = new Map<string, FakeTask>();

function fakeTask(taskId: string): FakeTask {
  const task: FakeTask = {
    metadata: {
      task_id: taskId,
      title: 'x',
      channels: {
        [`slack:${CHANNEL}:${ROOT}`]: { type: 'slack', channel_id: CHANNEL, thread_id: ROOT },
      },
    },
    append: vi.fn().mockResolvedValue({ linkedNewThread: false, entries: ['line'] }),
    ackMessage: vi.fn(),
    sendMessage: vi.fn().mockResolvedValue(undefined),
    debouncedSave: vi.fn(),
    noteEngaged: vi.fn(),
    handleEditModeApproval: vi.fn().mockResolvedValue(undefined),
    updateSlackMessageSafely: vi.fn().mockResolvedValue(undefined),
  };
  tasks.set(taskId, task);
  return task;
}

/** A task of `bot` on the shared thread, engaged at `engagedAt` (absent: made before it was recorded). */
function taskOnThread(bot: string, engagedAt?: number): FakeTask {
  const taskId = `task-${bot}`;
  store.push({ taskId, bot, thread: ROOT, engagedAt });
  return fakeTask(taskId);
}

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
}

function appOf(slack: SlackRuntime) {
  return expectDefined(bolt.apps[slack === MASTER ? 0 : 1]);
}

async function deliver(slack: SlackRuntime, name: string, event: Record<string, unknown>) {
  await expectDefined(appOf(slack).events.get(name))({ event, body: { event_id: 'Ev1' } });
  await flush();
  const thrown = vi
    .mocked(logger.error)
    .mock.calls.filter((c) => String(c[1] ?? '').includes('Error processing Slack event'));
  expect(thrown).toEqual([]);
}

/** Each app in the channel gets its own `message` copy. */
async function deliverToBoth(event: Record<string, unknown>) {
  await deliver(MASTER, 'message', event);
  await deliver(ENG, 'message', event);
}

/** Every Slack call one app made, through any helper the handlers use. */
function slackCallsBy(slack: SlackRuntime): unknown[][] {
  return [getUserInfo, fetchSlackThread, addReaction, isChannelShared, ensureChannelCanvas].flatMap(
    (fn) => vi.mocked(fn).mock.calls.filter((call) => call[0] === slack),
  );
}

function threadFor(slack: SlackRuntime, ts: string): SlackThread {
  return {
    threadId: ROOT,
    channel: { id: CHANNEL, name: 'shared' },
    shared: false,
    currentMessageTs: ts,
    rootAuthorWasBot: threadStarter === slack,
    messages: [{ user: { id: 'U_DEV', username: 'dev', realName: 'A Dev' }, ownText: 'hi', ts }],
  };
}

/** A trigger of `bot` that fires on any top-level message in the shared channel. */
function channelTrigger(bot: string): Trigger {
  return {
    id: `trg-20261218-1200-${bot.slice(0, 6)}`,
    status: 'enabled',
    created_by: 'U_DEV',
    created_at: '2026-12-18T12:00:00.000Z',
    bot,
    binding: { type: 'channel', channel_id: CHANNEL, channel_name: 'shared' },
    conditions: [{ type: 'channel_message', channel_id: CHANNEL }],
    action: { prompt: 'look into it' },
  };
}

const reply = (text = 'any news?', extra: Record<string, unknown> = {}) => ({
  type: 'message',
  channel: CHANNEL,
  user: 'U_DEV',
  text,
  ts: REPLY,
  thread_ts: ROOT,
  ...extra,
});

beforeEach(async () => {
  vi.clearAllMocks();
  __resetSlackRuntimesForTests();
  bolt.apps.length = 0;
  store.length = 0;
  tasks.clear();
  threadStarter = undefined;
  vi.mocked(getChannelMessageTriggers).mockReturnValue([]);
  vi.mocked(fetchSlackThread).mockImplementation(async (slack, _channel, _thread, ts) =>
    threadFor(slack, ts),
  );
  vi.mocked(initSlackClient).mockImplementation(async (_token, options) => {
    const slack = options?.key === ENG.key ? ENG : MASTER;
    registerSlackRuntime(slack);
    return slack;
  });
  // Only the routing-facing Task surface is exercised by these handlers.
  vi.mocked(Task.get).mockImplementation(
    async (taskId) => expectDefined(tasks.get(taskId)) as never,
  );
  vi.mocked(Task.create).mockImplementation(async (bot) => fakeTask(`task-new-${bot}`) as never);
  for (const key of [MASTER.key, ENG.key]) {
    await mountSlackApp({} as Application, {
      key,
      slackBotToken: 'xoxb-test',
      slackAppToken: 'xapp-test',
    });
  }
});

describe('who handles an event, with two apps in one channel', () => {
  it('a post by any Archie app is never routed, by either app', async () => {
    taskOnThread('master', 1);
    await deliverToBoth(reply('done', { user: 'U_ENG', bot_id: 'B_ENG' }));

    // Slack does deliver one app's mention of another as `app_mention`; it must not loop.
    await deliver(MASTER, 'app_mention', {
      type: 'app_mention',
      channel: CHANNEL,
      user: 'U_ENG',
      bot_id: 'B_ENG',
      text: '<@U_MASTER> over to you',
      ts: REPLY,
      thread_ts: ROOT,
    });

    expect(slackCallsBy(MASTER)).toEqual([]);
    expect(slackCallsBy(ENG)).toEqual([]);
    expect(tasks.get('task-master')?.sendMessage).not.toHaveBeenCalled();
  });

  it('an app_mention is handled by the app it was sent to, and records that it was addressed', async () => {
    taskOnThread('master', 1);
    const event = reply('<@U_ENG> can you look?');
    await deliverToBoth(event);
    await deliver(ENG, 'app_mention', { ...event, type: 'app_mention' });

    expect(slackCallsBy(MASTER)).toEqual([]);
    expect(addReaction).toHaveBeenCalledExactlyOnceWith(ENG, CHANNEL, REPLY, 'eyes');
    expect(Task.create).toHaveBeenCalledExactlyOnceWith('engineering');
    const created = expectDefined(tasks.get('task-new-engineering'));
    expect(created.noteEngaged).toHaveBeenCalledOnce();
    expect(created.sendMessage).toHaveBeenCalledOnce();
  });

  it('a DM is handled by the app whose DM it is', async () => {
    await deliver(ENG, 'message', {
      type: 'message',
      channel: 'D0ENG',
      user: 'U_DEV',
      text: 'hello',
      ts: REPLY,
    });

    expect(addReaction).toHaveBeenCalledExactlyOnceWith(ENG, 'D0ENG', REPLY, 'eyes');
    expect(Task.create).toHaveBeenCalledExactlyOnceWith('engineering');
    expect(slackCallsBy(MASTER)).toEqual([]);
  });

  it('a button click is handled by the app that received it', async () => {
    const task = taskOnThread('engineering', 1);
    const approve = expectDefined(appOf(ENG).actions.get('approve_edit_mode'));
    await approve({
      ack: vi.fn(),
      action: { value: 'task-engineering' },
      body: { user: { id: 'U_DEV' }, channel: { id: CHANNEL }, message: { ts: REPLY } },
    });

    expect(getUserInfo).toHaveBeenCalledExactlyOnceWith(ENG, 'U_DEV');
    expect(task.handleEditModeApproval).toHaveBeenCalledOnce();
    expect(slackCallsBy(MASTER)).toEqual([]);
  });

  it('a reply without a mention goes only to the app that has a task there and owns the thread', async () => {
    const master = taskOnThread('master', 1);
    const eng = taskOnThread('engineering', 2);
    await deliverToBoth(reply());

    expect(eng.sendMessage).toHaveBeenCalledOnce();
    expect(master.sendMessage).not.toHaveBeenCalled();
    expect(slackCallsBy(MASTER)).toEqual([]);
    expect(addReaction).not.toHaveBeenCalled();
  });

  it('a reply without a mention is ignored by an app that has a task there but does not own the thread', async () => {
    const master = taskOnThread('master', 3);
    const eng = taskOnThread('engineering', 2);
    await deliverToBoth(reply());

    expect(master.sendMessage).toHaveBeenCalledOnce();
    expect(eng.sendMessage).not.toHaveBeenCalled();
    expect(slackCallsBy(ENG)).toEqual([]);
  });

  it('a reply that mentions another Archie bot is left to that bot', async () => {
    const master = taskOnThread('master', 1);
    const event = reply('<@U_ENG> what do you think?');
    await deliverToBoth(event);

    expect(slackCallsBy(MASTER)).toEqual([]);
    expect(slackCallsBy(ENG)).toEqual([]);
    expect(master.sendMessage).not.toHaveBeenCalled();
  });

  it('a reply to a thread an app started, with no task yet, starts that app’s task', async () => {
    threadStarter = ENG;
    await deliverToBoth(reply());

    expect(Task.create).toHaveBeenCalledExactlyOnceWith('engineering');
    expect(addReaction).toHaveBeenCalledExactlyOnceWith(ENG, CHANNEL, REPLY, 'eyes');
  });

  it('a top-level message matching a trigger is handled by the app that owns the trigger', async () => {
    const trigger = channelTrigger('engineering');
    vi.mocked(getChannelMessageTriggers).mockImplementation((_channel, bot) =>
      bot === 'engineering' ? [trigger] : [],
    );
    await deliverToBoth({
      type: 'message',
      channel: CHANNEL,
      user: 'U_DEV',
      text: 'deploy failed',
      ts: ROOT,
    });

    expect(fireTrigger).toHaveBeenCalledOnce();
    expect(vi.mocked(fireTrigger).mock.calls[0]?.[0]).toBe(trigger);
    expect(slackCallsBy(MASTER)).toEqual([]);
  });

  it('proactivity observes master’s copy only', async () => {
    const event = { type: 'message', channel: CHANNEL, user: 'U_DEV', text: 'hi', ts: ROOT };
    await deliverToBoth(event);
    await deliver(ENG, 'app_mention', { ...event, type: 'app_mention', text: '<@U_ENG> hi' });

    expect(observeSlack).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ts: ROOT, event_id: 'Ev1' }),
    );
  });
});

describe('rules across apps', () => {
  it('one handler per message: each kind of copy is acted on by exactly one app', async () => {
    taskOnThread('master', 1);
    taskOnThread('engineering', 2);
    await deliverToBoth(reply());
    await deliverToBoth(reply('<@U_MASTER> and you?'));
    await deliver(MASTER, 'app_mention', { ...reply('<@U_MASTER> and you?'), type: 'app_mention' });

    const woken = [...tasks.values()].map((task) => task.sendMessage.mock.calls.length);
    expect(woken).toEqual([1, 1]);
  });

  it('a sibling’s post never fires another app’s trigger', async () => {
    const trigger = channelTrigger('master');
    vi.mocked(getChannelMessageTriggers).mockImplementation((_channel, bot) =>
      bot === 'master' ? [trigger] : [],
    );
    await deliverToBoth({
      type: 'message',
      channel: CHANNEL,
      user: 'U_ENG',
      bot_id: 'B_ENG',
      text: 'deploy failed',
      ts: ROOT,
    });

    expect(fireTrigger).not.toHaveBeenCalled();
    expect(slackCallsBy(MASTER)).toEqual([]);
  });

  it('two tasks of different bots on one thread: a mention reaches the mentioned bot’s own task', async () => {
    const master = taskOnThread('master', 2);
    const eng = taskOnThread('engineering', 1);
    await deliver(ENG, 'app_mention', { ...reply('<@U_ENG> your turn'), type: 'app_mention' });

    expect(eng.sendMessage).toHaveBeenCalledOnce();
    expect(eng.noteEngaged).toHaveBeenCalledOnce();
    expect(master.sendMessage).not.toHaveBeenCalled();
    expect(addReaction).toHaveBeenCalledExactlyOnceWith(ENG, CHANNEL, REPLY, 'eyes');
  });
});

describe('master alone decides every event kind as before', () => {
  beforeEach(async () => {
    __resetSlackRuntimesForTests();
    bolt.apps.length = 0;
    await mountSlackApp({} as Application, {
      key: MASTER.key,
      slackBotToken: 'xoxb-test',
      slackAppToken: 'xapp-test',
    });
  });

  const watchingTrigger = channelTrigger('master');
  const own = { user: 'U_MASTER', bot_id: 'B_MASTER' };
  const dm = { type: 'message', channel: 'D0DEV', user: 'U_DEV', text: 'hi', ts: REPLY };
  const topLevel = { type: 'message', channel: CHANNEL, user: 'U_DEV', text: 'hi', ts: ROOT };

  // What the handlers did before one decision function owned these choices: whether the copy reached task
  // routing (read its thread), whether it was acknowledged with :eyes:, and whether proactivity saw it.
  const cases: Array<{
    name: string;
    handler: 'app_mention' | 'message';
    event: Record<string, unknown>;
    taskOnThread?: boolean;
    watched?: boolean;
    routed: boolean;
    eyes: boolean;
  }> = [
    {
      name: 'a mention',
      handler: 'app_mention',
      event: { ...reply('<@U_MASTER> hi'), type: 'app_mention' },
      routed: true,
      eyes: true,
    },
    {
      name: 'its own mention of itself',
      handler: 'app_mention',
      event: { ...reply('<@U_MASTER> hi', own), type: 'app_mention' },
      routed: false,
      eyes: false,
    },
    { name: 'a DM', handler: 'message', event: dm, routed: true, eyes: true },
    {
      name: 'a DM with a mention',
      handler: 'message',
      event: { ...dm, text: '<@U_MASTER> hi' },
      routed: true,
      eyes: true,
    },
    {
      name: 'its own DM post',
      handler: 'message',
      event: { ...dm, ...own },
      routed: false,
      eyes: false,
    },
    { name: 'a reply, no task', handler: 'message', event: reply(), routed: true, eyes: false },
    {
      name: 'a reply to its task',
      handler: 'message',
      event: reply(),
      taskOnThread: true,
      routed: true,
      eyes: false,
    },
    {
      name: 'a reply that mentions it',
      handler: 'message',
      event: reply('<@U_MASTER> hi'),
      taskOnThread: true,
      routed: false,
      eyes: false,
    },
    {
      name: 'its own reply',
      handler: 'message',
      event: reply('done', own),
      taskOnThread: true,
      routed: false,
      eyes: false,
    },
    {
      name: 'its own reply by user id only',
      handler: 'message',
      event: reply('done', { user: 'U_MASTER' }),
      taskOnThread: true,
      routed: false,
      eyes: false,
    },
    {
      name: 'another app’s reply',
      handler: 'message',
      event: reply('build failed', { user: undefined, bot_id: 'B_THIRD' }),
      taskOnThread: true,
      routed: true,
      eyes: false,
    },
    {
      name: 'a noise subtype in a thread',
      handler: 'message',
      event: reply('joined', { subtype: 'channel_join' }),
      taskOnThread: true,
      routed: false,
      eyes: false,
    },
    {
      name: 'a top-level message',
      handler: 'message',
      event: topLevel,
      routed: false,
      eyes: false,
    },
    {
      name: 'a watched top-level message',
      handler: 'message',
      event: topLevel,
      watched: true,
      routed: true,
      eyes: false,
    },
    {
      name: 'a watched top-level message that mentions it',
      handler: 'message',
      event: { ...topLevel, text: '<@U_MASTER> hi' },
      watched: true,
      routed: false,
      eyes: false,
    },
  ];

  for (const c of cases) {
    it(`${c.name}: ${c.routed ? 'routed' : 'not routed'}${c.eyes ? ', acknowledged' : ''}, observed`, async () => {
      if (c.taskOnThread) taskOnThread('master', 1);
      if (c.watched) vi.mocked(getChannelMessageTriggers).mockReturnValue([watchingTrigger]);
      await deliver(MASTER, c.handler, c.event);

      expect(observeSlack).toHaveBeenCalledOnce();
      expect(vi.mocked(fetchSlackThread).mock.calls.length > 0).toBe(c.routed);
      expect(vi.mocked(addReaction).mock.calls.length > 0).toBe(c.eyes);
    });
  }
});
