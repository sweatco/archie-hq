/**
 * What a home does with its conversation's stream: where its replies land, which messages it takes in, and which thread-shaped operations it answers without a thread.
 *
 * A home has no thread, so each of these is a place where the ordinary task path would either open one, need one or drop the call. The cases pin that a home does none of the three.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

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

vi.mock('../../agents/spawn.js', () => ({ spawnAgent: vi.fn() }));

const { postMock, addReactionMock, removeReactionMock, interactiveMock } = vi.hoisted(() => ({
  postMock: vi.fn<typeof import('../../connectors/slack/client.js').postSlackMessage>(),
  addReactionMock: vi.fn<typeof import('../../connectors/slack/client.js').addReaction>(),
  removeReactionMock: vi.fn<typeof import('../../connectors/slack/client.js').removeReaction>(),
  interactiveMock: vi.fn(),
}));

vi.mock('../../connectors/slack/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../connectors/slack/client.js')>();
  return {
    ...actual,
    postSlackMessage: postMock,
    addReaction: addReactionMock,
    removeReaction: removeReactionMock,
    postInteractiveToThread: interactiveMock,
  };
});

// The knowledge-log seams. `appendSlackMessage` stands in for the real write and returns a line that names the message, so a case can tell which message was written.
const { appendSlackMock } = vi.hoisted(() => ({ appendSlackMock: vi.fn() }));

vi.mock('../persistence.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../persistence.js')>();
  return {
    ...actual,
    appendMessageToUser: vi.fn().mockResolvedValue(undefined),
    appendSlackMessage: appendSlackMock,
  };
});

vi.mock('../work-index.js', () => ({ recordWorkRow: vi.fn().mockResolvedValue(undefined) }));

import { Task } from '../task.js';
import { appendMessageToUser } from '../persistence.js';
import type { SlackThread, SlackThreadMessage, TaskMetadata } from '../../types/task.js';
import type { AgentDef } from '../../types/agent.js';
import { expectDefined } from '../../test-support/assertions.js';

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

const CONVERSATION = { channel_id: 'D0HOME001', channel_name: 'igor' };

function homeMetadata(over: Partial<TaskMetadata> = {}): TaskMetadata {
  return {
    task_id: 'home1',
    channels: {},
    default_channel: null,
    agent_sessions: {},
    repositories: [],
    home_channel: CONVERSATION,
    home: { seen_ts: [] },
    memory_destination: { channel_id: CONVERSATION.channel_id },
    ...over,
  } as unknown as TaskMetadata;
}

/** Builds a Task over `meta` with its disk writes neutered. `saves` counts the flushed ones. */
function newTask(meta: TaskMetadata): { task: Task; saves: () => number } {
  const task = new TaskCtor('home1', meta, PM_DEF);
  let flushed = 0;
  (task as unknown as { debouncedSave: () => void }).debouncedSave = () => {};
  (task as unknown as { save: (flush?: boolean) => Promise<void> }).save = async (flush) => {
    if (flush) flushed += 1;
  };
  return { task, saves: () => flushed };
}

function message(ts: string, text: string): SlackThreadMessage {
  return {
    user: {
      id: 'U07IGOR001',
      username: 'igor',
      realName: 'Igor S',
      isRestricted: false,
      isUltraRestricted: false,
      isBot: false,
      isAppUser: false,
    },
    ownText: text,
    ts,
  };
}

/** The thread the Slack handler builds for a top-level message: the message is its own root. */
function streamThread(ts: string, text = 'hello', channelId = CONVERSATION.channel_id) {
  return {
    threadId: ts,
    channel: { id: channelId, name: CONVERSATION.channel_name },
    shared: false,
    currentMessageTs: ts,
    rootAuthorWasBot: false,
    messages: [message(ts, text)],
  } satisfies SlackThread;
}

beforeEach(() => {
  postMock.mockReset();
  postMock.mockResolvedValue('1750000000.000900');
  addReactionMock.mockReset();
  addReactionMock.mockResolvedValue(undefined);
  removeReactionMock.mockReset();
  removeReactionMock.mockResolvedValue(undefined);
  interactiveMock.mockReset();
  appendSlackMock.mockReset();
  appendSlackMock.mockImplementation(
    async (_taskId: string, _channel: unknown, _thread: string, _user: unknown, body: string) =>
      `line:${body}`,
  );
  vi.mocked(appendMessageToUser).mockClear();
});

