// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Work handoff: what a home may start, for which message, and what the task it starts looks like.
 *
 * Runs against a real temporary workdir with the real `Task`, because the rules are about state that outlives a call: which requests are open on the home, which task owns a thread, and what a restart finds on disk. Slack and the agent process are the only stand-ins.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { mkdir, readFile, rm } from 'node:fs/promises';

const fixture = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'archie-start-work-'));
  return { root, sessions: join(root, 'sessions') };
});

vi.mock('../../system/workdir.js', async (original) => ({
  ...(await original<typeof import('../../system/workdir.js')>()),
  WORKDIR: fixture.root,
  SESSIONS_DIR: fixture.sessions,
}));
vi.mock('../../system/logger.js', () => ({
  logger: {
    warn: vi.fn(),
    system: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    agent: vi.fn(),
    slack: vi.fn(),
    agentToSlack: vi.fn(),
  },
}));
vi.mock('../../system/plugin-sync.js', () => ({ syncPlugins: vi.fn(async () => {}) }));
vi.mock('../../agents/registry.js', () => ({
  scanPmDef: () => ({
    id: 'pm-agent',
    key: 'pm',
    role: 'PM',
    expertise: '',
    pluginName: 'core',
    visibility: 'global',
    isPm: true,
  }),
}));

// The agent process: spawning hands the agent a live handle and nothing else, so a wake is "delivered" when it reaches the agent's queue.
vi.mock('../../agents/spawn.js', () => ({
  spawnAgent: vi.fn(async (agent: { handle?: unknown }) => {
    agent.handle = { isRunning: true, running: new Promise<void>(() => {}), abort: vi.fn() };
  }),
}));

const slack = vi.hoisted(() => ({
  fetchSlackThread: vi.fn<typeof import('../../connectors/slack/client.js').fetchSlackThread>(),
  addReaction: vi.fn<typeof import('../../connectors/slack/client.js').addReaction>(),
  removeReaction: vi.fn<typeof import('../../connectors/slack/client.js').removeReaction>(),
  postSlackMessage: vi.fn<typeof import('../../connectors/slack/client.js').postSlackMessage>(),
}));
vi.mock('../../connectors/slack/client.js', async (original) => ({
  ...(await original<typeof import('../../connectors/slack/client.js')>()),
  ...slack,
  // The real predicate needs the bot's own team from a live Slack client.
  isExternalUser: (user: { teamId?: string }) => user.teamId === 'T_EXTERNAL',
}));
const status = vi.hoisted(() => ({
  setSlackThreadStatus:
    vi.fn<typeof import('../../connectors/slack/status.js').setSlackThreadStatus>(),
}));
vi.mock('../../connectors/slack/status.js', () => status);

import { MessageQueue } from '../../agents/message-queue.js';
import { AGENT_PROMPTS } from '../../agents/prompts.js';
import { expectDefined } from '../../test-support/assertions.js';
import type { SlackAuthor, SlackChannel, SlackThread } from '../../types/task.js';
import { withHome } from '../home.js';
import {
  findTaskByThread,
  findTaskIdsByStatus,
  getKnowledgeLogPath,
  loadMetadata,
} from '../persistence.js';
import { startWork } from '../start-work.js';
import { Task, activeTasks } from '../task.js';
import { loadWorkRows } from '../work-index.js';

const DM = { id: 'D0HOME001', name: 'DM with Igor' };
const CHANNEL = { id: 'C0HOME002', name: 'ops' };
const REQUEST = '1764763200.000100';
const LATER = '1764763260.000200';
const BRIEF =
  'Igor wants the two billing vendors compared on price and on EU invoicing. He ruled out Vendor C yesterday.';
const REPLY = 'On it: comparing the two vendors now.';

const IGOR: SlackAuthor = {
  id: 'U07IGOR001',
  username: 'igor',
  realName: 'Igor S',
  teamId: 'T_HOME',
  isBot: false,
  isAppUser: false,
};

