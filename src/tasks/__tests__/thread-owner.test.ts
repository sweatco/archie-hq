/** A thread's owner: the Archie bot addressed or posting last there, kept in Archie's own store (#382). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, rm, writeFile } from 'fs/promises';
import { join } from 'path';

vi.mock('../../system/workdir.js', async (importOriginal) => {
  const { tmpdir } = await import('os');
  const { join } = await import('path');
  return {
    ...(await importOriginal<typeof import('../../system/workdir.js')>()),
    SESSIONS_DIR: join(tmpdir(), `archie-thread-owner-${process.pid}-${Date.now()}`),
  };
});
vi.mock('../../system/logger.js', () => ({
  logger: { warn: vi.fn(), system: vi.fn(), error: vi.fn(), debug: vi.fn(), agentToSlack: vi.fn() },
}));
vi.mock('../../system/event-bus.js', () => ({ emitEvent: vi.fn(), onEvent: vi.fn() }));
vi.mock('../../agents/spawn.js', () => ({ spawnAgent: vi.fn() }));

import { Task } from '../task.js';
import { activeTasks } from '../active-tasks.js';
import { findThreadBots } from '../persistence.js';
import { SESSIONS_DIR } from '../../system/workdir.js';
import type { TaskMetadata } from '../../types/task.js';
import type { AgentDef } from '../../types/agent.js';

const TaskCtor = Task as unknown as new (
  taskId: string,
  metadata: TaskMetadata,
  pmDef: AgentDef,
) => Task;
const PM_DEF = { id: 'pm-agent', key: 'pm', role: 'PM', isPm: true } as AgentDef;
const CHANNEL = 'C0SHARED';
const THREAD = '1700000000.000100';
const KEY = `slack:${CHANNEL}:${THREAD}`;

function metadataOf(taskId: string, bot?: string, engagedAt?: number): TaskMetadata {
  return {
    task_id: taskId,
    ...(bot ? { bot } : {}),
    channels: {
      [KEY]: {
        type: 'slack',
        channel_id: CHANNEL,
        thread_id: THREAD,
        channel_name: 'shared',
        last_processed_ts: THREAD,
        ...(engagedAt === undefined ? {} : { engaged_at: engagedAt }),
      },
    },
    default_channel: KEY,
    memory_destination: { channel_id: CHANNEL },
    agent_sessions: {},
    repositories: [],
  } as unknown as TaskMetadata;
}

/** A task held in memory, as an active one is. */
function activeTask(taskId: string, bot?: string, engagedAt?: number): Task {
  const task = new TaskCtor(taskId, metadataOf(taskId, bot, engagedAt), PM_DEF);
  activeTasks.set(taskId, task);
  return task;
}

/** A task only on disk, as a stopped one is. */
async function storedTask(taskId: string, bot?: string, engagedAt?: number): Promise<void> {
  const dir = join(SESSIONS_DIR, taskId, 'shared');
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, 'metadata.json'),
    JSON.stringify(metadataOf(taskId, bot, engagedAt), null, 2),
  );
}

function slackEntry(task: Task) {
  const ch = task.metadata.channels[KEY];
  if (ch?.type !== 'slack') throw new Error('task is not on the thread');
  return ch;
}

beforeEach(async () => {
  vi.useFakeTimers();
  activeTasks.clear();
  await rm(SESSIONS_DIR, { recursive: true, force: true });
  await mkdir(SESSIONS_DIR, { recursive: true });
});
afterEach(() => {
  activeTasks.clear();
  vi.useRealTimers();
});

describe('the owner of a thread', () => {
  it('is the bot addressed there last', async () => {
    vi.setSystemTime(1_000);
    const master = activeTask('task-20261218-0001-master', 'master');
    master.noteEngaged(slackEntry(master));
    vi.setSystemTime(2_000);
    const eng = activeTask('task-20261218-0002-eng', 'engineering');
    eng.noteEngaged(slackEntry(eng));

    expect(await findThreadBots(THREAD)).toEqual({
      bots: ['master', 'engineering'],
      owner: 'engineering',
    });

    vi.setSystemTime(3_000);
    master.noteEngaged(slackEntry(master));
    expect((await findThreadBots(THREAD)).owner).toBe('master');
  });

  it('is the bot that posted there last', async () => {
    const master = activeTask('task-20261218-0003-master', 'master', 1_000);
    activeTask('task-20261218-0004-eng', 'engineering', 2_000);
    vi.setSystemTime(3_000);

    await master.postToUser('Here is the fix.', 'pm-agent', undefined, async () => '3.0');

    expect((await findThreadBots(THREAD)).owner).toBe('master');
  });

  it('counts a task without the value as oldest', async () => {
    await storedTask('task-20261218-0005-eng', 'engineering', 1_000);
    activeTask('task-20261218-0006-legacy');

    expect(await findThreadBots(THREAD)).toEqual({
      bots: ['master', 'engineering'],
      owner: 'engineering',
    });
  });

  it('is always that app when only one app has tasks there', async () => {
    expect(await findThreadBots(THREAD)).toEqual({ bots: [], owner: undefined });

    await storedTask('task-20261218-0007-old');
    activeTask('task-20261218-0008-new', 'master', 5_000);
    expect(await findThreadBots(THREAD)).toEqual({ bots: ['master'], owner: 'master' });
  });
});
