import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentDef } from '../../types/agent.js';
import type { SlackAuthor, SlackThread, TaskMetadata } from '../../types/task.js';
import { expectDefined } from '../../test-support/assertions.js';

const { classifyMock, appendMock, memoryReady } = vi.hoisted(() => ({
  classifyMock: vi.fn(),
  appendMock: vi.fn(),
  memoryReady: { value: true },
}));

vi.mock('../../system/logger.js', () => ({
  logger: {
    warn: vi.fn(),
    system: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    agent: vi.fn(),
    slack: vi.fn(),
  },
}));
vi.mock('../../agents/spawn.js', () => ({ spawnAgent: vi.fn() }));
vi.mock('../../memory/paths.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../memory/paths.js')>()),
  isMemoryReady: () => memoryReady.value,
}));
vi.mock('../../connectors/slack/client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../connectors/slack/client.js')>()),
  classifySlackMemoryScope: classifyMock,
  isInternalMemoryUser: (user: { isBot?: boolean }) => user.isBot === false,
}));
vi.mock('../persistence.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../persistence.js')>()),
  appendSlackMessage: appendMock,
}));

import { Task } from '../task.js';
import { registerSlackRuntime } from '../../connectors/slack/runtime.js';
import { fakeSlackRuntime } from '../../test-support/slack-runtime.js';

registerSlackRuntime(fakeSlackRuntime('master', { identity: { botUserId: 'U07ARCHIE1' } }));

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

const DM = { id: 'D07ADA0001', name: 'DM with Ada' };
const ROOT_TS = '1700000000.000100';
const ADA = { id: 'U07ADA0001', displayName: 'Ada Lovelace' };

function newTask(): Task {
  const metadata = {
    task_id: 't1',
    channels: {},
    default_channel: null,
    agent_sessions: {},
    repositories: [],
    status: 'in_progress',
    created_at: '2026-12-03T00:00:00.000Z',
    updated_at: '2026-12-03T00:00:00.000Z',
  } as unknown as TaskMetadata;
  const task = new TaskCtor('t1', metadata, PM_DEF);
  (task as unknown as { debouncedSave: () => void }).debouncedSave = () => {};
  (task as unknown as { save: (flush?: boolean) => Promise<void> }).save = vi
    .fn()
    .mockResolvedValue(undefined);
  return task;
}

describe('Task.linkRelayedRequest', () => {
  beforeEach(() => {
    classifyMock.mockReset();
    classifyMock.mockResolvedValue({ kind: 'user', user_id: ADA.id });
    appendMock.mockReset();
    appendMock.mockResolvedValue('logged line');
    memoryReady.value = true;
  });

  it('links the thread at the root, fixes the DM destination and logs the request as the member', async () => {
    const task = newTask();

    const entries = await task.linkRelayedRequest(DM, ROOT_TS, ADA, 'What changed in billing?');

    expect(entries).toEqual(['logged line']);
    expect(task.metadata.memory_destination).toEqual({ channel_id: DM.id });
    expect(task.metadata.default_channel).toBe(`slack:${DM.id}:${ROOT_TS}`);
    expect(task.metadata.channels[`slack:${DM.id}:${ROOT_TS}`]).toMatchObject({
      type: 'slack',
      channel_id: DM.id,
      thread_id: ROOT_TS,
      last_processed_ts: ROOT_TS,
    });
    const [taskId, channel, threadId, author, body, options] = expectDefined(
      appendMock.mock.calls[0],
    ) as [string, unknown, string, SlackAuthor, string, unknown];
    expect([taskId, channel, threadId, body, options]).toEqual([
      't1',
      DM,
      ROOT_TS,
      'What changed in billing?',
      { ts: ROOT_TS },
    ]);
    expect(author).toMatchObject({ id: ADA.id, realName: ADA.displayName });
  });

  it('flushes the link before writing the request', async () => {
    const task = newTask();

    await task.linkRelayedRequest(DM, ROOT_TS, ADA, 'hello');

    const save = task.save as ReturnType<typeof vi.fn>;
    expect(save).toHaveBeenCalledWith(true);
    expect(expectDefined(save.mock.invocationCallOrder[0])).toBeLessThan(
      expectDefined(appendMock.mock.invocationCallOrder[0]),
    );
  });

  it('adds the member to memory authors without making the request a profile-write source', async () => {
    const task = newTask();

    await task.linkRelayedRequest(DM, ROOT_TS, ADA, 'hello');

    expect(task.metadata.memory_authors).toEqual({ [ADA.id]: ADA.displayName });
    expect(task.metadata.memory_message_authors).toEqual({});
  });

  it.each([
    ['memory is unavailable', false, { kind: 'user', user_id: ADA.id }],
    ['the audience is denied', true, { kind: 'none' }],
  ])('records no memory author when %s', async (_label, ready, scope) => {
    memoryReady.value = ready;
    classifyMock.mockResolvedValue(scope);
    const task = newTask();

    await task.linkRelayedRequest(DM, ROOT_TS, ADA, 'hello');

    expect(task.metadata.memory_authors).toEqual({});
    expect(task.metadata.memory_message_authors).toEqual({});
  });

  it('refuses a thread outside a DM', async () => {
    await expect(
      newTask().linkRelayedRequest({ id: 'C07OPS0001', name: 'ops' }, ROOT_TS, ADA, 'hello'),
    ).rejects.toThrow(/DM thread/);
    expect(appendMock).not.toHaveBeenCalled();
  });

  it('lets a later Slack reply continue the task without ingesting the root again', async () => {
    const task = newTask();
    await task.linkRelayedRequest(DM, ROOT_TS, ADA, 'hello');
    appendMock.mockClear();
    const replyTs = '1700000005.000200';
    const thread: SlackThread = {
      threadId: ROOT_TS,
      channel: DM,
      shared: false,
      currentMessageTs: replyTs,
      rootAuthorWasBot: true,
      messages: [
        {
          user: { id: 'U07ARCHIE1', username: 'archie', realName: 'Archie', isBot: true },
          ownText: 'hello',
          ts: ROOT_TS,
        },
        {
          user: {
            id: ADA.id,
            username: 'ada',
            realName: ADA.displayName,
            isBot: false,
            isAppUser: false,
          },
          ownText: 'one more thing',
          ts: replyTs,
        },
      ],
    };

    const { linkedNewThread } = await task.append(thread);

    expect(linkedNewThread).toBe(false);
    expect(appendMock).toHaveBeenCalledTimes(1);
    expect(expectDefined(appendMock.mock.calls[0])[5]).toEqual({ ts: replyTs });
    expect(task.metadata.memory_message_authors).not.toHaveProperty(ROOT_TS);
  });
});