/** The thread Slack returns for a top-level message: the message is its own root. */
function requestThread(
  ts: string,
  over: { author?: SlackAuthor; channel?: typeof DM; shared?: boolean; text?: string } = {},
): SlackThread {
  return {
    threadId: ts,
    channel: over.channel ?? DM,
    shared: over.shared ?? false,
    currentMessageTs: ts,
    rootAuthorWasBot: false,
    messages: [{ user: over.author ?? IGOR, ownText: over.text ?? 'Compare the two vendors', ts }],
  };
}

/** Hand the stream message `ts` to the conversation's home the way the Slack handler does, and return the live home. */
async function homeWokenBy(ts: string, channel = DM): Promise<Task> {
  return withHome(channel, async (home) => {
    const entries = await home.appendStreamMessage(requestThread(ts, { channel }));
    home.ackStreamMessage(ts);
    await home.sendMessage(AGENT_PROMPTS.streamRequest(entries), ts);
    return expectDefined(activeTasks.get(home.taskId));
  });
}

/** The tasks on disk that a home started. */
async function startedTaskIds(): Promise<string[]> {
  const ids: string[] = [];
  for (const taskId of await findTaskIdsByStatus('in_progress')) {
    if ((await loadMetadata(taskId))?.started_by) ids.push(taskId);
  }
  return ids;
}

let delivered: MockInstance<MessageQueue['addMessage']>;

beforeEach(async () => {
  // Only timers are faked: a task's debounced saves and its time-limit interval must not fire into a workdir the next case has replaced.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  await rm(fixture.root, { recursive: true, force: true });
  await mkdir(fixture.sessions, { recursive: true });
  activeTasks.clear();
  slack.fetchSlackThread.mockReset();
  slack.fetchSlackThread.mockImplementation(async (_channel, threadTs) => requestThread(threadTs));
  slack.addReaction.mockReset();
  slack.addReaction.mockResolvedValue(undefined);
  slack.removeReaction.mockReset();
  slack.removeReaction.mockResolvedValue(undefined);
  slack.postSlackMessage.mockReset();
  slack.postSlackMessage.mockResolvedValue('1764763201.000900');
  status.setSlackThreadStatus.mockReset();
  status.setSlackThreadStatus.mockResolvedValue(false);
  delivered = vi.spyOn(MessageQueue.prototype, 'addMessage');
});

afterEach(async () => {
  activeTasks.clear();
  delivered.mockRestore();
  vi.clearAllTimers();
  vi.useRealTimers();
  await rm(fixture.root, { recursive: true, force: true });
});

