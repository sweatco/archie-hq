import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Task } from '../../tasks/task.js';
import type { TaskMetadata } from '../../types/task.js';

const state = vi.hoisted(() => ({
  enabled: true,
  scope: 'public' as 'public' | 'user' | 'none',
  profile: '',
  observations: [] as string[],
  beforeWrite: undefined as undefined | (() => void),
  writeUser: vi.fn(),
  writeEntity: vi.fn(),
  rebuildIndex: vi.fn(),
  postInteractiveToThread: vi.fn(),
  pending: undefined as TaskMetadata['pending_memory_preference'],
}));

vi.mock('../paths.js', () => ({
  isMemoryReady: () => state.enabled,
  isMemoryToolsEnabled: () => state.enabled,
  isMemoryHumanUserId: (id: string) => /^U[A-Z0-9]{6,}$/.test(id),
  isValidEntitySlug: (slug: string) => /^[a-z0-9][a-z0-9-]*$/.test(slug),
}));
vi.mock('../../connectors/slack/client.js', () => ({
  classifySlackMemoryScope: async (_slack: unknown, channelId: string) =>
    state.scope === 'user'
      ? { kind: 'user', user_id: 'U07AUTHOR1' }
      : { kind: state.scope, channel_id: channelId },
  getUserInfo: async (_slack: unknown, id: string) => ({
    teamId: id === 'U07AUTHOR1' ? 'T1' : 'T2',
  }),
  isInternalMemoryUser: (user: { teamId: string }, homeTeamId: string | null) =>
    user.teamId === homeTeamId,
  postInteractiveToThread: (...args: unknown[]): unknown => state.postInteractiveToThread(...args),
}));
vi.mock('../lifecycle.js', () => ({
  enqueueMemoryWrite: async (write: () => Promise<unknown>) => {
    state.beforeWrite?.();
    state.beforeWrite = undefined;
    return write();
  },
}));
vi.mock('../store.js', () => ({
  readUser: async () => state.profile,
  applyUserUpdatesWithIdentity: async (
    _id: string,
    _name: string,
    updates: Array<{ content: string }>,
  ) => {
    state.writeUser(expectDefined(updates[0]).content);
    state.profile += `- ${expectDefined(updates[0]).content}\n`;
    return { appliedUpdates: updates, capExceeded: false };
  },
}));
vi.mock('../entities.js', () => ({
  listEntities: async () =>
    state.observations.length
      ? [
          {
            entity: 'payments',
            aliases: [],
            observations: state.observations.map((text) => ({ category: 'fact', text })),
          },
        ]
      : [],
  resolveEntity: (key: string, records: Array<{ entity: string }>) =>
    records.find((record) => record.entity === key) ?? null,
  applyEntityUpdate: async (
    update: { slug: string; observations?: Array<{ text: string }> },
    taskId: string,
  ) => {
    state.writeEntity(update, taskId);
    if (update.observations?.[0]) state.observations.push(update.observations[0].text);
    return { slug: update.slug, created: state.observations.length === 1, capExceeded: false };
  },
}));
vi.mock('../entity-index.js', () => ({ rebuildIndex: (): unknown => state.rebuildIndex() }));
vi.mock('../../tasks/persistence.js', () => ({
  loadMetadata: async () => ({ pending_memory_preference: state.pending }),
}));
vi.mock('../../system/logger.js', () => ({ logger: { warn: vi.fn() } }));

import { rememberFact, rememberPreference, resolvePreferenceApproval } from '../explicit.js';
import { setOpenInbox } from '../../incoming/access.js';
import { expectDefined } from '../../test-support/assertions.js';
import { fakeSlackRuntime } from '../../test-support/slack-runtime.js';

const TASK_SLACK = fakeSlackRuntime('master', { identity: { teamId: 'T1' } });

function task(channelId = 'C07PUBLIC1'): Task {
  const metadata = {
    task_id: 'task-explicit',
    memory_destination: { channel_id: channelId },
    memory_authors: { U07AUTHOR1: 'Author' },
    memory_message_authors: { '123.456': 'U07AUTHOR1' },
    channels: {
      [`slack:${channelId}:100.0`]: { type: 'slack', channel_id: channelId, thread_id: '100.0' },
    },
  } as unknown as TaskMetadata;
  return {
    taskId: 'task-explicit',
    metadata,
    save: vi.fn(async () => {
      state.pending = metadata.pending_memory_preference;
    }),
    prepareMemoryDelivery: vi.fn().mockResolvedValue(undefined),
    slack: TASK_SLACK,
  } as unknown as Task;
}

