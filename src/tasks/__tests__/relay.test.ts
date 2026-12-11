// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Relay: how a work task's outcome reaches the home of its conversation, when, and what the home may do with it.
 *
 * Runs against a real temporary workdir with the real `Task`, as the handoff tests do: the rules are about what waits in the conversation's store between two tasks and what a parked home finds when it is woken. Slack and the agent process are the only stand-ins, and the clock is faked so that the batching windows can be crossed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { mkdir, rm } from 'node:fs/promises';

const fixture = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'archie-relay-'));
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
const spawn = vi.hoisted(() => ({
  spawnAgent: vi.fn(async (agent: { handle?: unknown }) => {
    agent.handle = { isRunning: true, running: new Promise<void>(() => {}), abort: () => {} };
  }),
}));
vi.mock('../../agents/spawn.js', () => spawn);

const slack = vi.hoisted(() => ({
  fetchSlackThread: vi.fn<typeof import('../../connectors/slack/client.js').fetchSlackThread>(),
  addReaction: vi.fn<typeof import('../../connectors/slack/client.js').addReaction>(),
  removeReaction: vi.fn<typeof import('../../connectors/slack/client.js').removeReaction>(),
  postSlackMessage: vi.fn<typeof import('../../connectors/slack/client.js').postSlackMessage>(),
  postInteractiveToThread:
    vi.fn<typeof import('../../connectors/slack/client.js').postInteractiveToThread>(),
  findCorrelatedReply:
    vi.fn<typeof import('../../connectors/slack/client.js').findCorrelatedReply>(),
}));
vi.mock('../../connectors/slack/client.js', async (original) => ({
  ...(await original<typeof import('../../connectors/slack/client.js')>()),
  ...slack,
  isExternalUser: (user: { teamId?: string }) => user.teamId === 'T_EXTERNAL',
}));
const status = vi.hoisted(() => ({
  setSlackThreadStatus:
    vi.fn<typeof import('../../connectors/slack/status.js').setSlackThreadStatus>(),
}));
vi.mock('../../connectors/slack/status.js', () => status);

import { MessageQueue } from '../../agents/message-queue.js';
import { AGENT_PROMPTS } from '../../agents/prompts.js';
import { loadChannelStore } from '../../system/channel-store.js';
import { expectDefined } from '../../test-support/assertions.js';
import type { SlackAuthor, SlackChannel, SlackThread } from '../../types/task.js';
import { withHome } from '../home.js';
import { APPROVAL_OUTCOMES, PAUSE_OUTCOMES, WORK_ASK_MAX_CHARS } from '../outcomes.js';
import {
  RELAY_URGENT_WINDOW_MS,
  RELAY_WINDOW_MS,
  clearRelayTimers,
  noteStreamPost,
  relaysSettled,
  resumeRelays,
  settleWorkReports,
  takeAlongWorkReports,
} from '../relay.js';
import { startWork } from '../start-work.js';
import { Task, activeTasks } from '../task.js';
import { loadWorkRows } from '../work-index.js';

const DM = { id: 'D0HOME001', name: 'DM with Igor' };
const FIRST = '1764763200.000100';
const SECOND = '1764763260.000200';
const THIRD = '1764763320.000300';

const IGOR: SlackAuthor = {
  id: 'U07IGOR001',
  username: 'igor',
  realName: 'Igor S',
  teamId: 'T_HOME',
  isBot: false,
  isAppUser: false,
};

function requestThread(ts: string): SlackThread {
  return {
    threadId: ts,
    channel: DM,
    shared: false,
    currentMessageTs: ts,
    rootAuthorWasBot: false,
    messages: [{ user: IGOR, ownText: 'Look into it', ts }],
  };
}

/** Hand the stream message `ts` to the home the way the Slack handler does, reports and all, and return the live home. */
async function homeWokenBy(ts: string): Promise<Task> {
  return withHome(DM, async (home) => {
    const entries = await home.appendStreamMessage(requestThread(ts));
    home.ackStreamMessage(ts);
    const reports = await takeAlongWorkReports(DM.id);
    await home.sendMessage(AGENT_PROMPTS.streamRequest(entries, reports), ts);
    await settleWorkReports(DM.id, reports);
    return expectDefined(activeTasks.get(home.taskId));
  });
}