describe('starting work for a request', () => {
  it('creates an ordinary task in the thread under the request', async () => {
    const home = await homeWokenBy(REQUEST);

    const result = await startWork(home, {
      reply: REPLY,
      request: `msg:${REQUEST}`,
      brief: BRIEF,
      title: 'Compare billing vendors',
    });

    expect(result.outcome).toBe('started');
    const taskId = (result as { taskId: string }).taskId;
    const work = expectDefined(activeTasks.get(taskId));
    const key = `slack:${DM.id}:${REQUEST}`;
    expect(work.metadata.home).toBeUndefined();
    expect(work.metadata.default_channel).toBe(key);
    expect(Object.keys(work.metadata.channels)).toEqual([key]);
    expect(work.metadata.memory_destination).toEqual({ channel_id: DM.id });
    expect(work.metadata.requested_by).toEqual({ id: IGOR.id, name: IGOR.realName });
    expect(work.metadata.title).toBe('Compare billing vendors');
    expect(work.metadata.started_by).toEqual({
      home: home.taskId,
      request_ts: REQUEST,
      requester: IGOR.id,
      brief: BRIEF,
    });
    // Replies in that thread now route to the work task, as they do for any task.
    expect(await findTaskByThread(REQUEST)).toBe(taskId);
    // The home is still a task without a thread.
    expect(home.metadata.channels).toEqual({});
  });

  it('wakes the work task with the request as it was written and the brief', async () => {
    const home = await homeWokenBy(REQUEST);

    const result = await startWork(home, { reply: REPLY, request: REQUEST, brief: BRIEF });

    const wake = expectDefined(delivered.mock.calls.at(-1))[0];
    expect(wake).toContain('Compare the two vendors');
    expect(wake).toContain(`msg:${REQUEST}`);
    expect(wake).toContain(`<work_brief>\n${BRIEF}\n</work_brief>`);
    // The request is in the task's own log too, which is where `msg:<ts>` ids and the record of the conversation come from.
    const taskId = (result as { taskId: string }).taskId;
    expect(await readFile(getKnowledgeLogPath(taskId), 'utf-8')).toContain(
      'Compare the two vendors',
    );
  });

  it('lists the work in the conversation’s record', async () => {
    const home = await homeWokenBy(REQUEST);

    const result = await startWork(home, {
      reply: REPLY,
      request: REQUEST,
      brief: BRIEF,
      title: 'Compare billing vendors',
    });

    expect(await loadWorkRows(DM.id)).toEqual([
      expect.objectContaining({
        taskId: (result as { taskId: string }).taskId,
        threadTs: REQUEST,
        title: 'Compare billing vendors',
        state: 'working',
        requestedBy: IGOR.realName,
      }),
    ]);
  });

  it('gives the title the form Slack accepts, and names the DM thread with it', async () => {
    const home = await homeWokenBy(REQUEST);

    const result = await startWork(home, {
      reply: REPLY,
      request: REQUEST,
      brief: BRIEF,
      title: '  Fix: the export/button!  ',
    });

    const work = expectDefined(activeTasks.get((result as { taskId: string }).taskId));
    expect(work.metadata.title).toBe('Fix the export button');
    expect(work.metadata.slack_title_pending).toBe(`slack:${DM.id}:${REQUEST}`);
  });

  it('starts in a channel the same way', async () => {
    slack.fetchSlackThread.mockImplementation(async (_channel, threadTs) =>
      requestThread(threadTs, { channel: CHANNEL }),
    );
    const home = await homeWokenBy(REQUEST, CHANNEL);

    const result = await startWork(home, {
      reply: REPLY,
      request: REQUEST,
      brief: BRIEF,
      title: 'Vendors',
    });

    const work = expectDefined(activeTasks.get((result as { taskId: string }).taskId));
    expect(work.metadata.default_channel).toBe(`slack:${CHANNEL.id}:${REQUEST}`);
    expect(work.metadata.memory_destination).toEqual({ channel_id: CHANNEL.id });
    // A session name is a DM surface feature.
    expect(work.metadata.slack_title_pending).toBeUndefined();
  });

  // The person was warned once in this conversation, by the home. The thread under their own message is the same conversation.
  it('carries the shared-channel state over, so nobody is warned twice', async () => {
    slack.fetchSlackThread.mockImplementation(async (_channel, threadTs) =>
      requestThread(threadTs, { channel: CHANNEL, shared: true }),
    );
    const home = await homeWokenBy(REQUEST, CHANNEL);
    Object.assign(expectDefined(home.metadata.home), { isShared: true, warnedUsers: [IGOR.id] });

    const result = await startWork(home, { reply: REPLY, request: REQUEST, brief: BRIEF });

    const work = expectDefined(activeTasks.get((result as { taskId: string }).taskId));
    const thread = work.metadata.channels[`slack:${CHANNEL.id}:${REQUEST}`] as SlackChannel;
    expect(thread.isShared).toBe(true);
    expect(thread.warnedUsers).toEqual([IGOR.id]);
  });

  // The home parks moments after it hands over. If it still held the 👀, parking would take it off a request that is being worked on.
  it('passes the acknowledgment to the work task', async () => {
    const home = await homeWokenBy(REQUEST);

    const result = await startWork(home, { reply: REPLY, request: REQUEST, brief: BRIEF });
    const work = expectDefined(activeTasks.get((result as { taskId: string }).taskId));

    expect(home.metadata.home?.ack_ts).toBeUndefined();
    expect((work.metadata.channels[`slack:${DM.id}:${REQUEST}`] as SlackChannel).ack_ts).toBe(
      REQUEST,
    );
    await home.complete();
    expect(slack.removeReaction).not.toHaveBeenCalled();

    await work.complete();
    expect(slack.removeReaction).toHaveBeenCalledExactlyOnceWith(DM.id, REQUEST, 'eyes');
  });

  it('still starts the work when the thread could not be taken in', async () => {
    const home = await homeWokenBy(REQUEST);
    const append = vi.spyOn(Task.prototype, 'append').mockRejectedValueOnce(new Error('disk'));

    const result = await startWork(home, { reply: REPLY, request: REQUEST, brief: BRIEF });
    append.mockRestore();

    expect(result.outcome).toBe('started');
    const wake = expectDefined(delivered.mock.calls.at(-1))[0];
    expect(wake).toContain('Read the thread with read_thread');
    expect(wake).toContain(BRIEF);
  });
});