describe('explicit memory', () => {
  beforeEach(() => {
    state.enabled = true;
    state.scope = 'public';
    state.profile = '';
    state.observations = [];
    state.beforeWrite = undefined;
    state.writeUser.mockReset();
    state.writeEntity.mockReset();
    state.rebuildIndex.mockReset();
    state.postInteractiveToThread.mockReset();
    state.pending = undefined;
  });

  it('saves a public preference for its recorded author and treats a retry as unchanged', async () => {
    const current = task();
    const request = { content: 'Prefers short answers', source_message_ts: '123.456' };
    expect((await rememberPreference(current, request)).status).toBe('saved');
    expect((await rememberPreference(current, request)).status).toBe('unchanged');
    expect(state.writeUser).toHaveBeenCalledTimes(1);
    expect(
      (await rememberPreference(current, { ...request, source_message_ts: 'unknown' })).status,
    ).toBe('rejected');
  });

  it('requires the DM author to approve the exact pending preference', async () => {
    state.scope = 'user';
    const current = task('D07PRIVATE1');
    const pending = await rememberPreference(current, {
      content: 'Prefers short answers',
      source_message_ts: '123.456',
    });
    expect(pending.status).toBe('pending');
    expect(state.writeUser).not.toHaveBeenCalled();
    expect(current.prepareMemoryDelivery).toHaveBeenCalledWith('D07PRIVATE1');
    expect(state.postInteractiveToThread).toHaveBeenCalledWith(
      TASK_SLACK,
      'D07PRIVATE1',
      '100.0',
      'Approve sharing this preference across conversations?',
      expect.any(Array),
    );
    const id = expectDefined(current.metadata.pending_memory_preference).id;
    expect(
      (await resolvePreferenceApproval(current, id, 'U07OTHER22', 'D07PRIVATE1', true)).status,
    ).toBe('rejected');
    expect(state.writeUser).not.toHaveBeenCalled();
    expect(
      (await resolvePreferenceApproval(current, id, 'U07AUTHOR1', 'D07PRIVATE1', true)).status,
    ).toBe('saved');
    expect(current.metadata.pending_memory_preference).toBeUndefined();
    expect(state.writeUser).toHaveBeenCalledOnce();
  });

  it('rejects approval when the DM audience changes', async () => {
    state.scope = 'user';
    const current = task('D07PRIVATE1');
    await rememberPreference(current, {
      content: 'Prefers short answers',
      source_message_ts: '123.456',
    });
    const id = expectDefined(current.metadata.pending_memory_preference).id;
    state.scope = 'none';
    expect(
      (await resolvePreferenceApproval(current, id, 'U07AUTHOR1', 'D07PRIVATE1', true)).status,
    ).toBe('rejected');
    expect(state.writeUser).not.toHaveBeenCalled();
  });

  it('rejects a stale save after cancellation', async () => {
    state.scope = 'user';
    const cancelling = task('D07PRIVATE1');
    await rememberPreference(cancelling, {
      content: 'Prefers short answers',
      source_message_ts: '123.456',
    });
    const stale = task('D07PRIVATE1');
    stale.metadata.pending_memory_preference = {
      ...expectDefined(cancelling.metadata.pending_memory_preference),
    };
    const id = stale.metadata.pending_memory_preference.id;
    const [cancelled, saved] = await Promise.all([
      resolvePreferenceApproval(cancelling, id, 'U07AUTHOR1', 'D07PRIVATE1', false),
      resolvePreferenceApproval(stale, id, 'U07AUTHOR1', 'D07PRIVATE1', true),
    ]);
    expect(cancelled.status).toBe('cancelled');
    expect(saved.status).toBe('rejected');
    expect(state.writeUser).not.toHaveBeenCalled();
  });

  it('does not post an approval outside the task destination', async () => {
    state.scope = 'user';
    const current = task('D07PRIVATE1');
    vi.mocked(current.prepareMemoryDelivery).mockRejectedValueOnce(new Error('wrong destination'));
    await expect(
      rememberPreference(current, {
        content: 'Prefers short answers',
        source_message_ts: '123.456',
      }),
    ).rejects.toThrow('wrong destination');
    expect(state.postInteractiveToThread).not.toHaveBeenCalled();
    expect(current.metadata.pending_memory_preference).toBeUndefined();
  });

  it('writes a public fact once and declines private facts', async () => {
    const current = task();
    const request = {
      entity: 'payments',
      content: 'Uses idempotency keys',
      source_message_ts: '123.456',
      create: { type: 'service' as const, summary: 'Payment service' },
    };
    expect((await rememberFact(current, request)).status).toBe('saved');
    expect((await rememberFact(current, request)).status).toBe('unchanged');
    expect(state.writeEntity).toHaveBeenCalledTimes(2);
    expect(state.writeEntity).toHaveBeenLastCalledWith({ slug: 'payments' }, current.taskId);
    expect(state.observations).toEqual(['Uses idempotency keys']);
    expect(state.rebuildIndex).toHaveBeenCalledOnce();
    state.scope = 'user';
    expect((await rememberFact(task('D07PRIVATE1'), request)).status).toBe('rejected');
    expect(state.writeEntity).toHaveBeenCalledTimes(2);
  });

  it('writes nothing for a Task whose routine may no longer use the input that started it', async () => {
    const started = task();
    Object.assign(started.metadata, {
      triggered_by: 'trg-20261121-0900-notes1',
      triggered_start: { origin: 'hnd-1', input_id: 'inp-1', phase: 'ready', brief: '' },
    });
    const linked = { id: 'inp-1', state: 'enabled', routines: ['trg-20261121-0900-notes1'] };
    const fact = {
      entity: 'payments',
      content: 'Uses idempotency keys',
      source_message_ts: '123.456',
      create: { type: 'service' as const, summary: 'Payment service' },
    };
    const preference = { content: 'Prefers short answers', source_message_ts: '123.456' };

    setOpenInbox({ input: () => ({ ...linked, routines: [] }) as never });
    expect((await rememberFact(started, fact)).status).toBe('rejected');
    expect((await rememberPreference(started, preference)).status).toBe('rejected');
    expect(state.writeEntity).not.toHaveBeenCalled();
    expect(state.writeUser).not.toHaveBeenCalled();

    setOpenInbox({ input: () => linked as never });
    expect((await rememberFact(started, fact)).status).toBe('saved');
    setOpenInbox(null);
  });

  it('checks authorization again when a queued write runs', async () => {
    state.beforeWrite = () => {
      state.scope = 'none';
    };
    expect(
      (
        await rememberPreference(task(), {
          content: 'Prefers short answers',
          source_message_ts: '123.456',
        })
      ).status,
    ).toBe('rejected');
    expect(state.writeUser).not.toHaveBeenCalled();
  });

  it('does not write when memory is disabled', async () => {
    state.enabled = false;
    expect(
      (
        await rememberPreference(task(), {
          content: 'Prefers short answers',
          source_message_ts: '123.456',
        })
      ).status,
    ).toBe('rejected');
    expect(state.writeUser).not.toHaveBeenCalled();
  });

  it('expires an unapproved private preference without writing it', async () => {
    state.scope = 'user';
    const current = task('D07PRIVATE1');
    await rememberPreference(current, {
      content: 'Prefers short answers',
      source_message_ts: '123.456',
    });
    const pending = expectDefined(current.metadata.pending_memory_preference);
    pending.requested_at = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const outcome = await resolvePreferenceApproval(
      current,
      pending.id,
      'U07AUTHOR1',
      'D07PRIVATE1',
      true,
    );
    expect(outcome.status).toBe('expired');
    expect(current.metadata.pending_memory_preference).toBeUndefined();
    expect(state.writeUser).not.toHaveBeenCalled();
  });

  it('retains a pending preference when cancelling it fails to persist', async () => {
    state.scope = 'user';
    const current = task('D07PRIVATE1');
    await rememberPreference(current, {
      content: 'Prefers short answers',
      source_message_ts: '123.456',
    });
    const id = expectDefined(current.metadata.pending_memory_preference).id;
    vi.mocked(current.save).mockRejectedValueOnce(new Error('disk unavailable'));
    await expect(
      resolvePreferenceApproval(current, id, 'U07AUTHOR1', 'D07PRIVATE1', false),
    ).rejects.toThrow('disk unavailable');
    expect(current.metadata.pending_memory_preference?.id).toBe(id);
    expect(state.writeUser).not.toHaveBeenCalled();
  });
});