/** A work task started by the home for the stream message `ts`, with the home parked again afterwards, which is where a home is when work reports back. */
async function workStartedFor(ts: string, title: string): Promise<Task> {
  const home = await homeWokenBy(ts);
  const result = await startWork(home, {
    reply: 'On it.',
    request: ts,
    brief: 'Find out why.',
    title,
  });
  if (result.outcome !== 'started') throw new Error(`work was not started: ${result.outcome}`);
  await home.complete();
  return expectDefined(activeTasks.get(result.taskId));
}

let delivered: MockInstance<MessageQueue['addMessage']>;

/** Let `ms` pass and wait for any delivery it set off. The clock is faked and a delivery does real file I/O, so advancing the clock alone returns before the home has been woken. */
async function pass(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await relaysSettled();
}

/** The wakes that carried work reports, oldest first. */
function reportWakes(): string[] {
  return delivered.mock.calls
    .map(([wake]) => wake)
    .filter((wake) => wake.includes('<work_reports'));
}

/** The wakes that carried what work asks of the home, oldest first. */
function askWakes(): string[] {
  return delivered.mock.calls.map(([wake]) => wake).filter((wake) => wake.includes('<work_asks'));
}

async function outbox(): Promise<{ taskId: string; state: string }[]> {
  return ((await loadChannelStore(DM.id))?.homeOutbox ?? []).map(({ taskId, state }) => ({
    taskId,
    state,
  }));
}

beforeEach(async () => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  });
  vi.setSystemTime(new Date('2026-12-03T10:00:00.000Z'));
  vi.stubEnv('ARCHIE_HOME', 'true');
  await rm(fixture.root, { recursive: true, force: true });
  await mkdir(fixture.sessions, { recursive: true });
  activeTasks.clear();
  clearRelayTimers();
  slack.fetchSlackThread.mockReset();
  slack.fetchSlackThread.mockImplementation(async (_channel, threadTs) => requestThread(threadTs));
  slack.addReaction.mockReset();
  slack.addReaction.mockResolvedValue(undefined);
  slack.removeReaction.mockReset();
  slack.removeReaction.mockResolvedValue(undefined);
  slack.postSlackMessage.mockReset();
  slack.postSlackMessage.mockResolvedValue('1764763999.000900');
  slack.postInteractiveToThread.mockReset();
  slack.postInteractiveToThread.mockResolvedValue('1764763999.000901');
  slack.findCorrelatedReply.mockReset();
  slack.findCorrelatedReply.mockResolvedValue(undefined);
  status.setSlackThreadStatus.mockReset();
  status.setSlackThreadStatus.mockResolvedValue(false);
  spawn.spawnAgent.mockClear();
  delivered = vi.spyOn(MessageQueue.prototype, 'addMessage');
});

afterEach(async () => {
  clearRelayTimers();
  await relaysSettled();
  activeTasks.clear();
  delivered.mockRestore();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await rm(fixture.root, { recursive: true, force: true });
});