describe('the first reply', () => {
  // In a DM, a status set on the request while its thread has no reply pulls the person's view into that thread.
  it('is in the thread before the task wakes and before any status goes out', async () => {
    const home = await homeWokenBy(REQUEST);
    const wakesBefore = delivered.mock.calls.length;

    await startWork(home, { reply: REPLY, request: REQUEST, brief: BRIEF });
    await vi.advanceTimersByTimeAsync(1_000);

    expect(slack.postSlackMessage).toHaveBeenCalledOnce();
    const [sent] = expectDefined(slack.postSlackMessage.mock.calls[0]);
    expect(sent).toMatchObject({ channel: DM.id, threadTs: REQUEST, text: REPLY });
    expect(sent.replyBroadcast).toBeUndefined();
    const posted = expectDefined(slack.postSlackMessage.mock.invocationCallOrder[0]);
    const woken = expectDefined(delivered.mock.invocationCallOrder[wakesBefore]);
    expect(posted).toBeLessThan(woken);
    // The wake sets the thread's status; it must find the reply already there.
    expect(status.setSlackThreadStatus).toHaveBeenCalledWith(DM.id, REQUEST, expect.any(String));
    for (const order of status.setSlackThreadStatus.mock.invocationCallOrder) {
      expect(posted).toBeLessThan(order);
    }
    const wake = expectDefined(delivered.mock.calls.at(-1))[0];
    expect(wake).toContain(`"${REPLY}"`);
    expect(wake).toContain('Do not acknowledge the request again');
  });

  it('does not stop the work when it cannot be posted', async () => {
    const home = await homeWokenBy(REQUEST);
    slack.postSlackMessage.mockRejectedValueOnce(new Error('channel_not_found'));

    const result = await startWork(home, { reply: REPLY, request: REQUEST, brief: BRIEF });

    expect(result.outcome).toBe('started');
    const wake = expectDefined(delivered.mock.calls.at(-1))[0];
    expect(wake).toContain(BRIEF);
    // The task is not told of a reply the thread does not have.
    expect(wake).not.toContain(REPLY);
  });
});

