import { execFileSync } from 'node:child_process';
import { mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunnerCardData, RunnerRun } from '../../system/runner-status.js';
import type { RunnerCardState } from '../../types/task.js';

const root = vi.hoisted(() => ({ dir: '' }));
const events = vi.hoisted(() => [] as Array<{ type: string; data: Record<string, unknown> }>);
const warnings = vi.hoisted(() => [] as string[]);

vi.mock('../persistence.js', () => ({
  getSharedPath: (taskId: string) => `${root.dir}/${taskId}/shared`,
}));
vi.mock('../../system/event-bus.js', () => ({
  emitEvent: (type: string, _taskId: string, data: Record<string, unknown>) =>
    events.push({ type, data }),
}));
vi.mock('../../system/logger.js', () => ({
  logger: { warn: (_component: string, message: string) => warnings.push(message) },
}));

import {
  disposeRunnerCards,
  pollRunnerCards,
  watchRunnerCards,
  windDownRunnerCards,
  type RunnerCardHost,
} from '../runner-cards.js';

const TASK = 'task-20261126-1000-cards';
const LEASE = '11111111-1111-4111-8111-111111111111';
const START = Date.parse('2026-11-26T10:00:00Z');
const at = (seconds: number) => new Date(START + seconds * 1000).toISOString();
let statusWrites = 0;

function run(phases: RunnerRun['phases'], extra: Partial<RunnerRun> = {}): RunnerRun {
  const running = phases.filter((p) => p.status === 'running').at(-1);
  return {
    leaseId: LEASE,
    profile: 'ios',
    state: 'active',
    startedAt: at(0),
    ...(running ? { current: { phase: running.phase, startedAt: running.startedAt } } : {}),
    phases,
    ...extra,
  };
}

function stage(name: string, start: number, end?: number): RunnerRun['phases'][number] {
  return {
    phase: name,
    status: end === undefined ? 'running' : 'succeeded',
    startedAt: at(start),
    ...(end === undefined ? {} : { finishedAt: at(end) }),
    durationMs: ((end ?? start) - start) * 1000,
    count: 1,
  };
}

const starting = () => run([stage('vm_start', 0)]);
const building = () => run([stage('vm_start', 0, 8), stage('build', 10)]);
const released = () =>
  run([stage('vm_start', 0, 8), stage('build', 10, 300), stage('release', 300, 302)], {
    state: 'released',
    finishedAt: at(302),
  });

/** Replaces the status file the way the runner does, so every write is a new inode. */
async function writeStatus(...runs: RunnerRun[]): Promise<void> {
  const shared = join(root.dir, TASK, 'shared');
  const body = {
    schema: 'orchard-runner-status',
    version: 1,
    workspaceId: TASK,
    updatedAt: new Date().toISOString(),
    terminal: false,
    runs,
  };
  const temporary = join(shared, `status-${statusWrites++}.tmp`);
  await writeFile(temporary, JSON.stringify(body));
  await rename(temporary, join(shared, 'runner-status.json'));
}

function fakeHost(options: { slack?: boolean; cards?: Record<string, RunnerCardState> } = {}) {
  const cards = options.cards ?? {};
  const posted: RunnerCardData[] = [];
  const updated: RunnerCardData[] = [];
  const host = {
    taskId: TASK,
    runnerCard: (leaseId: string) => cards[leaseId],
    recordRunnerCard: vi.fn(async (leaseId: string, card: RunnerCardState) => {
      cards[leaseId] = card;
    }),
    postRunnerCard: vi.fn(async (card: RunnerCardData) => {
      posted.push(card);
      return options.slack === false ? undefined : { channel_id: 'C1', ts: `${posted.length}.0` };
    }),
    updateRunnerCard: vi.fn(async (_ref: unknown, card: RunnerCardData) => {
      updated.push(card);
    }),
  } satisfies RunnerCardHost;
  return { host, cards, posted, updated };
}

async function pollAt(seconds: number): Promise<void> {
  vi.setSystemTime(START + seconds * 1000);
  await pollRunnerCards(TASK);
}

beforeEach(async () => {
  root.dir = join(tmpdir(), `runner-cards-${process.pid}-${Date.now()}`);
  await mkdir(join(root.dir, TASK, 'shared'), { recursive: true });
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(START);
});

afterEach(async () => {
  disposeRunnerCards(TASK);
  vi.useRealTimers();
  events.length = 0;
  warnings.length = 0;
  delete process.env.ARCHIE_RUNNER_CARDS;
  await rm(root.dir, { recursive: true, force: true });
});