describe('a work task reporting its outcome', () => {
  it('reaches the home as one wake for two tasks that finish within the window', async () => {
    const first = await workStartedFor(FIRST, 'CI on main');
    const second = await workStartedFor(SECOND, 'Vendor comparison');

    await first.reportOutcome('done', 'A flaky test; fix is in PR 12.');
    await pass(30_000);
    await second.reportOutcome('done', 'Vendor B is cheaper.');
    expect(reportWakes()).toEqual([]);

    await pass(RELAY_WINDOW_MS - 30_000);

    const wakes = reportWakes();
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toContain(`task="${first.taskId}" outcome="done" title="CI on main"`);
    expect(wakes[0]).toContain('A flaky test; fix is in PR 12.');
    expect(wakes[0]).toContain(`task="${second.taskId}" outcome="done" title="Vendor comparison"`);
    expect(wakes[0]).toContain(`requested_by="${IGOR.realName}" requester_id="${IGOR.id}"`);
    // Delivered reports leave the outbox, so nothing is told twice.
    expect(await outbox()).toEqual([]);
    await pass(RELAY_WINDOW_MS);
    expect(reportWakes()).toHaveLength(1);
  });

  it('reaches the home within the short window when the person is needed', async () => {
    const work = await workStartedFor(FIRST, 'CI on main');

    await work.reportOutcome('needs_input', 'Which branch should the fix go to?');
    await pass(RELAY_URGENT_WINDOW_MS - 1);
    expect(reportWakes()).toEqual([]);
    await pass(1);

    expect(reportWakes()).toHaveLength(1);
    expect(reportWakes()[0]).toContain('outcome="needs_input"');
    expect(reportWakes()[0]).toContain('Which branch should the fix go to?');
  });

  it('lets an urgent report pull a waiting one along, and never pushes delivery back', async () => {
    const first = await workStartedFor(FIRST, 'CI on main');
    const second = await workStartedFor(SECOND, 'Vendor comparison');

    await first.reportOutcome('done', 'Fixed.');
    await pass(5_000);
    await second.reportOutcome('failed', 'No access to the billing system.');
    await pass(RELAY_URGENT_WINDOW_MS);

    expect(reportWakes()).toHaveLength(1);
    expect(reportWakes()[0]).toContain('outcome="done"');
    expect(reportWakes()[0]).toContain('outcome="failed"');

    // A `done` that arrives while a short window is running does not extend it.
    const third = await workStartedFor(THIRD, 'Docs');
    await third.reportOutcome('needs_input', 'Which page?');
    await pass(5_000);
    await first.reportOutcome('done', 'Fixed and merged.');
    await pass(5_000);
    expect(reportWakes()).toHaveLength(2);
    expect(reportWakes()[1]).toContain('Which page?');
    expect(reportWakes()[1]).toContain('Fixed and merged.');
  });

  it('keeps only the newest report of a task that reports twice before delivery', async () => {
    const work = await workStartedFor(FIRST, 'CI on main');

    await work.reportOutcome('done', 'First reading.');
    await pass(1_000);
    await work.reportOutcome('done', 'Second reading.');
    await pass(RELAY_WINDOW_MS);

    expect(reportWakes()).toHaveLength(1);
    expect(reportWakes()[0]).not.toContain('First reading.');
    expect(reportWakes()[0]).toContain('Second reading.');
  });

  it('stores the summary as one bounded line', async () => {
    const work = await workStartedFor(FIRST, 'CI on main');

    await work.reportOutcome('done', `Fixed.\n\nDetails:\n${'x'.repeat(600)}`);

    const summary = expectDefined(work.metadata.outcome).summary;
    expect(summary.startsWith('Fixed. Details: xxx')).toBe(true);
    expect(summary).toHaveLength(300);
  });

  it('shows the outcome on the work’s row in the conversation record', async () => {
    const work = await workStartedFor(FIRST, 'CI on main');

    await work.reportOutcome('needs_input', 'Which branch?');

    expect(await loadWorkRows(DM.id)).toEqual([
      expect.objectContaining({ taskId: work.taskId, outcome: 'needs_input' }),
    ]);
  });
});

describe('a wake that only reports caused', () => {
  it('opens no request, so the home cannot start work in it', async () => {
    const work = await workStartedFor(FIRST, 'CI on main');
    const parked = await withHome(DM, async (home) => home.taskId);

    await work.reportOutcome('failed', 'Could not reach the CI logs.');
    await pass(RELAY_URGENT_WINDOW_MS);

    const home = expectDefined(activeTasks.get(parked));
    expect(reportWakes()).toHaveLength(1);
    expect(home.metadata.home?.open_ts ?? []).toEqual([]);
    expect(await startWork(home, { reply: 'On it.', request: FIRST, brief: 'Try again.' })).toEqual(
      {
        outcome: 'refused',
        reason: 'request_closed',
      },
    );
  });

  it('says no person wrote and gives the stream counters', async () => {
    const work = await workStartedFor(FIRST, 'CI on main');
    await noteStreamPost(DM.id);

    await pass(3 * 60_000);
    await work.reportOutcome('done', 'Fixed.');
    await pass(RELAY_WINDOW_MS);

    expect(reportWakes()[0]).toContain('No person wrote to you');
    expect(reportWakes()[0]).toContain(
      'A person last wrote to you in the stream 4 minutes ago, and you and the work you handed over have posted 1 message there since.',
    );
  });

  it('keeps a report in the outbox when the home could not be woken', async () => {
    const work = await workStartedFor(FIRST, 'CI on main');
    await work.reportOutcome('needs_input', 'Which branch?');

    spawn.spawnAgent.mockRejectedValueOnce(new Error('spawn failed'));
    await pass(RELAY_URGENT_WINDOW_MS);

    expect(reportWakes()).toEqual([]);
    expect(await outbox()).toEqual([{ taskId: work.taskId, state: 'needs_input' }]);
  });
});

