/**
 * The result reader against the real event bus. `events.jsonl` is stood in by an array that a bus
 * listener fills, which can be told to lag, and the live task by a stub with the fields the
 * engine's idle check reads.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SystemEvent } from '../../../system/event-bus.js';
import type { TaskMetadata } from '../../../types/task.js';

const { persisted, metadataById, liveById } = vi.hoisted(() => ({
  persisted: [] as SystemEvent[],
  metadataById: new Map<string, TaskMetadata>(),
  liveById: new Map<string, unknown>(),
}));

vi.mock('../../../tasks/persistence.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../tasks/persistence.js')>()),
  readEvents: vi.fn(async (taskId: string) => {
    const events = persisted.filter((event) => event.taskId === taskId);
    return { events, total: events.length };
  }),
  loadMetadata: vi.fn(async (taskId: string) => metadataById.get(taskId) ?? null),
}));
vi.mock('../../../tasks/task.js', () => ({
  getTask: (taskId: string) => liveById.get(taskId),
}));

import { PENDING_APPROVAL_TTL_MS } from '../../../agents/tool-approval-gate.js';
import { emitEvent, offEvent, onEvent } from '../../../system/event-bus.js';
import { callerOwnsTask, readResult, waitForResult } from '../result.js';
import type { Caller } from '../caller.js';
import {
  __resetSlackRuntimesForTests,
  registerSlackRuntime,
} from '../../../connectors/slack/runtime.js';
import { fakeSlackRuntime } from '../../../test-support/slack-runtime.js';

const TASK_ID = 'task-20261203-1200-abc';
const DM = 'D07ADA0001';
const ROOT_TS = '1700000000.000100';

function metadata(over: Partial<TaskMetadata> = {}): TaskMetadata {
  const key = `slack:${DM}:${ROOT_TS}`;
  return {
    task_id: TASK_ID,
    channels: {
      [key]: {
        type: 'slack',
        channel_id: DM,
        thread_id: ROOT_TS,
        channel_name: 'DM with Ada',
        last_processed_ts: ROOT_TS,
        url: 'https://acme.slack.com/archives/D07ADA0001/p1700000000000100',
      },
    },
    default_channel: key,
    memory_destination: { channel_id: DM },
    ...over,
  } as TaskMetadata;
}

function liveTask(busy: boolean) {
  const task = {
    isActive: true,
    completionIntent: false,
    agent: { session: { active: busy }, backgroundTasks: new Set<string>(), pendingTeardown: null },
    metadata: metadataById.get(TASK_ID),
  };
  liveById.set(TASK_ID, task);
  return task;
}

function toolApprovalRequestedAt(requestedAt: Date): TaskMetadata {
  return metadata({
    pending_tool_approval: {
      digest: 'd',
      server: 's',
      tool: 't',
      summary: '',
      heading: 'h',
      requested_by: 'pm-agent',
      requested_at: requestedAt.toISOString(),
    },
  });
}

let logLags = false;
const lagged: SystemEvent[] = [];
const persist = (event: SystemEvent): void => {
  if (logLags) lagged.push(event);
  else persisted.push(event);
};
function catchUpLog(): void {
  logLags = false;
  persisted.push(...lagged.splice(0));
}

const request = () =>
  emitEvent('message', TASK_ID, { from: 'Ada', to: 'pm-agent', message: 'hello' });
const reply = (message: string) =>
  emitEvent('message', TASK_ID, { from: 'pm-agent', to: 'user', message });

beforeEach(() => {
  persisted.length = 0;
  lagged.length = 0;
  logLags = false;
  metadataById.clear();
  liveById.clear();
  metadataById.set(TASK_ID, metadata());
  onEvent(persist);
});
afterEach(() => {
  offEvent(persist);
});

describe('waitForResult', () => {
  it('returns idle with the replies since the latest request once the turn ends', async () => {
    const task = liveTask(true);
    reply('an answer to an older request');
    request();
    emitEvent('agent:active', TASK_ID);

    const waiting = waitForResult(TASK_ID, 5_000);
    reply('first');
    reply('second');
    task.completionIntent = true;
    task.agent.session.active = false;
    emitEvent('agent:inactive', TASK_ID);

    await expect(waiting).resolves.toEqual({
      task_id: TASK_ID,
      state: 'idle',
      replies: ['first', 'second'],
      thread_url: 'https://acme.slack.com/archives/D07ADA0001/p1700000000000100',
    });
  });

  it('does not miss a reply sent before it subscribed', async () => {
    const task = liveTask(true);
    request();
    emitEvent('agent:active', TASK_ID);
    reply('quick answer');
    task.completionIntent = true;
    task.agent.session.active = false;
    emitEvent('agent:inactive', TASK_ID);

    await expect(waitForResult(TASK_ID, 5_000)).resolves.toMatchObject({
      state: 'idle',
      replies: ['quick answer'],
    });
  });

  it('keeps waiting while the log has not caught up with the ended turn', async () => {
    const task = liveTask(true);
    request();
    emitEvent('agent:active', TASK_ID);
    logLags = true;
    reply('late in the log');
    task.completionIntent = true;
    task.agent.session.active = false;
    emitEvent('agent:inactive', TASK_ID);

    const waiting = waitForResult(TASK_ID, 5_000);
    await expect(readResult(TASK_ID)).resolves.toMatchObject({ state: 'working', replies: [] });
    catchUpLog();

    await expect(waiting).resolves.toMatchObject({
      state: 'idle',
      replies: ['late in the log'],
    });
  });

  it('treats a busy background task as work in progress', async () => {
    const task = liveTask(false);
    task.agent.backgroundTasks.add('bg-1');
    request();
    emitEvent('agent:active', TASK_ID);
    emitEvent('agent:inactive', TASK_ID);

    await expect(waitForResult(TASK_ID, 50)).resolves.toMatchObject({ state: 'working' });
  });

  it('treats an agent that went quiet without reporting as still working', async () => {
    const task = liveTask(true);
    request();
    emitEvent('agent:active', TASK_ID);
    reply('partial');
    task.agent.session.active = false;
    emitEvent('agent:inactive', TASK_ID);

    await expect(waitForResult(TASK_ID, 50)).resolves.toMatchObject({ state: 'working' });
  });

  it('returns waiting_for_approval while a tool approval request is in its window', async () => {
    metadataById.set(TASK_ID, toolApprovalRequestedAt(new Date()));
    liveTask(true);
    request();
    emitEvent('agent:active', TASK_ID);

    await expect(waitForResult(TASK_ID, 5_000)).resolves.toMatchObject({
      state: 'waiting_for_approval',
    });
  });

  it('ignores a tool approval request past its window', async () => {
    const expiredAt = new Date(Date.now() - PENDING_APPROVAL_TTL_MS - 1_000);
    metadataById.set(TASK_ID, toolApprovalRequestedAt(expiredAt));
    liveTask(true);
    request();
    emitEvent('agent:active', TASK_ID);

    await expect(readResult(TASK_ID)).resolves.toMatchObject({ state: 'working' });
  });

  it('returns waiting_for_approval when the task parked for edit mode', async () => {
    const task = liveTask(true);
    request();
    emitEvent('agent:active', TASK_ID);

    const waiting = waitForResult(TASK_ID, 5_000);
    emitEvent('approval:requested', TASK_ID, { text: 'Edit?', approvalType: 'edit_mode' });
    task.isActive = false;
    emitEvent('task:stopped', TASK_ID);

    await expect(waiting).resolves.toMatchObject({ state: 'waiting_for_approval' });
  });

  it('clears a parked approval once the task resumes', async () => {
    const task = liveTask(true);
    request();
    emitEvent('agent:active', TASK_ID);
    emitEvent('approval:requested', TASK_ID, { text: 'Edit?', approvalType: 'edit_mode' });
    task.isActive = false;
    emitEvent('task:stopped', TASK_ID);
    task.isActive = true;
    emitEvent('task:resumed', TASK_ID);

    await expect(readResult(TASK_ID)).resolves.toMatchObject({ state: 'working' });
  });

  it('does not wait for an approval given in Slack before the turn ended', async () => {
    const task = liveTask(true);
    request();
    emitEvent('agent:active', TASK_ID);
    emitEvent('approval:requested', TASK_ID, { text: 'Edit?', approvalType: 'edit_mode' });

    await expect(readResult(TASK_ID)).resolves.toMatchObject({ state: 'working' });

    reply('edited');
    task.completionIntent = true;
    task.agent.session.active = false;
    emitEvent('agent:inactive', TASK_ID);

    await expect(readResult(TASK_ID)).resolves.toMatchObject({
      state: 'idle',
      replies: ['edited'],
    });
  });

  it('returns working when the turn outlasts the wait', async () => {
    liveTask(true);
    request();
    emitEvent('agent:active', TASK_ID);

    await expect(waitForResult(TASK_ID, 50)).resolves.toMatchObject({
      state: 'working',
      replies: [],
    });
  });

  it('reports a task that is no longer running as idle', async () => {
    request();
    reply('done');
    emitEvent('task:completed', TASK_ID);

    await expect(waitForResult(TASK_ID, 5_000)).resolves.toMatchObject({
      state: 'idle',
      replies: ['done'],
    });
  });
});

describe('the thread link of a result', () => {
  function withoutStoredUrl(): TaskMetadata {
    const stored = metadata();
    const channel = Object.values(stored.channels)[0];
    if (channel?.type === 'slack') delete channel.url;
    return stored;
  }

  afterEach(() => __resetSlackRuntimesForTests());

  it("is built from the task's Slack app when none is stored", async () => {
    registerSlackRuntime(
      fakeSlackRuntime('master', { identity: { workspaceUrl: 'https://acme.slack.com' } }),
    );
    metadataById.set(TASK_ID, withoutStoredUrl());

    await expect(readResult(TASK_ID)).resolves.toMatchObject({
      thread_url: 'https://acme.slack.com/archives/D07ADA0001/p1700000000000100',
    });
  });

  it('is empty without Slack when none is stored', async () => {
    metadataById.set(TASK_ID, withoutStoredUrl());

    await expect(readResult(TASK_ID)).resolves.toMatchObject({ thread_url: '' });
  });
});

describe('callerOwnsTask', () => {
  const member = (dmChannelId: string): Caller => ({
    kind: 'member',
    slackUserId: 'U07ADA0001',
    displayName: 'Ada Lovelace',
    dmChannelId,
  });
  const service = (clientId: string): Caller => ({
    kind: 'service',
    clientId,
    name: 'data-agent',
    channelId: 'C0123ABCD',
  });
  const DATA_AGENT = 'e367826f93b8d71185e03fe518aff3b4.access';
  const serviceTask = (clientId: string): TaskMetadata =>
    metadata({
      memory_destination: { channel_id: 'C0123ABCD' },
      mcp_service: { client_id: clientId, name: 'data-agent' },
    });

  it('is true only for a task whose conversation is the caller’s DM', async () => {
    await expect(callerOwnsTask(member(DM), TASK_ID)).resolves.toBe(true);
    await expect(callerOwnsTask(member('D07BOB0001'), TASK_ID)).resolves.toBe(false);
  });

  it('is false for a channel task, an unknown task and an unsafe id', async () => {
    metadataById.set(TASK_ID, metadata({ memory_destination: { channel_id: 'C07OPS0001' } }));
    await expect(callerOwnsTask(member(DM), TASK_ID)).resolves.toBe(false);
    await expect(callerOwnsTask(member(DM), 'task-20261203-1200-zzz')).resolves.toBe(false);
    await expect(callerOwnsTask(member(DM), '../etc')).resolves.toBe(false);
  });

  it('is false for a task without a destination', async () => {
    metadataById.set(TASK_ID, metadata({ memory_destination: undefined }));
    await expect(callerOwnsTask(member(DM), TASK_ID)).resolves.toBe(false);
  });

  it('lets a service read only a task it started', async () => {
    metadataById.set(TASK_ID, serviceTask(DATA_AGENT));
    await expect(callerOwnsTask(service(DATA_AGENT), TASK_ID)).resolves.toBe(true);
    await expect(callerOwnsTask(service('other.access'), TASK_ID)).resolves.toBe(false);
  });

  it('keeps a member out of a service’s task', async () => {
    metadataById.set(TASK_ID, serviceTask(DATA_AGENT));
    await expect(callerOwnsTask(member(DM), TASK_ID)).resolves.toBe(false);
    await expect(callerOwnsTask(member('C0123ABCD'), TASK_ID)).resolves.toBe(false);
  });

  it('keeps a service out of a member’s task, an unknown task and an unsafe id', async () => {
    await expect(callerOwnsTask(service(DATA_AGENT), TASK_ID)).resolves.toBe(false);
    await expect(callerOwnsTask(service(DATA_AGENT), 'task-20261203-1200-zzz')).resolves.toBe(
      false,
    );
    await expect(callerOwnsTask(service(DATA_AGENT), '../etc')).resolves.toBe(false);
  });
});