describe("a home's reply", () => {
  it('is a top-level message in its conversation, and links no thread', async () => {
    const meta = homeMetadata();
    const { task } = newTask(meta);

    const key = await task.postToUser('Deploys are on Thursdays.', 'pm-agent');

    expect(postMock).toHaveBeenCalledTimes(1);
    const args = expectDefined(postMock.mock.calls[0])[0];
    expect(args.channel).toBe(CONVERSATION.channel_id);
    expect(args.threadTs).toBeUndefined();
    expect(args.text).toBe('Deploys are on Thursdays.');
    // The difference from a trigger-fired task, which shares `home_channel`: that one adopts its first post as its thread. A home that did so would answer the next stream message inside that thread.
    expect(key).toBeNull();
    expect(meta.channels).toEqual({});
    expect(meta.default_channel).toBeNull();
  });

  it('stays top-level on every later reply', async () => {
    const meta = homeMetadata();
    const { task } = newTask(meta);

    await task.postToUser('first', 'pm-agent');
    await task.postToUser('second', 'pm-agent');

    expect(postMock).toHaveBeenCalledTimes(2);
    for (const call of postMock.mock.calls) expect(call[0].threadTs).toBeUndefined();
    expect(meta.channels).toEqual({});
  });

  it('is recorded in the knowledge log against the conversation', async () => {
    const { task } = newTask(homeMetadata());

    await task.postToUser('Deploys are on Thursdays.', 'pm-agent');

    expect(vi.mocked(appendMessageToUser)).toHaveBeenCalledWith(
      'home1',
      'pm-agent',
      'Deploys are on Thursdays.',
      expect.stringContaining(CONVERSATION.channel_name),
    );
  });

  // A notice sent with no agent name is about the machinery (the time-limit pause, for one) and is worded for a thread. In a stream it would read as Archie talking to the whole conversation about nothing anyone asked.
  it('is not posted when it is a system notice', async () => {
    const { task } = newTask(homeMetadata());

    const key = await task.postToUser(
      'This task hit its time limit. Reply in this thread to go on.',
    );

    expect(key).toBeNull();
    expect(postMock).not.toHaveBeenCalled();
    expect(vi.mocked(appendMessageToUser)).not.toHaveBeenCalled();
  });

  it('lets a Slack failure propagate, so the tool can tell the agent', async () => {
    postMock.mockRejectedValue(new Error('slack down'));
    const { task } = newTask(homeMetadata());

    await expect(task.postToUser('hello', 'pm-agent')).rejects.toThrow('slack down');
  });
});

describe('appendStreamMessage', () => {
  it('writes the message the event is about and returns its line', async () => {
    const meta = homeMetadata();
    const { task, saves } = newTask(meta);

    const entries = await task.appendStreamMessage(
      streamThread('100.000100', 'when is the deploy?'),
    );

    expect(entries).toEqual(['line:when is the deploy?']);
    expect(appendSlackMock).toHaveBeenCalledTimes(1);
    expect(meta.home?.seen_ts).toEqual(['100.000100']);
    // The mark is flushed, not debounced: a crash must not leave a message delivered and unmarked.
    expect(saves()).toBe(1);
    // Taking a message in links nothing: the next reply still goes to the stream.
    expect(meta.channels).toEqual({});
    expect(meta.default_channel).toBeNull();
  });

  // Slack redelivers an event it did not see acknowledged in time. A second answer to the same message in a shared stream is worse than in a thread, where it at least stays next to the first.
  it('takes a redelivered message in once', async () => {
    const meta = homeMetadata();
    const { task } = newTask(meta);
    const thread = streamThread('100.000100');

    await task.appendStreamMessage(thread);
    const again = await task.appendStreamMessage(thread);

    expect(again).toEqual([]);
    expect(appendSlackMock).toHaveBeenCalledTimes(1);
    expect(meta.home?.seen_ts).toEqual(['100.000100']);
  });

  // Why the mark is a list and not a high-water timestamp: Slack does not promise delivery order, and a watermark would silently drop the earlier of two messages that arrive reversed.
  it('still takes an earlier message that arrives after a later one', async () => {
    const meta = homeMetadata();
    const { task } = newTask(meta);

    await task.appendStreamMessage(streamThread('200.000100', 'second thought'));
    const earlier = await task.appendStreamMessage(streamThread('100.000100', 'first thought'));

    expect(earlier).toEqual(['line:first thought']);
    expect(meta.home?.seen_ts).toEqual(['200.000100', '100.000100']);
  });

  it('writes only the current message when the fetched thread holds more', async () => {
    const { task } = newTask(homeMetadata());
    const thread: SlackThread = {
      ...streamThread('100.000100', 'the request'),
      // A top-level message that someone has since replied under: the replies belong to that thread, not to the stream.
      messages: [message('100.000100', 'the request'), message('100.000200', 'a reply under it')],
    };

    const entries = await task.appendStreamMessage(thread);

    expect(entries).toEqual(['line:the request']);
    expect(appendSlackMock).toHaveBeenCalledTimes(1);
  });

  it('returns nothing when the fetched thread does not hold the current message', async () => {
    const meta = homeMetadata();
    const { task } = newTask(meta);
    const thread: SlackThread = { ...streamThread('100.000100'), currentMessageTs: '999.000100' };

    expect(await task.appendStreamMessage(thread)).toEqual([]);
    expect(appendSlackMock).not.toHaveBeenCalled();
    expect(meta.home?.seen_ts).toEqual([]);
  });

  it('forgets the oldest marks past its bound, and keeps the newest', async () => {
    const seen = Array.from({ length: 50 }, (_, i) => `${100 + i}.000100`);
    const meta = homeMetadata({ home: { seen_ts: seen } });
    const { task } = newTask(meta);

    await task.appendStreamMessage(streamThread('900.000100'));

    expect(meta.home?.seen_ts).toHaveLength(50);
    expect(meta.home?.seen_ts.at(-1)).toBe('900.000100');
    expect(meta.home?.seen_ts).not.toContain('100.000100');
    expect(meta.home?.seen_ts).toContain('101.000100');
  });

  it('refuses a message from a conversation other than its own', async () => {
    const meta = homeMetadata();
    const { task } = newTask(meta);

    await expect(
      task.appendStreamMessage(streamThread('100.000100', 'hello', 'C0OTHER001')),
    ).rejects.toThrow('different Slack destination');
    expect(appendSlackMock).not.toHaveBeenCalled();
    expect(meta.home?.seen_ts).toEqual([]);
  });

  it('is refused on a task that is not a home', async () => {
    const { task } = newTask(homeMetadata({ home: undefined }));

    await expect(task.appendStreamMessage(streamThread('100.000100'))).rejects.toThrow(
      'is not a home',
    );
  });
});