describe('a report that no longer holds', () => {
  it('is withdrawn when the person answers in the thread before the home is told', async () => {
    const work = await workStartedFor(FIRST, 'CI on main');

    await work.reportOutcome('needs_input', 'Which branch?');
    await pass(4_000);
    await work.sendMessage('The person answered in the thread.');
    await pass(RELAY_URGENT_WINDOW_MS);

    expect(reportWakes()).toEqual([]);
    expect(await outbox()).toEqual([]);
    // The record no longer says the work waits on the person either.
    expect(work.metadata.outcome).toBeUndefined();
    expect((await loadWorkRows(DM.id))[0]).not.toHaveProperty('outcome');
  });

  it('still tells the home of finished work that something reached afterwards', async () => {
    const work = await workStartedFor(FIRST, 'CI on main');

    await work.reportOutcome('done', 'Fixed.');
    await work.sendMessage('CI finished for the pull request.');
    await pass(RELAY_WINDOW_MS);

    expect(reportWakes()).toHaveLength(1);
    expect(reportWakes()[0]).toContain('Fixed.');
  });
});

describe('the quiet rule', () => {
  it('holds finished work after two posts nobody answered, but not a report that needs the person', async () => {
    const first = await workStartedFor(FIRST, 'CI on main');
    const second = await workStartedFor(SECOND, 'Vendor comparison');
    await noteStreamPost(DM.id);
    await noteStreamPost(DM.id);

    await first.reportOutcome('done', 'Fixed.');
    await pass(RELAY_WINDOW_MS);
    expect(reportWakes()).toEqual([]);
    expect(await outbox()).toEqual([{ taskId: first.taskId, state: 'done' }]);

    await second.reportOutcome('needs_input', 'Which vendor list?');
    await pass(RELAY_URGENT_WINDOW_MS);
    expect(reportWakes()).toHaveLength(1);
    expect(reportWakes()[0]).toContain('Which vendor list?');
    expect(reportWakes()[0]).not.toContain('Fixed.');
    expect(await outbox()).toEqual([{ taskId: first.taskId, state: 'done' }]);
  });

  it('gives held reports to the home with the person’s next stream message and starts the count over', async () => {
    const work = await workStartedFor(FIRST, 'CI on main');
    await noteStreamPost(DM.id);
    await noteStreamPost(DM.id);
    await work.reportOutcome('done', 'Fixed.');
    await pass(RELAY_WINDOW_MS);
    expect(reportWakes()).toEqual([]);

    await homeWokenBy(SECOND);

    const wakes = reportWakes();
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toContain('New message for you');
    expect(wakes[0]).toContain('Fixed.');
    expect(await outbox()).toEqual([]);
    expect((await loadChannelStore(DM.id))?.homeStream?.postsSince).toBe(0);
  });

  it('counts a message the home posts in the stream', async () => {
    const home = await homeWokenBy(FIRST);

    await home.postToUser('Here is the answer.', 'pm-agent');

    expect(slack.postSlackMessage).toHaveBeenCalledTimes(1);
    expect((await loadChannelStore(DM.id))?.homeStream?.postsSince).toBe(1);
  });
});

describe('what the engine reports for a task', () => {
  it('reports an approval card in the thread as waiting on the person', async () => {
    const work = await workStartedFor(FIRST, 'CI on main');

    await work.postInteractiveToUser('Approve edit mode?', [], 'edit_mode');
    await pass(RELAY_URGENT_WINDOW_MS);

    expect(reportWakes()).toHaveLength(1);
    expect(reportWakes()[0]).toContain('outcome="needs_input"');
    expect(reportWakes()[0]).toContain(APPROVAL_OUTCOMES.edit_mode);
  });

  it('reports work paused at its time limit as stopped short', async () => {
    const work = await workStartedFor(FIRST, 'CI on main');

    await pass(60 * 60_000);
    // The time-limit check posts, parks and reports with real file I/O, which the faked clock does not wait for.
    await vi.waitFor(async () =>
      expect(await outbox()).toEqual([{ taskId: work.taskId, state: 'failed' }]),
    );
    await pass(RELAY_URGENT_WINDOW_MS);

    expect(work.isActive).toBe(false);
    expect(reportWakes()).toHaveLength(1);
    expect(reportWakes()[0]).toContain('outcome="failed"');
    expect(reportWakes()[0]).toContain(PAUSE_OUTCOMES.cap);
  });

  it('reports work paused after the model declined as stopped short', async () => {
    const work = await workStartedFor(FIRST, 'CI on main');
    const agent = expectDefined(work.agent);
    // Nothing else is waiting for the agent, so the refusal pauses the task.
    vi.spyOn(agent.queue, 'hasMessages').mockReturnValue(false);

    await work.pauseAfterRefusal(agent, async () => {}, 'The request was declined.');
    await pass(RELAY_URGENT_WINDOW_MS);

    expect(work.isActive).toBe(false);
    expect(reportWakes()).toHaveLength(1);
    expect(reportWakes()[0]).toContain('outcome="failed"');
    expect(reportWakes()[0]).toContain(PAUSE_OUTCOMES.refusal);
  });
});