describe('Task.linkServiceRequest', () => {
  const CHANNEL = { id: 'C0123ABCD', name: 'data-requests' };
  const SERVICE = { clientId: 'e367826f93b8d71185e03fe518aff3b4.access', name: 'data-agent' };

  beforeEach(() => {
    classifyMock.mockReset();
    classifyMock.mockResolvedValue({ kind: 'public', channel_id: CHANNEL.id });
    appendMock.mockReset();
    appendMock.mockResolvedValue('logged line');
    memoryReady.value = true;
  });

  it('links the channel thread at the root and logs the request as an app post by the service', async () => {
    const task = newTask();

    const entries = await task.linkServiceRequest(CHANNEL, ROOT_TS, SERVICE, 'Weekly actives?');

    expect(entries).toEqual(['logged line']);
    expect(task.metadata.memory_destination).toEqual({ channel_id: CHANNEL.id });
    expect(task.metadata.default_channel).toBe(`slack:${CHANNEL.id}:${ROOT_TS}`);
    const [, channel, threadId, author, body, options] = expectDefined(
      appendMock.mock.calls[0],
    ) as [string, unknown, string, SlackAuthor, string, unknown];
    expect([channel, threadId, body, options]).toEqual([
      CHANNEL,
      ROOT_TS,
      'Weekly actives?',
      { ts: ROOT_TS },
    ]);
    expect(author).toMatchObject({ id: `mcp:${SERVICE.clientId}`, isBot: true, isAppUser: true });
    expect(author.realName).toContain('data-agent');
  });

  it('persists the service marker before writing the request', async () => {
    const task = newTask();
    const save = vi.mocked(task.save);
    let markerAtSave: unknown;
    save.mockImplementation(async () => {
      markerAtSave = task.metadata.mcp_service;
    });

    await task.linkServiceRequest(CHANNEL, ROOT_TS, SERVICE, 'hello');

    expect(save).toHaveBeenCalledWith(true);
    expect(markerAtSave).toEqual({ client_id: SERVICE.clientId, name: 'data-agent' });
    expect(expectDefined(save.mock.invocationCallOrder[0])).toBeLessThan(
      expectDefined(appendMock.mock.invocationCallOrder[0]),
    );
  });

  it('never records the service as a memory author', async () => {
    const task = newTask();

    await task.linkServiceRequest(CHANNEL, ROOT_TS, SERVICE, 'hello');

    expect(task.metadata.memory_authors).toEqual({});
    expect(task.metadata.memory_message_authors).toEqual({});
  });

  it.each(['D07ADA0001', 'U07ADA0001'])('refuses a thread outside a channel, in %s', async (id) => {
    await expect(
      newTask().linkServiceRequest({ id, name: 'x' }, ROOT_TS, SERVICE, 'hello'),
    ).rejects.toThrow(/channel thread/);
    expect(appendMock).not.toHaveBeenCalled();
  });
});