describe("a home's acknowledgment", () => {
  it('moves to the newest stream message, leaving one live per conversation', () => {
    const meta = homeMetadata();
    const { task } = newTask(meta);

    task.ackStreamMessage('100.000100');
    expect(removeReactionMock).not.toHaveBeenCalled();
    expect(meta.home?.ack_ts).toBe('100.000100');

    task.ackStreamMessage('200.000100');
    expect(removeReactionMock).toHaveBeenCalledTimes(1);
    expect(removeReactionMock).toHaveBeenCalledWith(CONVERSATION.channel_id, '100.000100', 'eyes');
    expect(meta.home?.ack_ts).toBe('200.000100');
  });

  it('is not removed when the same message is acknowledged again', () => {
    const { task } = newTask(homeMetadata());

    task.ackStreamMessage('100.000100');
    task.ackStreamMessage('100.000100');

    expect(removeReactionMock).not.toHaveBeenCalled();
  });

  // The home parks after every reply. An acknowledgment left on the last message would read as Archie still looking at it.
  it('is cleared when the home parks', () => {
    const meta = homeMetadata({ home: { seen_ts: [], ack_ts: '100.000100' } });
    const { task } = newTask(meta);

    (task as unknown as { clearAcks: () => void }).clearAcks();

    expect(removeReactionMock).toHaveBeenCalledExactlyOnceWith(
      CONVERSATION.channel_id,
      '100.000100',
      'eyes',
    );
    expect(meta.home?.ack_ts).toBeUndefined();
  });
});

describe("a home's reactions", () => {
  it('target its conversation when no channel is named', async () => {
    const { task } = newTask(homeMetadata());

    expect(await task.reactToMessage('100.000100', 'white_check_mark')).toBe(true);
    expect(addReactionMock).toHaveBeenCalledWith(
      CONVERSATION.channel_id,
      '100.000100',
      'white_check_mark',
    );

    expect(await task.unreactFromMessage('100.000100', 'white_check_mark')).toBe(true);
    expect(removeReactionMock).toHaveBeenCalledWith(
      CONVERSATION.channel_id,
      '100.000100',
      'white_check_mark',
    );
  });

  it('are dropped for a channel key the home is not linked to', async () => {
    const { task } = newTask(homeMetadata());

    expect(await task.reactToMessage('100.000100', 'eyes', 'slack:C0OTHER001:1.0')).toBe(false);
    expect(addReactionMock).not.toHaveBeenCalled();
  });

  it('still need a thread on a task that is not a home', async () => {
    const { task } = newTask(homeMetadata({ home: undefined }));

    expect(await task.reactToMessage('100.000100', 'eyes')).toBe(false);
    expect(addReactionMock).not.toHaveBeenCalled();
  });
});

describe('a gated tool call from a home', () => {
  // An approval card lives in a thread and its click is resolved against the task that owns the thread. Parking a home on a card nobody can see would stop it answering its conversation for an hour.
  it('is unavailable, and neither posts a card nor holds the approval slot', async () => {
    const meta = homeMetadata();
    const { task, saves } = newTask(meta);

    const outcome = await task.requestToolApproval('pm-agent', {
      digest: 'd1'.padEnd(16, '0'),
      server: 'tramline',
      tool: 'retry_workflow_run',
      summary: 'Re-run this failed CI build',
      heading: 'Re-run this failed CI build',
    });

    expect(outcome).toBe('unavailable');
    expect(meta.pending_tool_approval).toBeUndefined();
    expect(interactiveMock).not.toHaveBeenCalled();
    expect(saves()).toBe(0);
  });
});