describe('a result the work posts in the stream itself', () => {
  it('is broadcast from the thread, and the task’s other messages are not', async () => {
    const work = await workStartedFor(FIRST, 'CI on main');
    slack.postSlackMessage.mockClear();

    await work.postToUser('Looking at the logs now.', 'pm-agent');
    await work.postWorkResult('The flaky test is fixed in PR 12.', 'pm-agent');

    const sent = slack.postSlackMessage.mock.calls.map(([args]) => ({
      channel: args.channel,
      threadTs: args.threadTs,
      text: args.text,
      replyBroadcast: args.replyBroadcast,
    }));
    expect(sent).toEqual([
      { channel: DM.id, threadTs: FIRST, text: 'Looking at the logs now.' },
      {
        channel: DM.id,
        threadTs: FIRST,
        text: 'The flaky test is fixed in PR 12.',
        replyBroadcast: true,
      },
    ]);
  });

  // A broadcast posted while its thread shows `processing` keeps a stale "is working" under it in the stream.
  it('clears the thread’s status, and waits for Slack to take that, before it posts', async () => {
    const work = await workStartedFor(FIRST, 'CI on main');
    slack.postSlackMessage.mockClear();
    // Slack has not answered any status call until the test lets it.
    const pending: (() => void)[] = [];
    status.setSlackThreadStatus.mockImplementation(
      () => new Promise((resolve) => pending.push(() => resolve(true))),
    );

    const posting = work.postWorkResult('Fixed in PR 12.', 'pm-agent');
    await vi.advanceTimersByTimeAsync(0);

    expect(status.setSlackThreadStatus).toHaveBeenCalledWith(DM.id, FIRST, '');
    expect(slack.postSlackMessage).not.toHaveBeenCalled();

    for (const answer of pending) answer();
    await posting;

    expect(slack.postSlackMessage).toHaveBeenCalledOnce();
  });

  it('is posted even when Slack never answers the status clear', async () => {
    const work = await workStartedFor(FIRST, 'CI on main');
    slack.postSlackMessage.mockClear();
    status.setSlackThreadStatus.mockImplementation(() => new Promise(() => {}));

    const posting = work.postWorkResult('Fixed in PR 12.', 'pm-agent');
    await vi.advanceTimersByTimeAsync(2_900);
    expect(slack.postSlackMessage).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    await posting;

    expect(slack.postSlackMessage).toHaveBeenCalledOnce();
  });

  it('is recorded as in the stream, and the home is not woken to announce it', async () => {
    const work = await workStartedFor(FIRST, 'CI on main');

    await work.postWorkResult('The flaky test is fixed in PR 12.', 'pm-agent');
    await work.recordResultInStream('Fixed in PR 12.');
    await pass(RELAY_WINDOW_MS);

    expect(work.metadata.outcome).toMatchObject({
      state: 'done',
      summary: 'Fixed in PR 12.',
      in_stream: true,
    });
    expect(await outbox()).toEqual([]);
    expect(reportWakes()).toEqual([]);
    expect(await loadWorkRows(DM.id)).toEqual([
      expect.objectContaining({ taskId: work.taskId, outcome: 'done', outcomeInStream: true }),
    ]);
    // It stands in for the home's announcement, so the quiet rule counts it as one.
    expect((await loadChannelStore(DM.id))?.homeStream?.postsSince).toBe(1);
  });

  // A `done` no longer passes through the outbox, so it does not replace a report still waiting there: it withdraws it.
  it('withdraws the task’s report still waiting for the home, and keeps its ask', async () => {
    const work = await workStartedFor(FIRST, 'CI on main');

    await work.reportOutcome('failed', 'No access to the CI logs.');
    expect(await work.askHome('Worth telling the channel about the flaky test.')).toBe(true);
    await pass(4_000);
    await work.sendMessage('The person granted access in the thread.');
    await work.postWorkResult('The flaky test is fixed in PR 12.', 'pm-agent');
    await work.recordResultInStream('Fixed in PR 12.');
    await pass(RELAY_URGENT_WINDOW_MS);

    expect(reportWakes()).toEqual([]);
    expect(askWakes()).toHaveLength(1);
    expect(askWakes()[0]).toContain('flaky test');
    expect(askWakes()[0]).not.toContain('outcome="failed"');
  });

  it('leaves a report that needs the person, or says the work stopped short, to the home', async () => {
    const first = await workStartedFor(FIRST, 'CI on main');
    const second = await workStartedFor(SECOND, 'Vendor list');

    await first.reportOutcome('needs_input', 'Which branch?');
    await second.reportOutcome('failed', 'No access to the billing system.');
    await pass(RELAY_URGENT_WINDOW_MS);

    expect(reportWakes()).toHaveLength(1);
    expect(reportWakes()[0]).toContain('outcome="needs_input"');
    expect(reportWakes()[0]).toContain('outcome="failed"');
    expect(first.metadata.outcome?.in_stream).toBeUndefined();
  });
});

