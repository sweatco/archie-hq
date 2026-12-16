/** Task.handleTriggerApproval, called as the real prototype method on a minimal fake task. */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../persistence.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../persistence.js')>();
  return { ...actual, appendAgentFinding: vi.fn().mockResolvedValue(undefined) };
});

vi.mock('../../system/logger.js', () => ({
  logger: {
    system: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    slack: vi.fn(),
    agentAction: vi.fn(),
    agentFinding: vi.fn(),
    agentToSlack: vi.fn(),
  },
}));

vi.mock('../../system/event-bus.js', () => ({ emitEvent: vi.fn() }));

const { loadTrigger, deleteTrigger, enableProposedTrigger } = vi.hoisted(() => ({
  loadTrigger: vi.fn(),
  deleteTrigger: vi.fn().mockResolvedValue(undefined),
  enableProposedTrigger: vi.fn(),
}));
vi.mock('../../system/trigger-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../system/trigger-store.js')>();
  return { ...actual, loadTrigger, deleteTrigger, enableProposedTrigger };
});

const { indexTrigger, announceTriggerChange } = vi.hoisted(() => ({
  indexTrigger: vi.fn(),
  announceTriggerChange: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../system/trigger-scheduler.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../system/trigger-scheduler.js')>();
  return { ...actual, indexTrigger, announceTriggerChange };
});

import { Task } from '../task.js';
import { appendAgentFinding } from '../persistence.js';
import type { Trigger } from '../../types/trigger.js';

const TRIGGER_ID = 'trg-20260729-1056-capped';

function makeFakeTask() {
  return {
    taskId: 'task-1',
    metadata: { pending_trigger_id: TRIGGER_ID },
    debouncedSave: vi.fn(),
    prepareTriggerDelivery: vi.fn().mockResolvedValue(undefined),
  };
}

function pending(): Trigger {
  return {
    id: TRIGGER_ID,
    status: 'pending',
    created_by: 'U1',
    created_at: '2026-07-29T10:56:00.000Z',
    proposed_in_task: 'task-1',
    binding: { type: 'channel', channel_id: 'C1', channel_name: 'growth-operations' },
    conditions: [
      { type: 'schedule', tz: 'UTC', next_run_at: '2026-07-30T08:00:00.000Z', cron: '0 9 * * *' },
    ],
    action: { prompt: 'do it' },
  } as Trigger;
}

const approve = (task: ReturnType<typeof makeFakeTask>) =>
  Task.prototype.handleTriggerApproval.call(
    task as unknown as Task,
    { kind: 'slack_user', userId: 'U9' },
    TRIGGER_ID,
  );

beforeEach(() => {
  vi.clearAllMocks();
  deleteTrigger.mockResolvedValue(undefined);
  announceTriggerChange.mockResolvedValue(undefined);
});

describe('handleTriggerApproval', () => {
  it('keeps a proposal whose destination refused, with the reason in the knowledge log', async () => {
    loadTrigger.mockResolvedValue(pending());
    const task = makeFakeTask();
    task.prepareTriggerDelivery.mockRejectedValue(new Error('delivery blocked'));

    await expect(approve(task)).resolves.toEqual({ status: 'refused', reason: 'destination' });

    expect(deleteTrigger).not.toHaveBeenCalled();
    expect(enableProposedTrigger).not.toHaveBeenCalled();
    expect(indexTrigger).not.toHaveBeenCalled();
    expect(task.metadata.pending_trigger_id).toBe(TRIGGER_ID);
    expect(appendAgentFinding).toHaveBeenCalledOnce();
    expect(String(vi.mocked(appendAgentFinding).mock.calls[0][2])).toMatch(/delivery blocked/);
  });

  it('enables a pending proposal', async () => {
    const enabled = { ...pending(), status: 'enabled' as const };
    loadTrigger.mockResolvedValue(pending());
    enableProposedTrigger.mockResolvedValue(enabled);
    const task = makeFakeTask();

    await expect(approve(task)).resolves.toMatchObject({ status: 'approved', trigger: enabled });

    expect(indexTrigger).toHaveBeenCalledOnce();
    expect(announceTriggerChange).toHaveBeenCalledOnce();
    expect(task.metadata.pending_trigger_id).toBeUndefined();
  });

  it('does not enable a proposal that became an event routine after it was read', async () => {
    loadTrigger.mockResolvedValue(pending());
    enableProposedTrigger.mockResolvedValue(null);

    await approve(makeFakeTask());

    const [, , finalize] = enableProposedTrigger.mock.calls[0] as [
      string,
      string,
      (stored: Trigger) => boolean,
    ];
    expect(finalize(pending())).toBe(true);
    expect(
      finalize({ ...pending(), conditions: [{ type: 'incoming_event', input_id: 'inp-1' }] }),
    ).toBe(false);
  });
});
