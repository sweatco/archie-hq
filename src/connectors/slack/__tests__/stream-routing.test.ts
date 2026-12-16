/**
 * Which inbound Slack messages go to a conversation's home, driven through `handleSlackEvent` against mocked module boundaries (Slack client, Task, the home lookup).
 *
 * The rule under test: with homes enabled, a top-level message addressed to Archie goes to the home and creates no task. Everything else routes exactly as it does without a home: a reply inside a thread, a message whose thread already belongs to a task, and every message when the flag is off.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { homeEnabled, withHomeMock, takeAlongMock, settleMock } = vi.hoisted(() => ({
  homeEnabled: { value: true },
  withHomeMock: vi.fn(),
  takeAlongMock: vi.fn(),
  settleMock: vi.fn(),
}));

vi.mock('../client.js', () => ({
  initSlackClient: vi.fn(),
  updateMessage: vi.fn().mockResolvedValue(undefined),
  getBotUserId: vi.fn(() => 'U_ARCHIE'),
  fetchSlackThread: vi.fn(),
  getBotId: vi.fn(),
  addReaction: vi.fn().mockResolvedValue(undefined),
  setSlackDryRun: vi.fn(),
  getUserInfo: vi.fn(),
  isExternalUser: vi.fn((u: { teamId?: string }) => u?.teamId === 'T_OTHER'),
  isChannelShared: vi.fn().mockResolvedValue(false),
  postEphemeral: vi.fn().mockResolvedValue(undefined),
  getSlackClient: vi.fn(),
  cleanSlackText: vi.fn((s: string) => s),
}));

vi.mock('../channel-canvas.js', () => ({ ensureChannelCanvas: vi.fn() }));
vi.mock('../channel-pins.js', () => ({ ensureChannelPins: vi.fn() }));
vi.mock('../title.js', () => ({ setAssistantThreadTitle: vi.fn() }));
vi.mock('../../../tasks/title-generator.js', () => ({
  generateTaskTitle: vi.fn().mockResolvedValue(null),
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

vi.mock('../../../tasks/home.js', () => ({
  isHomeEnabled: () => homeEnabled.value,
  withHome: withHomeMock,
}));

vi.mock('../../../tasks/relay.js', () => ({
  takeAlongWorkReports: takeAlongMock,
  settleWorkReports: settleMock,
}));

vi.mock('../../../tasks/task.js', () => ({
  Task: { get: vi.fn(), create: vi.fn() },
  activeTasks: new Map(),
}));

vi.mock('../../../tasks/persistence.js', () => ({
  findTaskByThread: vi.fn(),
  readKnowledgeLog: vi.fn(),
  loadMetadata: vi.fn(),
  appendCliMessage: vi.fn(),
  readEvents: vi.fn(),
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

import { handleSlackEvent } from '../events.js';
import { Task } from '../../../tasks/task.js';
import {
  addReaction,
  fetchSlackThread,
  getUserInfo,
  isChannelShared,
  postEphemeral,
} from '../client.js';
import { findTaskByThread } from '../../../tasks/persistence.js';
import type { HomeState, SlackThread, TaskMetadata } from '../../../types/task.js';

const DM = 'D0HOME001';
const CHANNEL = 'C0HOME002';
const TS = '1700000000.000100';
const ROOT_TS = '1699999999.000100';

const AUTHOR = {
  id: 'U_INTERNAL',
  username: 'dev',
  realName: 'A Dev',
  isRestricted: false,
  isUltraRestricted: false,
  isBot: false,
  isAppUser: false,
  teamId: 'T_HOME',
};

function threadOf(channel: string, threadId: string, currentTs: string): SlackThread {
  return {
    threadId,
    channel: { id: channel, name: 'somewhere' },
    shared: false,
    currentMessageTs: currentTs,
    rootAuthorWasBot: false,
    messages: [{ user: AUTHOR, ownText: 'When is the deploy?', ts: currentTs }],
  };
}

/** The routing-facing surface of a home, and what was done to it. */
function fakeHome(entries: string[] = ['<line for the message>']) {
  const state: HomeState = { seen_ts: [] };
  return {
    taskId: 'task-20261203-1200-home',
    metadata: { home: state } as unknown as TaskMetadata,
    appendStreamMessage: vi.fn<Task['appendStreamMessage']>().mockResolvedValue(entries),
    ackStreamMessage: vi.fn<Task['ackStreamMessage']>(),
    sendMessage: vi.fn<Task['sendMessage']>().mockResolvedValue(undefined),
    debouncedSave: vi.fn<Task['debouncedSave']>(),
  };
}

