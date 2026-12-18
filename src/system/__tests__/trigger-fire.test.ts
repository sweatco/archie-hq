/**
 * `fireTrigger` — what a fired trigger's task owns before its first agent turn.
 *
 * A trigger fire spawns a brand-new task, and the only thing that task knows about the world is what this function wires into it. Two properties are pinned here.
 *
 * On a MESSAGE fire the triggering message has to be ingested, not announced: it goes through `Task.append`, the same path every other Slack task uses, so the message is rendered once — with its `msg:<ts>` id and its redaction verdict — and the thread it was posted in becomes the task's default channel. The entries `append` returns then ride along inline on the PM's wake, because there is one agent on the task and a pointer at a file is a wake it cannot act on. The ingestion floor covers the case `fetchSlackThread` cannot: it drops a raw message with neither a `user` nor a `botId`, so the triggering message is sometimes absent from the thread it was fetched from, and the rendered body is written directly instead.
 *
 * On a SCHEDULE fire there is no thread at all, so the task is homed in the bound channel instead: `home_channel` is what lets its first `post_to_user` open the task's own thread there, which is what makes a human reply to the result land back on the task that produced it rather than on a stranger. That channel's standing context — its canvas brief and its pin index — is refreshed as part of the fire, before `sendMessage` assembles the first agent's system prompt, because inbound Slack events are the only other thing that refreshes those stores and a scheduled run is not one.
 *
 * The seams are mocked at module level, but `Task` deliberately is not fully replaced — only its static factory is. One describe below drives the REAL `Task.append` through `fireTrigger`, because "the redaction policy applies to a triggered task too" is a claim about the real ingestion path and a fake `append` spy cannot support it.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { SlackThread, TaskMetadata } from '../../types/task.js';
import type { AgentDef } from '../../types/agent.js';
import type { Trigger } from '../../types/trigger.js';

const CHANNEL = 'C0WATCHED';
const CHANNEL_NAME = 'watched';
const TRIGGER_TS = '1700000000.000100';
const BODY = 'deploy failed on prod (build 4711)';

const {
  taskCreateMock,
  appendSlackMessageMock,
  downloadMessageFilesMock,
  isChannelReachableMock,
  postSlackMessageMock,
  saveTriggerMock,
  ensureChannelCanvasMock,
  ensureChannelPinsMock,
  classifySlackMemoryScopeMock,
} = vi.hoisted(() => ({
  taskCreateMock: vi.fn(),
  appendSlackMessageMock: vi.fn(),
  downloadMessageFilesMock: vi.fn(),
  isChannelReachableMock: vi.fn(),
  postSlackMessageMock: vi.fn(),
  saveTriggerMock: vi.fn(),
  ensureChannelCanvasMock: vi.fn(),
  ensureChannelPinsMock: vi.fn(),
  classifySlackMemoryScopeMock: vi.fn(),
}));

// Partial mocks throughout (`importOriginal` + override) rather than bare factories: `Task` pulls in the
// slack client, persistence and the canvas/pins modules for its own reasons, and a factory listing only
// the handful of exports this file cares about would break those imports instead of the test.
vi.mock('../../tasks/task.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../tasks/task.js')>();
  // The real class is kept — the last describe constructs one and lets `append` run for real — and only
  // the static factory `fireTrigger` calls is replaced.
  return { ...actual, Task: Object.assign(actual.Task, { create: taskCreateMock }) };
});

vi.mock('../../tasks/persistence.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../tasks/persistence.js')>();
  return {
    ...actual,
    appendSlackMessage: appendSlackMessageMock,
    downloadMessageFiles: downloadMessageFilesMock,
  };
});

vi.mock('../../connectors/slack/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../connectors/slack/client.js')>();
  return {
    ...actual,
    isChannelReachable: isChannelReachableMock,
    postSlackMessage: postSlackMessageMock,
    classifySlackMemoryScope: classifySlackMemoryScopeMock,
    // Without this the redaction case is a dead branch: `isExternalUser` fails open to false when the
    // Slack client was never initialised, so `shouldRedact` would say no and the case would assert the
    // ordinary path under a redacted-looking fixture.
    isExternalUser: (user: { teamId?: string }) => user.teamId === 'T_OTHER',
  };
});

vi.mock('../../connectors/slack/channel-canvas.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../connectors/slack/channel-canvas.js')>();
  return { ...actual, ensureChannelCanvas: ensureChannelCanvasMock };
});

vi.mock('../../connectors/slack/channel-pins.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../connectors/slack/channel-pins.js')>();
  return { ...actual, ensureChannelPins: ensureChannelPinsMock };
});

vi.mock('../trigger-store.js', () => ({
  saveTrigger: saveTriggerMock,
  deleteTrigger: vi.fn(),
  listTriggers: vi.fn().mockResolvedValue([]),
}));

vi.mock('../../agents/spawn.js', () => ({ spawnAgent: vi.fn() }));

vi.mock('../logger.js', () => ({
  logger: {
    system: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    plain: vi.fn(),
    server: vi.fn(),
    slack: vi.fn(),
    agent: vi.fn(),
  },
}));

import {
  dailyFireCount,
  deindexTrigger,
  fireTrigger,
  getChannelMessageTriggers,
  indexTrigger,
} from '../trigger-scheduler.js';
import { Task } from '../../tasks/task.js';
import { expectDefined } from '../../test-support/assertions.js';
import {
  __resetSlackRuntimesForTests,
  registerSlackRuntime,
} from '../../connectors/slack/runtime.js';
import { fakeSlackRuntime } from '../../test-support/slack-runtime.js';

const MASTER = fakeSlackRuntime('master');
const ENG = fakeSlackRuntime('eng');
registerSlackRuntime(MASTER);
registerSlackRuntime(ENG);

// The constructor is private, and the real `Task.create` touches disk — the redaction case needs a real
// instance without either, so it is built through the same cast `append-render-ordering.test.ts` uses.
const TaskCtor = Task as unknown as new (
  taskId: string,
  metadata: TaskMetadata,
  pmDef: AgentDef,
) => Task;
const PM_DEF = {
  id: 'pm-agent',
  key: 'pm',
  role: 'PM',
  expertise: '',
  pluginName: 'core',
  visibility: 'global',
  isPm: true,
} as AgentDef;

interface FakeTask {
  taskId: string;
  metadata: Record<string, unknown>;
  append: ReturnType<typeof vi.fn>;
  linkSlackThread: ReturnType<typeof vi.fn>;
  sendMessage: ReturnType<typeof vi.fn>;
  debouncedSave: ReturnType<typeof vi.fn>;
  save: ReturnType<typeof vi.fn>;
  setMemoryDestination: ReturnType<typeof vi.fn>;
}

let createdTasks: FakeTask[] = [];

function fakeTask(n: number): FakeTask {
  return {
    taskId: `task-${n}`,
    metadata: { task_id: `task-${n}`, channels: {}, default_channel: null },
    append: vi
      .fn()
      .mockResolvedValue({ linkedNewThread: true, entries: [`[ts] [<@U1:R> in #dm] ${BODY}`] }),
    linkSlackThread: vi.fn(),
    sendMessage: vi.fn().mockResolvedValue(undefined),
    debouncedSave: vi.fn(),
    save: vi.fn().mockResolvedValue(undefined),
    setMemoryDestination: vi.fn(function (this: FakeTask, channelId: string) {
      this.metadata.memory_destination = { channel_id: channelId };
    }),
  };
}

function makeTrigger(over: Partial<Trigger> = {}): Trigger {
  return {
    id: 'trg-20260819-1200-abc123',
    status: 'enabled',
    created_by: 'U_DEV',
    created_at: '2026-08-19T12:00:00.000Z',
    binding: { type: 'channel', channel_id: CHANNEL, channel_name: CHANNEL_NAME },
    conditions: [{ type: 'channel_message', channel_id: CHANNEL }],
    action: { prompt: 'look into the failure' },
    summary: 'watch the deploy bot',
    ...over,
  };
}

function messageThread(over: Partial<SlackThread> = {}): SlackThread {
  return {
    threadId: TRIGGER_TS,
    channel: { id: CHANNEL, name: CHANNEL_NAME },
    shared: false,
    currentMessageTs: TRIGGER_TS,
    rootAuthorWasBot: false,
    messages: [
      {
        user: { id: 'U_DEV', username: 'dev', realName: 'A Dev' },
        ownText: BODY,
        ts: TRIGGER_TS,
      },
    ],
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  createdTasks = [];
  taskCreateMock.mockImplementation(async () => {
    const task = fakeTask(createdTasks.length + 1);
    createdTasks.push(task);
    return task as unknown as Task;
  });
  appendSlackMessageMock.mockResolvedValue(`[ts] [unknown in #${CHANNEL_NAME}] ${BODY}`);
  downloadMessageFilesMock.mockImplementation(
    async (_taskId: string, files: Array<Record<string, unknown>>) =>
      files.map((f) => ({ ...f, localPath: '/sessions/t1/attachments/f.pdf' })),
  );
  isChannelReachableMock.mockResolvedValue(true);
  postSlackMessageMock.mockResolvedValue(undefined);
  saveTriggerMock.mockResolvedValue(undefined);
  ensureChannelCanvasMock.mockResolvedValue(undefined);
  ensureChannelPinsMock.mockResolvedValue(undefined);
  classifySlackMemoryScopeMock.mockResolvedValue({ kind: 'public', channel_id: CHANNEL });
});

describe('a message fire ingests its thread', () => {
  it('appends the fetched thread and never links it a second time', async () => {
    const thread = messageThread();

    await fireTrigger(
      makeTrigger(),
      {
        kind: 'message',
        thread,
        body: BODY,
        authorId: 'U_DEV',
        channelName: CHANNEL_NAME,
      },
      () => Task.create(),
    );

    const task = expectDefined(createdTasks[0]);
    expect(task.append).toHaveBeenCalledTimes(1);
    // The exact object dispatch fetched, not a reconstruction of it.
    expect(expectDefined(task.append.mock.calls[0])[0]).toBe(thread);
    // `append` links `slack:<channel>:<threadId>` and promotes it to `default_channel` itself, so a
    // `linkSlackThread` alongside it would write the same record twice.
    expect(task.linkSlackThread).not.toHaveBeenCalled();
    // The thread carried the triggering message, so the ingestion floor stays out of the way.
    expect(appendSlackMessageMock).not.toHaveBeenCalled();
  });

  it('seeds the agent with where to reply and with the message that fired it', async () => {
    await fireTrigger(
      makeTrigger(),
      {
        kind: 'message',
        thread: messageThread(),
        body: BODY,
        authorId: 'U_DEV',
        channelName: CHANNEL_NAME,
      },
      () => Task.create(),
    );

    const task = expectDefined(createdTasks[0]);
    expect(task.sendMessage).toHaveBeenCalledTimes(1);
    const seed = expectDefined(task.sendMessage.mock.calls[0])[0] as string;
    expect(seed).toContain('default channel');
    // The entries `append` returned ride along inline. There is one agent on the task now, so
    // pointing it at knowledge.log — a file its prompt no longer mentions — bought nothing.
    expect(seed).toContain('The message that fired this:');
    expect(seed).toContain(BODY);
    expect(seed).not.toContain('knowledge.log');
  });

  it('posts no preamble to Slack', async () => {
    await fireTrigger(
      makeTrigger(),
      {
        kind: 'message',
        thread: messageThread(),
        body: BODY,
        authorId: 'U_DEV',
        channelName: CHANNEL_NAME,
      },
      () => Task.create(),
    );

    // The first thing the channel sees is the agent's actual answer, in the thread it already owns.
    expect(postSlackMessageMock).not.toHaveBeenCalled();
  });

  it('spawns an independent task per fire — N matching messages, N tasks', async () => {
    const trigger = makeTrigger();
    const ctx = {
      kind: 'message' as const,
      body: BODY,
      authorId: 'U_DEV',
      channelName: CHANNEL_NAME,
    };

    await fireTrigger(trigger, { ...ctx, thread: messageThread() }, () => Task.create());
    await fireTrigger(
      trigger,
      {
        ...ctx,
        thread: messageThread({
          threadId: '1700000000.000200',
          currentMessageTs: '1700000000.000200',
          messages: [],
        }),
      },
      () => Task.create(),
    );

    expect(taskCreateMock).toHaveBeenCalledTimes(2);
    expect(createdTasks).toHaveLength(2);
    expect(createdTasks[0]).not.toBe(createdTasks[1]);
    // Each task got its own single wake — no fire ever reused another's task.
    expect(expectDefined(createdTasks[0]).sendMessage).toHaveBeenCalledTimes(1);
    expect(expectDefined(createdTasks[1]).sendMessage).toHaveBeenCalledTimes(1);
  });

  // The recurring shape of the same rule, and the one that matters for a schedule: a trigger that fires every
  // morning must not reopen yesterday's task or speak in yesterday's thread. Each fire gets its own task with
  // its own home channel and nothing linked yet, so each opens its own thread when it posts. The message case
  // above cannot stand in for this one — `Task.create()` sits above the kind branch, but "above" is exactly the
  // kind of thing an edit moves, and a schedule fire is the shape where reuse would be tempting to add.
  it('spawns an independent task per fire — a recurring schedule firing twice', async () => {
    const trigger = makeTrigger();

    await fireTrigger(trigger, { kind: 'schedule' }, () => Task.create());
    await fireTrigger(trigger, { kind: 'schedule' }, () => Task.create());

    expect(taskCreateMock).toHaveBeenCalledTimes(2);
    expect(createdTasks).toHaveLength(2);
    expect(createdTasks[0]).not.toBe(createdTasks[1]);
    for (const task of createdTasks) {
      expect(expectDefined(task).metadata.home_channel).toEqual({
        channel_id: CHANNEL,
        channel_name: CHANNEL_NAME,
      });
      // Nothing carried over from the other fire: no linked thread, no default channel, one wake each.
      expect(expectDefined(task).metadata.channels).toEqual({});
      expect(expectDefined(task).metadata.default_channel).toBeNull();
      expect(expectDefined(task).sendMessage).toHaveBeenCalledTimes(1);
      expect(expectDefined(task).linkSlackThread).not.toHaveBeenCalled();
    }
  });

  it('writes the rendered body itself when the fetched thread does not contain the triggering message', async () => {
    // The shape `fetchSlackThread` returns for a payload with neither a `user` nor a `bot_id`: the thread
    // exists, but the message that fired the trigger was dropped from it. `authorId` is absent for the same
    // reason the fetch dropped the message — the dispatch reads `event.user || raw?.bot_id`, and neither was
    // there — which is precisely what the floor keys on, so it must be absent here too.
    const thread = messageThread({ messages: [] });

    await fireTrigger(
      makeTrigger(),
      {
        kind: 'message',
        thread,
        body: BODY,
        channelName: CHANNEL_NAME,
      },
      () => Task.create(),
    );

    const task = expectDefined(createdTasks[0]);
    // `append` still runs — it is what registers the channel and promotes `default_channel`; only its
    // per-message loop had nothing to walk.
    expect(task.append).toHaveBeenCalledTimes(1);
    expect(task.linkSlackThread).not.toHaveBeenCalled();

    expect(appendSlackMessageMock).toHaveBeenCalledTimes(1);
    const call = expectDefined(appendSlackMessageMock.mock.calls[0]);
    expect(call[0]).toBe('task-1');
    expect(call[1]).toEqual({ id: CHANNEL, name: CHANNEL_NAME });
    expect(call[2]).toBe(TRIGGER_TS);
    expect(call[4]).toBe(BODY);
    // The `msg:<ts>` id the log entry is keyed by — without it the entry cannot be reacted to or cited.
    expect(call[5]).toEqual({ ts: TRIGGER_TS });
  });
});

// The floor is a direct write to knowledge.log that bypasses `Task.append`, and therefore bypasses the redaction policy every other write to that log goes through. It exists for exactly one shape, and the four conditions below are what keep it to that shape.
//
// `fetchSlackThread` drops a raw message with neither a `user` nor a `botId`, which is the ONLY reason the triggering message can legitimately be missing from the thread it was fetched from — and the dispatch derives `authorId` from the same two fields (`event.user || raw?.bot_id`), so that shape is exactly "no authorId". The fetch filter also drops a bot post from a foreign workspace, and the dispatch-side gate meant to catch those first reads different fields (`bot_profile.team_id || team`), so a payload carrying no team at all can clear dispatch and still be dropped by the fetch. Firing the floor on ANY absence from the thread would therefore re-admit that content — an external bot's message, unredacted, written straight into the log. The remaining condition refuses a write that would misrepresent the log: no body means an entry claiming a message with no text. The message's ts is read off `thread.threadId`, because dispatch fires only on top-level messages — so the thread's root IS the firing message, and the check asks whether the fetched thread contained its own root.
describe('the ingestion floor fires only for the shape the fetch filter drops', () => {
  const floorCtx = {
    kind: 'message' as const,
    body: BODY,
    channelName: CHANNEL_NAME,
  };

  /** The absent-message shape: the thread came back without the message that fired the trigger. */
  const emptyThread = () => messageThread({ messages: [] });

  it('writes the body when there is no author, a body, a ts, and the thread lacks the message', async () => {
    await fireTrigger(makeTrigger(), { ...floorCtx, thread: emptyThread() }, () => Task.create());

    expect(appendSlackMessageMock).toHaveBeenCalledTimes(1);
    const call = expectDefined(appendSlackMessageMock.mock.calls[0]);
    expect(call[4]).toBe(BODY);
    expect(call[5]).toEqual({ ts: TRIGGER_TS });
    // The floor's line joins the inline batch too — otherwise the one message the
    // fetch dropped would be the one message the PM's wake does not carry.
    const seed = expectDefined(
      expectDefined(createdTasks[0]).sendMessage.mock.calls[0],
    )[0] as string;
    expect(seed).toContain(`[unknown in #${CHANNEL_NAME}] ${BODY}`);
  });

  // The one that matters: an identified author means the fetch dropped the message for some OTHER reason —
  // a foreign-workspace bot post is the known one — and that content must go through the redaction policy
  // or not be written at all. Writing it here would make the floor a hole in that policy.
  it('writes nothing when the message HAD an author id', async () => {
    await fireTrigger(
      makeTrigger(),
      {
        ...floorCtx,
        thread: emptyThread(),
        authorId: 'B_FOREIGN_BOT',
      },
      () => Task.create(),
    );

    expect(appendSlackMessageMock).not.toHaveBeenCalled();
  });

  it('writes nothing when the rendered body is empty', async () => {
    await fireTrigger(makeTrigger(), { ...floorCtx, thread: emptyThread(), body: '' }, () =>
      Task.create(),
    );

    expect(appendSlackMessageMock).not.toHaveBeenCalled();
  });

  // `append` already wrote this message through the real renderer, with its redaction verdict and its
  // `msg:<ts>` id. A second write would duplicate it in the log the delegated agents read.
  it('writes nothing when the fetched thread does contain the triggering message', async () => {
    await fireTrigger(makeTrigger(), { ...floorCtx, thread: messageThread() }, () => Task.create());

    expect(appendSlackMessageMock).not.toHaveBeenCalled();
  });
});

