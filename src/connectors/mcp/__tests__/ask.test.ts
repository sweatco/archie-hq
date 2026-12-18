/**
 * startAsk against a real Task whose disk and agent seams are stubbed, so the linking, memory and
 * ordering rules run through the actual `linkRelayedRequest`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import type { AgentDef } from '../../../types/agent.js';
import type { SlackAuthor, SlackThread, TaskMetadata } from '../../../types/task.js';
import { expectDefined } from '../../../test-support/assertions.js';

const { postMock, channelInfoMock, classifyMock, appendMock, titleMock } = vi.hoisted(() => ({
  postMock: vi.fn(),
  channelInfoMock: vi.fn(),
  classifyMock: vi.fn(),
  appendMock: vi.fn(),
  titleMock: vi.fn(),
}));

vi.mock('../../../system/logger.js', () => ({
  logger: {
    warn: vi.fn(),
    system: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    agent: vi.fn(),
    slack: vi.fn(),
  },
}));
vi.mock('../../../agents/spawn.js', () => ({ spawnAgent: vi.fn() }));
vi.mock('../../../memory/paths.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../memory/paths.js')>()),
  isMemoryReady: () => true,
}));
vi.mock('../../slack/client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../slack/client.js')>()),
  postSlackMessage: postMock,
  getChannelInfo: channelInfoMock,
  classifySlackMemoryScope: classifyMock,
}));
vi.mock('../../../tasks/title-generator.js', () => ({ generateTitleAndSync: titleMock }));
vi.mock('../../../tasks/persistence.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../tasks/persistence.js')>()),
  appendSlackMessage: appendMock,
}));

import { Task } from '../../../tasks/task.js';
import { AGENT_PROMPTS } from '../../../agents/prompts.js';
import { ASK_SLACK_COPY_MAX_CHARS, startAsk } from '../ask.js';
import type { Caller, ServiceCaller } from '../caller.js';
import { registerSlackRuntime } from '../../slack/runtime.js';
import { fakeSlackRuntime } from '../../../test-support/slack-runtime.js';

const MASTER = fakeSlackRuntime('master');
registerSlackRuntime(MASTER);

const TaskCtor = Task as unknown as new (
  taskId: string,
  metadata: TaskMetadata,
  pmDef: AgentDef,
) => Task;
const PM_DEF = { id: 'pm-agent', key: 'pm', isPm: true } as AgentDef;

const CALLER: Caller = {
  kind: 'member',
  slackUserId: 'U07ADA0001',
  displayName: 'Ada Lovelace',
  dmChannelId: 'D07ADA0001',
};
const ROOT_TS = '1700000000.000100';

function stubTask(): Task {
  const metadata = {
    task_id: 'task-20261203-1200-abc',
    channels: {},
    default_channel: null,
    agent_sessions: {},
    repositories: [],
    status: 'in_progress',
    created_at: '2026-12-03T00:00:00.000Z',
    updated_at: '2026-12-03T00:00:00.000Z',
  } as unknown as TaskMetadata;
  const task = new TaskCtor('task-20261203-1200-abc', metadata, PM_DEF);
  const stubs = task as unknown as {
    debouncedSave: () => void;
    save: (flush?: boolean) => Promise<void>;
    sendMessage: (message: string) => Promise<void>;
  };
  stubs.debouncedSave = () => {};
  stubs.save = vi.fn().mockResolvedValue(undefined);
  stubs.sendMessage = vi.fn().mockResolvedValue(undefined);
  return task;
}

describe('startAsk', () => {
  let task: Task;
  let createMock: MockInstance<typeof Task.create>;

  beforeEach(() => {
    vi.clearAllMocks();
    task = stubTask();
    createMock = vi.spyOn(Task, 'create').mockResolvedValue(task);
    postMock.mockResolvedValue(ROOT_TS);
    channelInfoMock.mockResolvedValue({
      id: CALLER.dmChannelId,
      name: 'DM with Ada Lovelace',
      isPrivate: false,
      isIm: true,
      imUserId: CALLER.slackUserId,
    });
    classifyMock.mockResolvedValue({ kind: 'user', user_id: CALLER.slackUserId });
    appendMock.mockResolvedValue('[ts] <@U07ADA0001:Ada Lovelace> in DM | msg:1 — hi');
    titleMock.mockResolvedValue(undefined);
  });

  it('posts one root in the DM with only the escaped request and the MCP mark in the footer', async () => {
    await startAsk(MASTER, CALLER, 'Is <!channel> & <@U999> safe?');

    expect(postMock).toHaveBeenCalledTimes(1);
    expect(expectDefined(postMock.mock.calls[0])[0]).toBe(MASTER);
    const args = expectDefined(postMock.mock.calls[0])[1] as {
      channel: string;
      text: string;
      footer?: string;
    };
    expect(args.channel).toBe(CALLER.dmChannelId);
    expect(args.text).toBe('Is &lt;!channel&gt; &amp; &lt;@U999&gt; safe?');
    expect(args.footer).toBe('Asked through MCP');
  });

  it('shortens only the Slack copy of a long request', async () => {
    const long = 'x'.repeat(ASK_SLACK_COPY_MAX_CHARS + 500);

    await startAsk(MASTER, CALLER, long);

    const args = expectDefined(postMock.mock.calls[0])[1] as { text: string };
    expect(args.text).not.toContain(long);
    expect(args.text).toContain('x'.repeat(ASK_SLACK_COPY_MAX_CHARS));
    expect(expectDefined(appendMock.mock.calls[0])[4]).toBe(long);
  });

  it("creates the task for the bot of the caller's app, master here", async () => {
    await startAsk(MASTER, CALLER, 'What changed in billing?');

    expect(createMock).toHaveBeenCalledExactlyOnceWith('master');
  });

  it("asks through another bot's app when the caller came through it", async () => {
    const eng = fakeSlackRuntime('eng');

    await startAsk(eng, CALLER, 'What changed in billing?');

    expect(createMock).toHaveBeenCalledExactlyOnceWith('eng');
    expect(channelInfoMock).toHaveBeenCalledWith(eng, CALLER.dmChannelId);
    expect(expectDefined(postMock.mock.calls[0])[0]).toBe(eng);
  });

  it('creates one task keyed to the root and logs the request as the member', async () => {
    const result = await startAsk(MASTER, CALLER, 'What changed in billing?');

    expect(result).toEqual({ taskId: task.taskId });
    expect(createMock).toHaveBeenCalledTimes(1);
    const key = `slack:${CALLER.dmChannelId}:${ROOT_TS}`;
    expect(task.metadata.default_channel).toBe(key);
    expect(task.metadata.channels[key]).toMatchObject({ last_processed_ts: ROOT_TS });
    expect(task.metadata.memory_destination).toEqual({ channel_id: CALLER.dmChannelId });
    const author = expectDefined(appendMock.mock.calls[0])[3] as SlackAuthor;
    expect(author.id).toBe(CALLER.slackUserId);
    expect(expectDefined(appendMock.mock.calls[0])[4]).toBe('What changed in billing?');
  });

  it('keeps the request out of profile-write sources while recording the member as an author', async () => {
    await startAsk(MASTER, CALLER, 'hello');

    expect(task.metadata.memory_message_authors).toEqual({});
    expect(task.metadata.memory_authors).toEqual({ [CALLER.slackUserId]: CALLER.displayName });
  });

  it('saves the link before handing the request to the agent', async () => {
    await startAsk(MASTER, CALLER, 'hello');

    const save = task.save as ReturnType<typeof vi.fn>;
    const send = task.sendMessage as ReturnType<typeof vi.fn>;
    expect(save).toHaveBeenCalledWith(true);
    expect(send).toHaveBeenCalledWith(
      AGENT_PROMPTS.inboundNewTask(['[ts] <@U07ADA0001:Ada Lovelace> in DM | msg:1 — hi']),
    );
    expect(expectDefined(save.mock.invocationCallOrder[0])).toBeLessThan(
      expectDefined(send.mock.invocationCallOrder[0]),
    );
  });

  it('starts title generation from the full request authored by the caller', async () => {
    const long = 'y'.repeat(ASK_SLACK_COPY_MAX_CHARS + 500);

    await startAsk(MASTER, CALLER, long);

    expect(titleMock).toHaveBeenCalledTimes(1);
    const [titledTask, thread] = expectDefined(titleMock.mock.calls[0]) as [Task, SlackThread];
    expect(titledTask).toBe(task);
    expect(thread.channel.id).toBe(CALLER.dmChannelId);
    expect(thread.threadId).toBe(ROOT_TS);
    expect(thread.messages).toHaveLength(1);
    const root = expectDefined(thread.messages[0]);
    expect(root.user.id).toBe(CALLER.slackUserId);
    expect(root.user.realName).toBe(CALLER.displayName);
    expect(root.ownText).toBe(long);
    expect(root.ts).toBe(ROOT_TS);
  });

  it('does not fail the ask when title generation fails', async () => {
    titleMock.mockRejectedValue(new Error('haiku down'));

    await expect(startAsk(MASTER, CALLER, 'hello')).resolves.toEqual({ taskId: task.taskId });
  });

  it('creates no task when Slack does not confirm the post', async () => {
    postMock.mockResolvedValue(undefined);

    await expect(startAsk(MASTER, CALLER, 'hello')).rejects.toThrow(/timestamp/);
    expect(createMock).not.toHaveBeenCalled();
  });
});

describe('startAsk for a service', () => {
  const SERVICE: ServiceCaller = {
    kind: 'service',
    clientId: 'e367826f93b8d71185e03fe518aff3b4.access',
    name: 'data-agent',
    channelId: 'C0123ABCD',
  };
  const LOGGED = '[ts] <@mcp:e367826f93b8d71185e03fe518aff3b4.access:data-agent> — hi';
  let task: Task;

  beforeEach(() => {
    vi.clearAllMocks();
    task = stubTask();
    vi.spyOn(Task, 'create').mockResolvedValue(task);
    postMock.mockResolvedValue(ROOT_TS);
    channelInfoMock.mockResolvedValue({
      id: SERVICE.channelId,
      name: 'data-requests',
      isPrivate: false,
      isIm: false,
    });
    classifyMock.mockResolvedValue({ kind: 'public', channel_id: SERVICE.channelId });
    appendMock.mockResolvedValue(LOGGED);
    titleMock.mockResolvedValue(undefined);
  });

  it('posts the root in the bound channel with the service named in the footer', async () => {
    await startAsk(MASTER, SERVICE, 'Weekly active users?');

    expect(postMock).toHaveBeenCalledTimes(1);
    expect(expectDefined(postMock.mock.calls[0])[0]).toBe(MASTER);
    const args = expectDefined(postMock.mock.calls[0])[1] as {
      channel: string;
      text: string;
      footer?: string;
    };
    expect(args.channel).toBe(SERVICE.channelId);
    expect(args.text).toBe('Weekly active users?');
    expect(args.footer).toBe('Asked through MCP by data-agent');
  });

  it('links the task to that thread and marks it as the service’s', async () => {
    const result = await startAsk(MASTER, SERVICE, 'Weekly active users?');

    expect(result).toEqual({ taskId: task.taskId });
    const key = `slack:${SERVICE.channelId}:${ROOT_TS}`;
    expect(task.metadata.default_channel).toBe(key);
    expect(task.metadata.channels[key]).toMatchObject({ last_processed_ts: ROOT_TS });
    expect(task.metadata.memory_destination).toEqual({ channel_id: SERVICE.channelId });
    expect(task.metadata.mcp_service).toEqual({ client_id: SERVICE.clientId, name: 'data-agent' });
  });

  it('never makes the service a memory author or its request a profile-write source', async () => {
    await startAsk(MASTER, SERVICE, 'Weekly active users?');

    expect(task.metadata.memory_authors).toEqual({});
    expect(task.metadata.memory_message_authors).toEqual({});
  });

  it('hands the PM the request attributed to the service as an automated caller', async () => {
    await startAsk(MASTER, SERVICE, 'Weekly active users?');

    const author = expectDefined(appendMock.mock.calls[0])[3] as SlackAuthor;
    expect(author).toEqual({
      id: `mcp:${SERVICE.clientId}`,
      username: 'data-agent',
      realName: 'data-agent (automated MCP caller)',
      isBot: true,
      isAppUser: true,
    });
    expect(expectDefined(appendMock.mock.calls[0])[4]).toBe('Weekly active users?');
    const save = task.save as ReturnType<typeof vi.fn>;
    const send = task.sendMessage as ReturnType<typeof vi.fn>;
    expect(send).toHaveBeenCalledWith(AGENT_PROMPTS.inboundNewTask([LOGGED]));
    expect(expectDefined(save.mock.invocationCallOrder[0])).toBeLessThan(
      expectDefined(send.mock.invocationCallOrder[0]),
    );
  });

  it('starts title generation from the request authored by the service', async () => {
    await startAsk(MASTER, SERVICE, 'Weekly active users?');

    const [, thread] = expectDefined(titleMock.mock.calls[0]) as [Task, SlackThread];
    expect(thread.channel.id).toBe(SERVICE.channelId);
    const root = expectDefined(thread.messages[0]);
    expect(root.user.id).toBe(`mcp:${SERVICE.clientId}`);
    expect(root.ownText).toBe('Weekly active users?');
  });
});