/** The routing-facing surface of an ordinary task. */
function fakeTask() {
  return {
    taskId: 'task-20261203-1200-work',
    metadata: {
      task_id: 'task-20261203-1200-work',
      title: 'Existing task',
      channels: {},
      default_channel: null,
    } as unknown as TaskMetadata,
    append: vi.fn<Task['append']>().mockResolvedValue({ linkedNewThread: false, entries: ['x'] }),
    ackMessage: vi.fn<Task['ackMessage']>(),
    sendMessage: vi.fn<Task['sendMessage']>().mockResolvedValue(undefined),
    debouncedSave: vi.fn<Task['debouncedSave']>(),
  };
}

type FakeHome = ReturnType<typeof fakeHome>;

/** Stand the home lookup in: every `withHome` call hands over `home`. */
function homeIs(home: FakeHome): void {
  withHomeMock.mockImplementation(
    async (_channel: unknown, handOver: (home: FakeHome) => Promise<unknown>) => handOver(home),
  );
}

function event(over: { type: string; channel: string; ts?: string; thread_ts?: string }) {
  const ts = over.ts ?? TS;
  return {
    type: over.type,
    channel: over.channel,
    user: AUTHOR.id,
    ts,
    ...(over.thread_ts ? { thread_ts: over.thread_ts } : {}),
    raw: { type: over.type, channel: over.channel, user: AUTHOR.id, text: 'hi', ts },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  homeEnabled.value = true;
  vi.mocked(getUserInfo).mockResolvedValue(AUTHOR as never);
  vi.mocked(isChannelShared).mockResolvedValue(false);
  vi.mocked(findTaskByThread).mockResolvedValue(null);
  takeAlongMock.mockResolvedValue([]);
  settleMock.mockResolvedValue(undefined);
});