describe('a schedule fire homes its task in the bound channel', () => {
  it('records the bound channel as the task home', async () => {
    await fireTrigger(makeTrigger(), { kind: 'schedule' }, () => Task.create());

    expect(expectDefined(createdTasks[0]).metadata.home_channel).toEqual({
      channel_id: CHANNEL,
      channel_name: CHANNEL_NAME,
    });
    expect(expectDefined(createdTasks[0]).metadata.memory_destination).toEqual({
      channel_id: CHANNEL,
    });
  });

  it('fixes the destination before the first agent turn', async () => {
    await fireTrigger(makeTrigger(), { kind: 'schedule' }, () => Task.create());

    expect(
      expectDefined(
        expectDefined(createdTasks[0]).setMemoryDestination.mock.invocationCallOrder[0],
      ),
    ).toBeLessThan(
      expectDefined(expectDefined(createdTasks[0]).sendMessage.mock.invocationCallOrder[0]),
    );
    expect(expectDefined(createdTasks[0]).save).toHaveBeenCalledWith(true);
    expect(
      expectDefined(expectDefined(createdTasks[0]).save.mock.invocationCallOrder[0]),
    ).toBeLessThan(
      expectDefined(expectDefined(createdTasks[0]).sendMessage.mock.invocationCallOrder[0]),
    );
  });

  it("refreshes that channel's canvas and pin index before the first agent spawns", async () => {
    await fireTrigger(makeTrigger(), { kind: 'schedule' }, () => Task.create());

    // The scan is called exactly as any other caller calls it, announcements included. A canvas adoption notice
    // reports a real change to what Archie reads in this channel and carries no task footer, so it cannot be
    // mistaken for the automation's own result — "firing posts no preamble" is about the fire not announcing
    // ITSELF, which is asserted separately below.
    expect(ensureChannelCanvasMock).toHaveBeenCalledWith(MASTER, CHANNEL);
    expect(ensureChannelPinsMock).toHaveBeenCalledWith(MASTER, CHANNEL);
    // Ordering is the point, not the calls: `sendMessage` assembles the first agent's system prompt inside
    // its own await (deliver → ensureAgentSpawned → agent.spawn), so a scan that lands afterwards reaches
    // nothing the agent doing the work can read.
    const sendMessage = expectDefined(createdTasks[0]).sendMessage;
    expect(sendMessage).toHaveBeenCalledTimes(1);
    const sendOrder = expectDefined(sendMessage.mock.invocationCallOrder[0]);
    expect(expectDefined(ensureChannelCanvasMock.mock.invocationCallOrder[0])).toBeLessThan(
      sendOrder,
    );
    expect(expectDefined(ensureChannelPinsMock.mock.invocationCallOrder[0])).toBeLessThan(
      sendOrder,
    );
  });

  it("scans with the trigger's own bot", async () => {
    await fireTrigger(makeTrigger({ bot: 'eng' }), { kind: 'schedule' }, () => Task.create());

    expect(isChannelReachableMock).toHaveBeenCalledWith(ENG, CHANNEL);
    expect(ensureChannelCanvasMock).toHaveBeenCalledWith(ENG, CHANNEL);
    expect(ensureChannelPinsMock).toHaveBeenCalledWith(ENG, CHANNEL);
  });

  it('pauses without Slack, which cannot check the bound channel', async () => {
    __resetSlackRuntimesForTests();
    try {
      await fireTrigger(makeTrigger(), { kind: 'schedule' }, () => Task.create());
    } finally {
      registerSlackRuntime(MASTER);
      registerSlackRuntime(ENG);
    }

    expect(isChannelReachableMock).not.toHaveBeenCalled();
    expect(saveTriggerMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'paused' }));
    expect(taskCreateMock).not.toHaveBeenCalled();
    expect(ensureChannelCanvasMock).not.toHaveBeenCalled();
  });

  it('posts no preamble — the thread root is the result itself', async () => {
    await fireTrigger(makeTrigger(), { kind: 'schedule' }, () => Task.create());

    expect(postSlackMessageMock).not.toHaveBeenCalled();
  });

  it('seeds the agent with the thread-opening rule rather than a channel to post at', async () => {
    await fireTrigger(makeTrigger(), { kind: 'schedule' }, () => Task.create());

    const seed = expectDefined(
      expectDefined(createdTasks[0]).sendMessage.mock.calls[0],
    )[0] as string;
    expect(seed).toContain('post_to_user');
    expect(seed).toContain(`#${CHANNEL_NAME}`);
    // The old seed handed the agent a detached "post it to this channel id" instruction, which is exactly
    // what made a human reply to the result start a stranger task.
    expect(seed).not.toContain(CHANNEL);
    expect(seed).not.toMatch(/posting it to the channel/);
  });

  it('leaves a message fire unhomed and costs it no scan', async () => {
    await fireTrigger(
      makeTrigger(),
      {
        kind: 'message',
        thread: messageThread(),
        body: BODY,
        authorId: 'U_DEV',
        channelName: CHANNEL_NAME,
      },
      () => Task.create(),
    );

    // A message fire already owns a thread, and the event path that dispatched it already scanned the
    // channel on the way in.
    expect(expectDefined(createdTasks[0]).metadata.home_channel).toBeUndefined();
    expect(ensureChannelCanvasMock).not.toHaveBeenCalled();
    expect(ensureChannelPinsMock).not.toHaveBeenCalled();
  });

  it('homes nothing and scans nothing when the bound channel is gone', async () => {
    isChannelReachableMock.mockResolvedValue(false);

    await fireTrigger(makeTrigger(), { kind: 'schedule' }, () => Task.create());

    // The pre-flight pauses the trigger and returns before a task exists at all, so there is nothing to
    // home and no channel worth scanning.
    expect(taskCreateMock).not.toHaveBeenCalled();
    expect(ensureChannelCanvasMock).not.toHaveBeenCalled();
    expect(ensureChannelPinsMock).not.toHaveBeenCalled();
  });
});

