import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentDef } from '../../types/agent.js';
import type { TaskMetadata } from '../../types/task.js';
import type { RunnerCardData } from '../../system/runner-status.js';

const { postInteractiveToThread, updateMessage, persistRunnerCard } = vi.hoisted(() => ({
  postInteractiveToThread: vi.fn(),
  updateMessage: vi.fn(),
  persistRunnerCard: vi.fn(),
}));

vi.mock('../../connectors/slack/client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../connectors/slack/client.js')>()),
  postInteractiveToThread,
  updateMessage,
}));
vi.mock('../persistence.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../persistence.js')>()),
  persistRunnerCard,
}));
vi.mock('../../agents/spawn.js', () => ({ spawnAgent: vi.fn() }));
vi.mock('../../system/logger.js', () => ({
  logger: { warn: vi.fn(), system: vi.fn(), error: vi.fn(), debug: vi.fn(), agent: vi.fn() },
}));

import { Task } from '../task.js';

const TaskCtor = Task as unknown as new (
  taskId: string,
  metadata: TaskMetadata,
  pmDef: AgentDef,
) => Task;
const PM_DEF = { id: 'pm-agent', key: 'pm', role: 'PM', isPm: true } as AgentDef;
const CARD: RunnerCardData = {
  run: {
    leaseId: '11111111-1111-4111-8111-111111111111',
    profile: 'ios',
    state: 'active',
    startedAt: '2026-11-26T10:00:00.000Z',
    phases: [],
  },
  observedAt: '2026-11-26T10:00:05.000Z',
  closed: false,
};

function newTask(muted = false): Task {
  const task = new TaskCtor(
    'task-1',
    {
      task_id: 'task-1',
      channels: {
        'slack:C07CHANNEL:100.0': {
          type: 'slack',
          channel_id: 'C07CHANNEL',
          channel_name: 'dev',
          thread_id: '100.0',
          muted,
        },
      },
      default_channel: 'slack:C07CHANNEL:100.0',
      agent_sessions: {},
      repositories: [],
    } as unknown as TaskMetadata,
    PM_DEF,
  );
  (task as unknown as { save: (flush?: boolean) => Promise<void> }).save = vi
    .fn()
    .mockResolvedValue(undefined);
  (
    task as unknown as { prepareMemoryDelivery: (channelId: string) => Promise<void> }
  ).prepareMemoryDelivery = vi.fn().mockResolvedValue(undefined);
  return task;
}

describe('Orchard run card delivery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    postInteractiveToThread.mockResolvedValue('101.0');
  });

  it('posts into the task thread after the destination check and edits that message', async () => {
    const task = newTask();
    const ref = await task.postRunnerCard(CARD);
    expect(ref).toEqual({ channel_id: 'C07CHANNEL', ts: '101.0' });
    expect(postInteractiveToThread).toHaveBeenCalledWith(
      'C07CHANNEL',
      '100.0',
      expect.stringContaining('Orchard'),
      expect.any(Array),
    );
    expect(
      vi.mocked(task.prepareMemoryDelivery).mock.invocationCallOrder[0] ?? Infinity,
    ).toBeLessThan(postInteractiveToThread.mock.invocationCallOrder[0] ?? 0);

    await task.updateRunnerCard({ channel_id: 'C07CHANNEL', ts: '101.0' }, CARD);
    expect(updateMessage).toHaveBeenCalledWith(
      'C07CHANNEL',
      '101.0',
      expect.any(String),
      expect.any(Array),
    );
  });

  it('posts nothing into a muted thread', async () => {
    expect(await newTask(true).postRunnerCard(CARD)).toBeUndefined();
    expect(postInteractiveToThread).not.toHaveBeenCalled();
  });

  it('keeps the ten newest cards; a stopped instance writes only the card', async () => {
    const task = newTask();
    task.isActive = true;
    for (let i = 0; i < 12; i++) await task.recordRunnerCard(`lease-${i}`, { final: true });
    expect(Object.keys(task.metadata.runner_cards ?? {})).toEqual(
      Array.from({ length: 10 }, (_, i) => `lease-${i + 2}`),
    );
    expect(task.save).toHaveBeenCalledTimes(12);

    expect(persistRunnerCard).not.toHaveBeenCalled();

    task.isActive = false;
    await task.recordRunnerCard('lease-12', { final: false });
    expect(task.runnerCard('lease-12')).toEqual({ final: false });
    expect(task.save).toHaveBeenCalledTimes(12);
    expect(persistRunnerCard).toHaveBeenCalledWith('task-1', 'lease-12', { final: false });
  });
});