describe('one task per request', () => {
  it('starts nothing new when asked again for the same message', async () => {
    const home = await homeWokenBy(REQUEST);

    const first = await startWork(home, { reply: REPLY, request: REQUEST, brief: BRIEF });
    const second = await startWork(home, {
      reply: REPLY,
      request: REQUEST,
      brief: 'A different brief',
    });

    expect(first.outcome).toBe('started');
    expect(second).toEqual({
      outcome: 'already_started',
      taskId: (first as { taskId: string }).taskId,
    });
    expect(await startedTaskIds()).toHaveLength(1);
  });

  // Tool calls of one turn can run together. Without the lock both would find no task for the thread and each would create one.
  it('starts one task when two calls for the same message run together', async () => {
    const home = await homeWokenBy(REQUEST);

    const results = await Promise.all([
      startWork(home, { reply: REPLY, request: REQUEST, brief: BRIEF }),
      startWork(home, { reply: REPLY, request: REQUEST, brief: BRIEF }),
    ]);

    expect(results.map((result) => result.outcome).sort()).toEqual(['already_started', 'started']);
    expect(await startedTaskIds()).toHaveLength(1);
  });

  it('starts a task per message when two requests are open', async () => {
    const home = await homeWokenBy(REQUEST);
    await homeWokenBy(LATER);

    const results = await Promise.all([
      startWork(home, { reply: REPLY, request: REQUEST, brief: BRIEF }),
      startWork(home, { reply: REPLY, request: LATER, brief: BRIEF }),
    ]);

    expect(results.map((result) => result.outcome)).toEqual(['started', 'started']);
    expect(await findTaskByThread(REQUEST)).not.toBe(await findTaskByThread(LATER));
  });

  // Someone replied in the thread under the request before the home got to it: that reply started an ordinary task there, which has the request.
  it('leaves a thread that another task already owns to that task', async () => {
    const home = await homeWokenBy(REQUEST);
    const owner = await Task.create();
    await owner.append(requestThread(REQUEST));
    await owner.save(true);

    const result = await startWork(home, { reply: REPLY, request: REQUEST, brief: BRIEF });

    expect(result).toEqual({ outcome: 'thread_taken', taskId: owner.taskId });
    expect(await startedTaskIds()).toEqual([]);
  });
});

describe('what work can be started for', () => {
  it('refuses a caller that is not a home', async () => {
    const ordinary = await Task.create();

    expect(await startWork(ordinary, { reply: REPLY, request: REQUEST, brief: BRIEF })).toEqual({
      outcome: 'refused',
      reason: 'not_a_home',
    });
    expect(slack.fetchSlackThread).not.toHaveBeenCalled();
  });

  // No chains: the task a home starts is an ordinary one.
  it('refuses a task that a home started', async () => {
    const home = await homeWokenBy(REQUEST);
    const started = await startWork(home, { reply: REPLY, request: REQUEST, brief: BRIEF });
    const work = expectDefined(activeTasks.get((started as { taskId: string }).taskId));

    expect(await startWork(work, { reply: REPLY, request: REQUEST, brief: BRIEF })).toEqual({
      outcome: 'refused',
      reason: 'not_a_home',
    });
  });

  it('refuses a message the home was never handed', async () => {
    const home = await homeWokenBy(REQUEST);

    expect(await startWork(home, { reply: REPLY, request: LATER, brief: BRIEF })).toEqual({
      outcome: 'refused',
      reason: 'unknown_request',
    });
    expect(await startedTaskIds()).toEqual([]);
  });

  // The rule that keeps Archie from starting work on its own: a turn that no person's message caused has no request to start work for, even though the home remembers older ones.
  it('refuses a message from before the home last parked', async () => {
    const home = await homeWokenBy(REQUEST);
    await home.complete();
    const reopened = await Task.get(home.taskId);
    await reopened.sendMessage(AGENT_PROMPTS.recovery);

    expect(reopened.metadata.home?.seen_ts).toContain(REQUEST);
    expect(await startWork(reopened, { reply: REPLY, request: REQUEST, brief: BRIEF })).toEqual({
      outcome: 'refused',
      reason: 'request_closed',
    });
    expect(await startedTaskIds()).toEqual([]);
  });

  it.each([
    ['a bot', { ...IGOR, id: 'B0BOT00001', isBot: true }],
    ['an app user', { ...IGOR, id: 'U0APP00001', isAppUser: true }],
    ['someone from another workspace', { ...IGOR, id: 'U0EXT00001', teamId: 'T_EXTERNAL' }],
  ])('refuses a request written by %s', async (_label, author) => {
    const home = await homeWokenBy(REQUEST);
    slack.fetchSlackThread.mockResolvedValue(requestThread(REQUEST, { author }));

    expect(await startWork(home, { reply: REPLY, request: REQUEST, brief: BRIEF })).toEqual({
      outcome: 'refused',
      reason: 'not_a_person',
    });
    expect(await startedTaskIds()).toEqual([]);
  });

  it('refuses a request Slack no longer returns', async () => {
    const home = await homeWokenBy(REQUEST);
    slack.fetchSlackThread.mockResolvedValue({ ...requestThread(REQUEST), messages: [] });

    expect(await startWork(home, { reply: REPLY, request: REQUEST, brief: BRIEF })).toEqual({
      outcome: 'refused',
      reason: 'request_unreadable',
    });
    expect(await startedTaskIds()).toEqual([]);
  });
});