describe('the daily run cap', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('is off unless the variable sets one', async () => {
    const before = dailyFireCount();
    for (let fire = 0; fire < 201; fire++)
      await fireTrigger(makeTrigger(), { kind: 'schedule' }, () => Task.create());

    expect(dailyFireCount() - before).toBe(201);
    expect(postSlackMessageMock).not.toHaveBeenCalled();
  });

  it('drops a schedule fire past the cap and tells its creator', async () => {
    await fireTrigger(makeTrigger(), { kind: 'schedule' }, () => Task.create());
    vi.stubEnv('ARCHIE_TRIGGERS_DAILY_RUN_CAP', String(dailyFireCount()));
    taskCreateMock.mockClear();

    await fireTrigger(makeTrigger(), { kind: 'schedule' }, () => Task.create());

    expect(taskCreateMock).not.toHaveBeenCalled();
    const [slack, notice] = expectDefined(postSlackMessageMock.mock.calls[0]) as [
      unknown,
      { channel: string; text: string },
    ];
    expect(slack).toBe(MASTER);
    expect(notice.channel).toBe('U_DEV');
    expect(notice.text).toContain('daily limit of automated runs');
  });
});

describe('a schedule fire on a DM-bound trigger homes its task in the DM', () => {
  const DM_USER = 'U0DANA';
  const DM_CHANNEL = 'D0DANA';
  const DM_NAME = 'DM with Dana';

  const dmTrigger = () =>
    makeTrigger({
      binding: { type: 'user', user_id: DM_USER, channel_id: DM_CHANNEL, channel_name: DM_NAME },
      conditions: [
        { type: 'schedule', tz: 'UTC', cron: '0 9 * * *', next_run_at: '2099-01-01T09:00:00.000Z' },
      ],
    });

  it('records the bound DM as the task home', async () => {
    await fireTrigger(dmTrigger(), { kind: 'schedule' }, () => Task.create());

    expect(expectDefined(createdTasks[0]).metadata.home_channel).toEqual({
      channel_id: DM_CHANNEL,
      channel_name: DM_NAME,
    });
  });

  it('never probes a DM for reachability, so a probe failure cannot pause it', async () => {
    isChannelReachableMock.mockResolvedValue(false);

    await fireTrigger(dmTrigger(), { kind: 'schedule' }, () => Task.create());

    expect(isChannelReachableMock).not.toHaveBeenCalled();
    expect(expectDefined(createdTasks[0]).metadata.home_channel).toEqual({
      channel_id: DM_CHANNEL,
      channel_name: DM_NAME,
    });
  });

  it('names the DM in the seed without a leading #', async () => {
    await fireTrigger(dmTrigger(), { kind: 'schedule' }, () => Task.create());

    const seed = expectDefined(
      expectDefined(createdTasks[0]).sendMessage.mock.calls[0],
    )[0] as string;
    expect(seed).toContain('post_to_user');
    expect(seed).toContain(DM_NAME);
    expect(seed).not.toContain(`#${DM_NAME}`);
  });

  it('scans no canvas and no pin index', async () => {
    await fireTrigger(dmTrigger(), { kind: 'schedule' }, () => Task.create());

    expect(ensureChannelCanvasMock).not.toHaveBeenCalled();
    expect(ensureChannelPinsMock).not.toHaveBeenCalled();
  });

  it('posts no preamble', async () => {
    await fireTrigger(dmTrigger(), { kind: 'schedule' }, () => Task.create());

    expect(postSlackMessageMock).not.toHaveBeenCalled();
  });
});