// An unclear failure, such as a timeout after Slack took the message, must not put the result in the stream twice.
describe('a work result is posted once', () => {
  const RESULT = 'The flaky test is fixed in PR 12.';
  const LANDED = '1764763999.000960';

  /** The correlation ids of the result posts so far, oldest first. */
  const resultKeys = () =>
    slack.postSlackMessage.mock.calls
      .map(([args]) => args)
      .filter((args) => args.replyBroadcast)
      .map((args) => args.correlationId);

  it('carries a key on the post', async () => {
    const work = await workStartedFor(FIRST, 'CI on main');

    await work.postWorkResult(RESULT, 'pm-agent');

    expect(resultKeys()).toEqual([expect.any(String)]);
    expect(slack.findCorrelatedReply).not.toHaveBeenCalled();
  });

  it('succeeds when the post failed but Slack has it, and counts it once', async () => {
    const work = await workStartedFor(FIRST, 'CI on main');
    slack.postSlackMessage.mockRejectedValueOnce(new Error('timeout'));
    slack.findCorrelatedReply.mockResolvedValueOnce(LANDED);

    await work.postWorkResult(RESULT, 'pm-agent');

    expect(resultKeys()).toHaveLength(1);
    expect(slack.findCorrelatedReply).toHaveBeenCalledOnce();
    expect(slack.findCorrelatedReply.mock.calls[0]?.[0]).toMatchObject({
      channel: DM.id,
      threadTs: FIRST,
      correlationId: resultKeys()[0],
    });
    expect((await loadChannelStore(DM.id))?.homeStream?.postsSince).toBe(1);
  });

  it('passes the error on when Slack does not have it, and a retry that finds it posts nothing', async () => {
    const work = await workStartedFor(FIRST, 'CI on main');
    slack.postSlackMessage.mockRejectedValueOnce(new Error('timeout'));

    await expect(work.postWorkResult(RESULT, 'pm-agent')).rejects.toThrow('timeout');
    expect((await loadChannelStore(DM.id))?.homeStream?.postsSince ?? 0).toBe(0);

    slack.findCorrelatedReply.mockResolvedValueOnce(LANDED);
    await work.postWorkResult(RESULT, 'pm-agent');

    expect(resultKeys()).toHaveLength(1);
    expect(slack.findCorrelatedReply).toHaveBeenLastCalledWith(
      expect.objectContaining({ correlationId: resultKeys()[0] }),
    );
    expect((await loadChannelStore(DM.id))?.homeStream?.postsSince).toBe(1);
  });

  it('posts again with the same key when a retry finds nothing', async () => {
    const work = await workStartedFor(FIRST, 'CI on main');
    slack.postSlackMessage.mockRejectedValueOnce(new Error('timeout'));

    await expect(work.postWorkResult(RESULT, 'pm-agent')).rejects.toThrow('timeout');
    await work.postWorkResult(RESULT, 'pm-agent');

    const keys = resultKeys();
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
    // Looked once after the failure, and once before posting again.
    expect(slack.findCorrelatedReply).toHaveBeenCalledTimes(2);
  });

  it('passes the post error on and keeps the key when the lookup after it fails', async () => {
    const work = await workStartedFor(FIRST, 'CI on main');
    slack.postSlackMessage.mockRejectedValueOnce(new Error('timeout'));
    slack.findCorrelatedReply.mockRejectedValueOnce(new Error('replies unavailable'));

    await expect(work.postWorkResult(RESULT, 'pm-agent')).rejects.toThrow('timeout');
    expect((await loadChannelStore(DM.id))?.homeStream?.postsSince ?? 0).toBe(0);

    slack.findCorrelatedReply.mockResolvedValueOnce(LANDED);
    await work.postWorkResult(RESULT, 'pm-agent');

    expect(resultKeys()).toHaveLength(1);
    expect(slack.findCorrelatedReply).toHaveBeenLastCalledWith(
      expect.objectContaining({ correlationId: resultKeys()[0] }),
    );
  });

  it('posts nothing when the lookup before a retry fails, and keeps the key', async () => {
    const work = await workStartedFor(FIRST, 'CI on main');
    slack.postSlackMessage.mockRejectedValueOnce(new Error('timeout'));
    await expect(work.postWorkResult(RESULT, 'pm-agent')).rejects.toThrow('timeout');

    slack.findCorrelatedReply.mockRejectedValueOnce(new Error('replies unavailable'));
    await expect(work.postWorkResult(RESULT, 'pm-agent')).rejects.toThrow('replies unavailable');
    expect(resultKeys()).toHaveLength(1);

    await work.postWorkResult(RESULT, 'pm-agent');

    const keys = resultKeys();
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
  });

  it('gives the next result a new key once a post is confirmed', async () => {
    const work = await workStartedFor(FIRST, 'CI on main');

    await work.postWorkResult(RESULT, 'pm-agent');
    await work.postWorkResult('And the follow-up is fixed too.', 'pm-agent');

    const keys = resultKeys();
    expect(keys).toHaveLength(2);
    expect(keys[1]).not.toBe(keys[0]);
    expect(slack.findCorrelatedReply).not.toHaveBeenCalled();
  });

  it('gives the next result a new key once anything reaches the task', async () => {
    const work = await workStartedFor(FIRST, 'CI on main');
    slack.postSlackMessage.mockRejectedValueOnce(new Error('timeout'));
    await expect(work.postWorkResult(RESULT, 'pm-agent')).rejects.toThrow('timeout');
    slack.findCorrelatedReply.mockClear();

    await work.sendMessage('The person asked for one more change in the thread.');
    await work.postWorkResult('Done, with the change.', 'pm-agent');

    const keys = resultKeys();
    expect(keys).toHaveLength(2);
    expect(keys[1]).not.toBe(keys[0]);
    expect(slack.findCorrelatedReply).not.toHaveBeenCalled();
  });
});