describe('which requests are open on a home', () => {
  it('opens the message a stream request names', async () => {
    const home = await homeWokenBy(REQUEST);
    await homeWokenBy(LATER);

    expect(home.metadata.home?.open_ts).toEqual([REQUEST, LATER]);
    // On disk at once, not in a debounce window: a restart must find it.
    expect((await loadMetadata(home.taskId))?.home?.open_ts).toEqual([REQUEST, LATER]);
  });

  it('opens nothing for a wake that names no message', async () => {
    const home = await withHome(DM, async (parked) => {
      await parked.sendMessage(AGENT_PROMPTS.recovery);
      return expectDefined(activeTasks.get(parked.taskId));
    });

    expect(home.metadata.home?.open_ts ?? []).toEqual([]);
  });

  it.each(['complete', 'stop'] as const)('closes every request on %s', async (park) => {
    const home = await homeWokenBy(REQUEST);

    await home[park]();

    expect(home.metadata.home?.open_ts).toEqual([]);
    expect((await loadMetadata(home.taskId))?.home?.open_ts).toEqual([]);
  });

  it('ignores a named message on a task that is not a home', async () => {
    const ordinary = await Task.create();

    await ordinary.sendMessage('hello', REQUEST);

    expect(ordinary.metadata.home).toBeUndefined();
  });
});

describe('across a restart', () => {
  // A deploy in the middle of the home's turn: the home was not parked, so it is recovered, and the request it was handling is still one it may start work for.
  it('keeps a request open for the recovered home', async () => {
    const before = await homeWokenBy(REQUEST);
    activeTasks.clear();

    const recovered = await Task.get(before.taskId);
    await recovered.sendMessage(AGENT_PROMPTS.recovery);

    expect(recovered).not.toBe(before);
    expect(
      (await startWork(recovered, { reply: REPLY, request: REQUEST, brief: BRIEF })).outcome,
    ).toBe('started');
  });

  // A crash after the task was written and before it was woken. Startup recovery wakes every task that is `in_progress`, and the spawn carries the brief from `started_by`.
  it('leaves a created task where startup recovery finds it, with its thread and brief', async () => {
    const created = await Task.createStartedWork({
      home: 'task-20261203-1200-home',
      conversation: DM,
      requestTs: REQUEST,
      requester: { id: IGOR.id, name: IGOR.realName },
      brief: BRIEF,
    });

    expect(await findTaskIdsByStatus('in_progress')).toContain(created.taskId);
    const onDisk = expectDefined(await loadMetadata(created.taskId));
    expect(onDisk.started_by?.brief).toBe(BRIEF);
    expect(onDisk.default_channel).toBe(`slack:${DM.id}:${REQUEST}`);
    expect(await findTaskByThread(REQUEST)).toBe(created.taskId);
  });

  // The request itself was never taken in. The first reply to arrive takes in the whole thread, the request included.
  it('takes the request in with the first reply when the start never got that far', async () => {
    const created = await Task.createStartedWork({
      home: 'task-20261203-1200-home',
      conversation: DM,
      requestTs: REQUEST,
      requester: { id: IGOR.id, name: IGOR.realName },
      brief: BRIEF,
    });
    const thread = requestThread(REQUEST);
    thread.messages.push({ user: IGOR, ownText: 'Any news?', ts: LATER });

    const { entries } = await created.append({ ...thread, currentMessageTs: LATER });

    expect(entries).toHaveLength(2);
    expect(entries[0]).toContain('Compare the two vendors');
    expect(entries[1]).toContain('Any news?');
  });
});