describe('a message fire ingests through the real Task.append', () => {
  // The claims above ride on a spy. This one cannot: "a triggered task obeys the same redaction policy as
  // every other Slack task" is a statement about the real ingestion path, so the fire below runs against a
  // real `Task` whose only stubs are the two persistence-adjacent seams (`debouncedSave`, `sendMessage`).
  function realTask(): Task {
    const metadata = {
      task_id: 'task-real',
      channels: {},
      default_channel: null,
      agent_sessions: {},
      repositories: [],
    } as unknown as TaskMetadata;
    const task = new TaskCtor('task-real', metadata, PM_DEF);
    const stubbed = task as unknown as {
      debouncedSave: () => void;
      sendMessage: unknown;
      save: () => Promise<void>;
    };
    stubbed.debouncedSave = () => {};
    stubbed.sendMessage = vi.fn().mockResolvedValue(undefined);
    stubbed.save = async () => {};
    return task;
  }

  it('writes the redaction placeholder and downloads nothing for an external author in a shared channel', async () => {
    const task = realTask();
    taskCreateMock.mockResolvedValue(task);

    const thread = messageThread({
      shared: true,
      messages: [
        {
          user: { id: 'U_EXT', username: 'ext', realName: 'Ext Contractor', teamId: 'T_OTHER' },
          ownText: BODY,
          ts: TRIGGER_TS,
          files: [
            {
              id: 'F1',
              name: 'runbook.pdf',
              mimetype: 'application/pdf',
              url_private: 'https://x/y',
            },
          ],
        },
      ],
    });

    await fireTrigger(
      makeTrigger(),
      {
        kind: 'message',
        thread,
        body: BODY,
        authorId: 'U_EXT',
        channelName: CHANNEL_NAME,
      },
      () => Task.create(),
    );

    expect(appendSlackMessageMock).toHaveBeenCalledTimes(1);
    expect(expectDefined(appendSlackMessageMock.mock.calls[0])[4]).toBe(
      '[redacted: external participant in shared channel]',
    );
    // A redacted message's files must never reach the task's attachments folder — the body that would
    // reference them is a placeholder.
    expect(downloadMessageFilesMock).not.toHaveBeenCalled();
    // And the real append took ownership of the thread, so a human reply routes back to this task.
    expect(task.metadata.default_channel).toBe(`slack:${CHANNEL}:${TRIGGER_TS}`);
  });
});