describe('a stream request, with homes enabled', () => {
  it.each([
    { label: 'a top-level DM message', type: 'message', channel: DM },
    { label: 'a top-level @mention in a channel', type: 'app_mention', channel: CHANNEL },
  ])('$label goes to the conversation’s home and creates no task', async ({ type, channel }) => {
    const home = fakeHome();
    homeIs(home);
    const thread = threadOf(channel, TS, TS);
    vi.mocked(fetchSlackThread).mockResolvedValue(thread);

    await handleSlackEvent(event({ type, channel }));

    expect(withHomeMock).toHaveBeenCalledTimes(1);
    expect(withHomeMock.mock.calls[0]?.[0]).toEqual(thread.channel);
    expect(home.appendStreamMessage).toHaveBeenCalledWith(thread);
    expect(home.ackStreamMessage).toHaveBeenCalledWith(TS);
    expect(home.sendMessage).toHaveBeenCalledTimes(1);
    // Naming the message is what lets the home start work for it.
    expect(home.sendMessage).toHaveBeenCalledWith(
      expect.stringContaining('<line for the message>'),
      TS,
    );
    expect(Task.create).not.toHaveBeenCalled();
    // The 👀 is the same instant acknowledgment every addressed message gets.
    expect(addReaction).toHaveBeenCalledExactlyOnceWith(channel, TS, 'eyes');
  });

  // The home is woken inside the handover, so the conversation's lock is still held: the next message finds the live instance instead of rebuilding a second copy from disk.
  it('wakes the home before the handover returns', async () => {
    const home = fakeHome();
    let wokenInsideHandover = false;
    withHomeMock.mockImplementation(
      async (_channel: unknown, handOver: (home: FakeHome) => Promise<unknown>) => {
        await handOver(home);
        wokenInsideHandover = home.sendMessage.mock.calls.length === 1;
      },
    );
    vi.mocked(fetchSlackThread).mockResolvedValue(threadOf(DM, TS, TS));

    await handleSlackEvent(event({ type: 'message', channel: DM }));

    expect(wokenInsideHandover).toBe(true);
  });

  it('is not answered twice when Slack delivers it again', async () => {
    const home = fakeHome([]);
    homeIs(home);
    vi.mocked(fetchSlackThread).mockResolvedValue(threadOf(DM, TS, TS));

    await handleSlackEvent(event({ type: 'message', channel: DM }));

    expect(home.appendStreamMessage).toHaveBeenCalledTimes(1);
    expect(home.ackStreamMessage).not.toHaveBeenCalled();
    expect(home.sendMessage).not.toHaveBeenCalled();
    expect(Task.create).not.toHaveBeenCalled();
    // A redelivered event is not a person writing again: it takes no reports and does not restart the quiet count.
    expect(takeAlongMock).not.toHaveBeenCalled();
  });

  // One wake and one answer: a separate wake for the reports would have the home speak twice in a row.
  it('takes waiting work reports along in the same wake, and clears them once the home has them', async () => {
    const home = fakeHome();
    homeIs(home);
    const report = {
      taskId: 'task-20261203-1000-ci',
      at: '2026-12-03T10:05:00.000Z',
      state: 'done',
      summary: 'Fixed in PR 12.',
    };
    takeAlongMock.mockResolvedValue([report]);
    settleMock.mockImplementation(async () => {
      expect(home.sendMessage).toHaveBeenCalledTimes(1);
    });
    vi.mocked(fetchSlackThread).mockResolvedValue(threadOf(DM, TS, TS));

    await handleSlackEvent(event({ type: 'message', channel: DM }));

    expect(takeAlongMock).toHaveBeenCalledExactlyOnceWith(DM);
    const [wake, requestTs] = home.sendMessage.mock.calls[0] ?? [];
    expect(wake).toContain('<line for the message>');
    expect(wake).toContain('<work_reports');
    expect(wake).toContain('Fixed in PR 12.');
    // The person's message is still what the home may start work for.
    expect(requestTs).toBe(TS);
    expect(settleMock).toHaveBeenCalledExactlyOnceWith(DM, [report]);
  });

  it('wakes nothing when the message carries no content', async () => {
    homeIs(fakeHome());
    vi.mocked(fetchSlackThread).mockResolvedValue({ ...threadOf(DM, TS, TS), messages: [] });

    await handleSlackEvent(event({ type: 'message', channel: DM }));

    expect(withHomeMock).not.toHaveBeenCalled();
    expect(Task.create).not.toHaveBeenCalled();
  });

  it('warns a person once about a shared channel, in the stream and not in a thread', async () => {
    const home = fakeHome();
    homeIs(home);
    vi.mocked(isChannelShared).mockResolvedValue(true);
    vi.mocked(fetchSlackThread).mockResolvedValue(threadOf(CHANNEL, TS, TS));

    await handleSlackEvent(event({ type: 'app_mention', channel: CHANNEL }));
    await handleSlackEvent(event({ type: 'app_mention', channel: CHANNEL }));

    expect(postEphemeral).toHaveBeenCalledTimes(1);
    const [channel, user, , threadTs] = vi.mocked(postEphemeral).mock.calls[0] ?? [];
    expect(channel).toBe(CHANNEL);
    expect(user).toBe(AUTHOR.id);
    expect(threadTs).toBeUndefined();
    // Kept on the home's own state, since it has no thread entry to keep it on.
    expect(home.metadata.home).toMatchObject({ isShared: true, warnedUsers: [AUTHOR.id] });
  });
});