describe('Orchard run cards', () => {
  it('posts one card as soon as a run starts and edits it in place at most every 20 seconds', async () => {
    const { host, cards, posted, updated } = fakeHost();
    await writeStatus(starting());
    watchRunnerCards(host);
    await pollRunnerCards(TASK);
    expect(posted).toHaveLength(1);
    expect(cards[LEASE]).toEqual({ final: false, slack: { channel_id: 'C1', ts: '1.0' } });
    expect(events.map((event) => [event.type, event.data.action, event.data.cardId])).toEqual([
      ['runner_card', 'post', LEASE],
    ]);

    await writeStatus(building());
    await pollAt(10);
    expect(updated).toHaveLength(0);
    await pollAt(21);
    expect(updated).toHaveLength(1);
    expect(updated[0]?.run.current?.phase).toBe('build');
    await pollAt(45);
    expect(updated).toHaveLength(1); // nothing visible changed
    await pollAt(90);
    expect(updated).toHaveLength(2); // "1m so far"
    expect(posted).toHaveLength(1);
  });

  it('writes the final state at once when the run ends and never edits it again', async () => {
    const { host, cards, updated } = fakeHost();
    await writeStatus(building());
    watchRunnerCards(host);
    await pollRunnerCards(TASK);
    await writeStatus(released());
    await pollAt(2);
    expect(updated.map((card) => card.run.state)).toEqual(['released']);
    expect(cards[LEASE]?.final).toBe(true);
    await pollAt(120);
    expect(updated).toHaveLength(1);
  });

  it('continues the stored card after a restart instead of posting a duplicate', async () => {
    const stored = { final: false, slack: { channel_id: 'C1', ts: '9.0' } };
    const { host, posted, updated } = fakeHost({ cards: { [LEASE]: stored } });
    await writeStatus(building());
    watchRunnerCards(host);
    await pollRunnerCards(TASK);
    expect(posted).toHaveLength(0);
    expect(host.updateRunnerCard).toHaveBeenCalledWith(stored.slack, updated[0]);
  });

  it('posts no card for a run that ended before the task became active', async () => {
    const { host, posted } = fakeHost();
    vi.setSystemTime(START + 3_600_000);
    await writeStatus(released());
    watchRunnerCards(host);
    await pollRunnerCards(TASK);
    expect(posted).toHaveLength(0);
  });

  it('keeps watching a stopped task until its VM is released, then stops', async () => {
    const { host, cards, updated } = fakeHost();
    await writeStatus(building());
    watchRunnerCards(host);
    await pollRunnerCards(TASK);
    windDownRunnerCards(TASK);
    await pollAt(30);
    await writeStatus(released());
    await pollAt(60);
    expect(updated.at(-1)?.run.state).toBe('released');
    expect(cards[LEASE]?.final).toBe(true);
    await writeStatus(building());
    await pollAt(120);
    expect(updated.at(-1)?.run.state).toBe('released'); // no longer watching
  });

  it('marks a card as no longer live when the wind-down runs out, and resumes it when the task reopens', async () => {
    const { host, cards, updated } = fakeHost();
    await writeStatus(building());
    watchRunnerCards(host);
    await pollRunnerCards(TASK);
    windDownRunnerCards(TASK);
    await pollAt(181);
    expect(updated.at(-1)?.closed).toBe(true);
    expect(cards[LEASE]?.final).toBe(false);

    watchRunnerCards(host);
    await pollRunnerCards(TASK);
    expect(updated.at(-1)?.closed).toBe(false);
  });

  it('feeds the CLI without Slack when the task has no thread', async () => {
    const { host, cards } = fakeHost({ slack: false });
    await writeStatus(building());
    watchRunnerCards(host);
    await pollRunnerCards(TASK);
    await writeStatus(released());
    await pollAt(5);
    expect(cards[LEASE]).toEqual({ final: true });
    expect(host.updateRunnerCard).not.toHaveBeenCalled();
    expect(events.map((event) => event.data.action)).toEqual(['post', 'update']);
  });

  it('stops editing a card someone deleted', async () => {
    const { host, cards } = fakeHost();
    host.updateRunnerCard.mockRejectedValue(
      Object.assign(new Error('gone'), { data: { error: 'message_not_found' } }),
    );
    await writeStatus(starting());
    watchRunnerCards(host);
    await pollRunnerCards(TASK);
    await writeStatus(building());
    await pollAt(25);
    expect(cards[LEASE]?.final).toBe(true);
    await pollAt(90);
    expect(host.updateRunnerCard).toHaveBeenCalledTimes(1);
  });

  it('ignores a linked, malformed or foreign status file without logging its content', async () => {
    const { host, posted } = fakeHost();
    const shared = join(root.dir, TASK, 'shared');
    await writeFile(join(root.dir, 'secret.json'), 'SECRET-CONTENT');
    await symlink(join(root.dir, 'secret.json'), join(shared, 'runner-status.json'));
    watchRunnerCards(host);
    await pollRunnerCards(TASK);
    await rm(join(shared, 'runner-status.json'));
    await writeFile(join(shared, 'runner-status.json'), 'SECRET-CONTENT{');
    await pollAt(5);
    await writeFile(
      join(shared, 'runner-status.json'),
      JSON.stringify({
        schema: 'orchard-runner-status',
        version: 1,
        workspaceId: 'task-20261126-1000-other',
        updatedAt: at(0),
        terminal: false,
        runs: [building()],
      }),
    );
    await pollAt(10);
    expect(posted).toHaveLength(0);
    expect(warnings).toHaveLength(3);
    expect(warnings.join('\n')).not.toContain('SECRET');
  });

  it('refuses a FIFO or an oversized file in place of the status file without waiting on it', async () => {
    const { host, posted } = fakeHost();
    const path = join(root.dir, TASK, 'shared', 'runner-status.json');
    execFileSync('mkfifo', [path]);
    watchRunnerCards(host);
    await pollRunnerCards(TASK);
    await rm(path);
    await writeFile(path, ' '.repeat(300 * 1024));
    await pollAt(5);
    expect(posted).toHaveLength(0);
    expect(warnings).toEqual([
      expect.stringContaining('not a small regular file'),
      expect.stringContaining('not a small regular file'),
    ]);
  });

  it('keeps a card posted while the task was stopping, so reopening it posts no second one', async () => {
    const first = fakeHost();
    let deliver: (() => void) | undefined;
    first.host.postRunnerCard.mockImplementationOnce(async (card: RunnerCardData) => {
      first.posted.push(card);
      await new Promise<void>((resolve) => (deliver = resolve));
      return { channel_id: 'C1', ts: '1.0' };
    });
    await writeStatus(building());
    watchRunnerCards(first.host);
    await vi.waitFor(() => expect(deliver).toBeDefined());
    windDownRunnerCards(TASK);
    deliver?.();
    await pollRunnerCards(TASK);
    expect(first.host.recordRunnerCard).toHaveBeenCalledTimes(1);

    const other = '22222222-2222-4222-8222-222222222222';
    await writeStatus(building(), { ...building(), leaseId: other });
    await pollAt(5);
    expect(first.posted).toHaveLength(1); // no new card once the task has stopped

    const reopened = fakeHost(); // loaded before the card reached the disk
    watchRunnerCards(reopened.host);
    await pollAt(10);
    expect(reopened.posted.map((card) => card.run.leaseId)).toEqual([other]);
  });

  it('posts at most five new cards in one activation', async () => {
    const { host, posted } = fakeHost();
    const runs = Array.from({ length: 7 }, (_, i) => ({
      ...building(),
      leaseId: `11111111-1111-4111-8111-${String(i).padStart(12, '0')}`,
    }));
    await writeStatus(...runs);
    watchRunnerCards(host);
    await pollRunnerCards(TASK);
    await pollAt(30);
    expect(posted).toHaveLength(5);
  });

  it('gives up on a card it cannot reach instead of retrying until the task stops', async () => {
    const { host, cards } = fakeHost();
    host.updateRunnerCard.mockRejectedValue(new Error('delivery blocked'));
    await writeStatus(building());
    watchRunnerCards(host);
    await pollRunnerCards(TASK);
    await writeStatus(released());
    for (const seconds of [2, 25, 50, 75, 100]) await pollAt(seconds);
    expect(cards[LEASE]?.final).toBe(true);
    await pollAt(130);
    expect(host.updateRunnerCard).toHaveBeenCalledTimes(5);

    const archived = fakeHost({ cards: {} });
    disposeRunnerCards(TASK);
    archived.host.updateRunnerCard.mockRejectedValue(
      Object.assign(new Error('archived'), { data: { error: 'is_archived' } }),
    );
    const next = '22222222-2222-4222-8222-222222222222';
    await writeStatus({ ...starting(), leaseId: next });
    watchRunnerCards(archived.host);
    await pollRunnerCards(TASK);
    await writeStatus({ ...building(), leaseId: next });
    await pollAt(160);
    expect(archived.cards[next]?.final).toBe(true);
  });

  it('closes a card whose run left the status file when the task stops', async () => {
    const { host, updated } = fakeHost();
    await writeStatus(building());
    watchRunnerCards(host);
    await pollRunnerCards(TASK);
    await rm(join(root.dir, TASK, 'shared', 'runner-status.json'));
    windDownRunnerCards(TASK);
    await pollAt(5);
    expect(updated.at(-1)).toMatchObject({ closed: true, run: { leaseId: LEASE } });
  });

  it('stays off when ARCHIE_RUNNER_CARDS is false', async () => {
    process.env.ARCHIE_RUNNER_CARDS = 'false';
    const { host, posted } = fakeHost();
    await writeStatus(building());
    watchRunnerCards(host);
    await pollRunnerCards(TASK);
    expect(posted).toHaveLength(0);
  });
});