describe('the bot of a trigger', () => {
  afterEach(() => {
    deindexTrigger('trg-legacy');
    deindexTrigger('trg-engineering');
  });

  it('fires a master task for a trigger with no recorded bot', async () => {
    const createTask = vi.fn(() => Task.create());

    await fireTrigger(makeTrigger(), { kind: 'schedule' }, createTask);

    expect(createTask).toHaveBeenCalledWith('master');
  });

  it("fires a task of the trigger's bot", async () => {
    registerSlackRuntime(fakeSlackRuntime('engineering'));
    const createTask = vi.fn(() => Task.create());

    await fireTrigger(makeTrigger({ bot: 'engineering' }), { kind: 'schedule' }, createTask);

    expect(createTask).toHaveBeenCalledWith('engineering');
  });

  it("matches a channel message only for the trigger's bot, and a trigger with none for master", () => {
    indexTrigger(makeTrigger({ id: 'trg-legacy' }));
    indexTrigger(makeTrigger({ id: 'trg-engineering', bot: 'engineering' }));

    expect(getChannelMessageTriggers(CHANNEL, 'master').map((t) => t.id)).toEqual(['trg-legacy']);
    expect(getChannelMessageTriggers(CHANNEL, 'engineering').map((t) => t.id)).toEqual([
      'trg-engineering',
    ]);
  });
});