describe('who reports', () => {
  it('records nothing for a task that no home started', async () => {
    const task = await Task.create();

    await task.reportOutcome('done', 'Finished.');

    expect(task.metadata.outcome).toBeUndefined();
    expect(await loadChannelStore(DM.id)).toBeNull();
  });

  it('records nothing with the home flag off', async () => {
    const work = await workStartedFor(FIRST, 'CI on main');
    vi.stubEnv('ARCHIE_HOME', 'false');

    await work.reportOutcome('done', 'Fixed.');
    await pass(RELAY_WINDOW_MS);

    expect(work.metadata.outcome).toBeUndefined();
    expect(await outbox()).toEqual([]);
    expect(reportWakes()).toEqual([]);
  });

  it('stays silent for a task that was muted in its own thread', async () => {
    const work = await workStartedFor(FIRST, 'CI on main');
    const thread = expectDefined(Object.values(work.metadata.channels)[0]);
    if (thread.type === 'slack') thread.muted = true;

    await work.reportOutcome('done', 'Fixed.');

    expect(work.metadata.outcome).toBeUndefined();
    expect(await outbox()).toEqual([]);
  });
});

// A work task cannot post in the stream or start separate work. It can ask the home, and the ask travels the road its reports travel, so the home meets it in a turn in which it can post and cannot start work.
describe('a work task asking the home', () => {
  const ASK = 'The Android build has the same bug. Ask whether a separate task should fix it.';

  it('reaches the home in a block of its own, in a wake that opens no request', async () => {
    const work = await workStartedFor(FIRST, 'CI on main');
    const parked = await withHome(DM, async (home) => home.taskId);

    expect(await work.askHome(ASK)).toBe(true);
    await pass(RELAY_WINDOW_MS - 1);
    expect(askWakes()).toEqual([]);
    await pass(1);

    const wakes = askWakes();
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toContain(`<ask task="${work.taskId}" title="CI on main"`);
    expect(wakes[0]).toContain(ASK);
    expect(wakes[0]).toContain(
      'Work you handed over asks you for something. No person wrote to you',
    );
    expect(wakes[0]).not.toContain('<work_reports');
    expect(await outbox()).toEqual([]);
    const home = expectDefined(activeTasks.get(parked));
    expect(home.metadata.home?.open_ts ?? []).toEqual([]);
    expect(
      await startWork(home, { reply: 'On it.', request: FIRST, brief: 'Fix Android too.' }),
    ).toEqual({
      outcome: 'refused',
      reason: 'request_closed',
    });
  });

  it('waits beside the task’s report, and a newer ask replaces an older one', async () => {
    const work = await workStartedFor(FIRST, 'CI on main');

    await work.askHome('First thought.');
    await work.reportOutcome('done', 'Fixed.');
    await work.askHome('Second thought.');

    expect(await outbox()).toEqual([
      { taskId: work.taskId, state: 'done' },
      { taskId: work.taskId, state: 'ask' },
    ]);
    await pass(RELAY_WINDOW_MS);
    expect(askWakes()).toHaveLength(1);
    expect(askWakes()[0]).toContain('Second thought.');
    expect(askWakes()[0]).not.toContain('First thought.');
    expect(askWakes()[0]).toContain('<work_reports');
    expect(askWakes()[0]).toContain('Fixed.');
  });

  // An ask is not a statement about the work that a later message could make untrue, so nothing withdraws it.
  it('still reaches the home after the task heard from someone', async () => {
    const work = await workStartedFor(FIRST, 'CI on main');

    await work.askHome(ASK);
    await work.sendMessage('The person wrote in the thread.');
    await pass(RELAY_WINDOW_MS);

    expect(askWakes()).toHaveLength(1);
  });

  // The bound on what a task that asks again and again can make the home post.
  it('is held by the quiet rule, and comes with the person’s next stream message', async () => {
    const work = await workStartedFor(FIRST, 'CI on main');
    await noteStreamPost(DM.id);
    await noteStreamPost(DM.id);

    await work.askHome(ASK);
    await pass(RELAY_WINDOW_MS);
    expect(askWakes()).toEqual([]);
    expect(await outbox()).toEqual([{ taskId: work.taskId, state: 'ask' }]);

    await homeWokenBy(SECOND);

    expect(askWakes()).toHaveLength(1);
    expect(askWakes()[0]).toContain('New message for you');
    expect(askWakes()[0]).toContain(ASK);
    // The person's message is an open request, and the ask must not borrow it.
    expect(askWakes()[0]).toContain('start nothing for it in this turn');
    expect(await outbox()).toEqual([]);
  });

  it('is stored as one bounded line', async () => {
    const work = await workStartedFor(FIRST, 'CI on main');

    await work.askHome(`Please say:\n\n${'x'.repeat(900)}`);

    const ask = expectDefined((await loadChannelStore(DM.id))?.homeOutbox?.[0]);
    expect(ask.summary.startsWith('Please say: xxx')).toBe(true);
    expect(ask.summary).toHaveLength(WORK_ASK_MAX_CHARS);
  });

  it('is refused for a task that no home started, with the flag off, and when it says nothing', async () => {
    const ordinary = await Task.create();
    await ordinary.append(requestThread(FIRST));
    expect(await ordinary.askHome(ASK)).toBe(false);

    const work = await workStartedFor(SECOND, 'CI on main');
    expect(await work.askHome('  \n ')).toBe(false);
    vi.stubEnv('ARCHIE_HOME', 'false');
    expect(await work.askHome(ASK)).toBe(false);

    expect(await outbox()).toEqual([]);
  });

  // Told to step out of its thread, a task does not get to speak in the main conversation through the home instead.
  it('is refused for a task that was muted in its own thread', async () => {
    const work = await workStartedFor(FIRST, 'CI on main');
    (work.metadata.channels[`slack:${DM.id}:${FIRST}`] as SlackChannel).muted = true;

    expect(await work.askHome(ASK)).toBe(false);
    expect(await outbox()).toEqual([]);
  });
});

describe('after a restart', () => {
  it('delivers the reports that were waiting when the process stopped', async () => {
    const work = await workStartedFor(FIRST, 'CI on main');
    await work.reportOutcome('done', 'Fixed.');
    // The process is gone: its timers with it, the outbox not.
    clearRelayTimers();
    await pass(RELAY_WINDOW_MS);
    expect(reportWakes()).toEqual([]);

    await resumeRelays();
    await pass(RELAY_URGENT_WINDOW_MS);

    expect(reportWakes()).toHaveLength(1);
    expect(reportWakes()[0]).toContain('Fixed.');
  });
});