describe('what a home does not take', () => {
  it.each([
    { label: 'a DM reply inside a thread', type: 'message', channel: DM },
    { label: 'an @mention inside a channel thread', type: 'app_mention', channel: CHANNEL },
  ])('$label starts an ordinary task in that thread', async ({ type, channel }) => {
    homeIs(fakeHome());
    const task = fakeTask();
    vi.mocked(Task.create, { partial: true }).mockResolvedValue(task);
    const thread = threadOf(channel, ROOT_TS, TS);
    vi.mocked(fetchSlackThread).mockResolvedValue(thread);

    await handleSlackEvent(event({ type, channel, thread_ts: ROOT_TS }));

    expect(withHomeMock).not.toHaveBeenCalled();
    expect(Task.create).toHaveBeenCalledTimes(1);
    expect(task.append).toHaveBeenCalledWith(thread);
    expect(task.sendMessage).toHaveBeenCalledTimes(1);
  });

  // A top-level message can already be a task's thread root: Archie's own post that a trigger-fired task adopted, or a message handled before homes were turned on. Its task keeps it.
  it('a message whose thread already belongs to a task stays with that task', async () => {
    homeIs(fakeHome());
    const task = fakeTask();
    vi.mocked(findTaskByThread).mockResolvedValue(task.taskId);
    vi.mocked(Task.get, { partial: true }).mockResolvedValue(task);
    const thread = threadOf(DM, TS, TS);
    vi.mocked(fetchSlackThread).mockResolvedValue(thread);

    await handleSlackEvent(event({ type: 'message', channel: DM }));

    expect(withHomeMock).not.toHaveBeenCalled();
    expect(Task.create).not.toHaveBeenCalled();
    expect(task.append).toHaveBeenCalledWith(thread);
  });

  // "Also send to channel" puts a copy in the stream, but the reply belongs to the thread it was written in.
  it('a person’s broadcast reply in a work thread goes to that work task', async () => {
    homeIs(fakeHome());
    const task = fakeTask();
    vi.mocked(findTaskByThread).mockResolvedValue(task.taskId);
    vi.mocked(Task.get, { partial: true }).mockResolvedValue(task);
    const thread = threadOf(DM, ROOT_TS, TS);
    vi.mocked(fetchSlackThread).mockResolvedValue(thread);
    const reply = event({ type: 'message', channel: DM, thread_ts: ROOT_TS });

    await handleSlackEvent({
      ...reply,
      raw: { ...reply.raw, subtype: 'thread_broadcast', thread_ts: ROOT_TS },
    });

    expect(findTaskByThread).toHaveBeenCalledWith(ROOT_TS);
    expect(withHomeMock).not.toHaveBeenCalled();
    expect(Task.create).not.toHaveBeenCalled();
    expect(task.append).toHaveBeenCalledWith(thread);
    expect(task.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('a top-level channel message that does not address Archie reaches neither a home nor a task', async () => {
    homeIs(fakeHome());
    vi.mocked(fetchSlackThread).mockResolvedValue(threadOf(CHANNEL, TS, TS));

    await handleSlackEvent(event({ type: 'message', channel: CHANNEL }));

    expect(withHomeMock).not.toHaveBeenCalled();
    expect(Task.create).not.toHaveBeenCalled();
    expect(addReaction).not.toHaveBeenCalled();
  });

  it('a message from an external author is dropped before the home is looked up', async () => {
    homeIs(fakeHome());
    vi.mocked(getUserInfo).mockResolvedValue({ ...AUTHOR, teamId: 'T_OTHER' } as never);

    await handleSlackEvent(event({ type: 'message', channel: DM }));

    expect(fetchSlackThread).not.toHaveBeenCalled();
    expect(withHomeMock).not.toHaveBeenCalled();
  });
});

describe('with homes disabled', () => {
  it.each([
    { label: 'a top-level DM message', type: 'message', channel: DM },
    { label: 'a top-level @mention in a channel', type: 'app_mention', channel: CHANNEL },
  ])('$label starts a task, as before', async ({ type, channel }) => {
    homeEnabled.value = false;
    homeIs(fakeHome());
    const task = fakeTask();
    vi.mocked(Task.create, { partial: true }).mockResolvedValue(task);
    const thread = threadOf(channel, TS, TS);
    vi.mocked(fetchSlackThread).mockResolvedValue(thread);

    await handleSlackEvent(event({ type, channel }));

    expect(withHomeMock).not.toHaveBeenCalled();
    expect(Task.create).toHaveBeenCalledTimes(1);
    expect(task.append).toHaveBeenCalledWith(thread);
    expect(task.ackMessage).toHaveBeenCalledWith(`slack:${channel}:${TS}`, TS);
  });
});
