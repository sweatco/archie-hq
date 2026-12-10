import { describe, expect, it } from 'vitest';
import {
  formatRunnerCard,
  runnerStatusSchema,
  type RunnerCardData,
  type RunnerRun,
} from '../runner-status.js';

const START = Date.parse('2026-11-26T10:00:00Z');
const at = (seconds: number) => new Date(START + seconds * 1000).toISOString();

type Phase = RunnerRun['phases'][number];
function phase(name: string, start: number, end?: number, extra: Partial<Phase> = {}): Phase {
  return {
    phase: name,
    status: end === undefined ? 'running' : 'succeeded',
    startedAt: at(start),
    ...(end === undefined ? {} : { finishedAt: at(end) }),
    durationMs: ((end ?? start) - start) * 1000,
    count: 1,
    ...extra,
  };
}

/** The 2026-11-26 reference run while xcodebuild compiles. */
function liveRun(): RunnerRun {
  return {
    leaseId: '1a2b3c4d-1111-4111-8111-111111111111',
    profile: 'ios',
    repository: 'sweatco/sweatcoin-app',
    state: 'active',
    startedAt: at(0),
    current: { phase: 'build', startedAt: at(490) },
    phases: [
      phase('vm_start', 0, 8),
      phase('guest_ready', 8, 23),
      phase('sync', 30, 38),
      phase('dependencies', 40, 48),
      phase('setup', 50, 483, { durationMs: 431_000, count: 2 }),
      phase('build', 490, undefined, { typicalMs: 363_000 }),
    ],
  };
}

const card = (run: RunnerRun, seconds: number, closed = false): RunnerCardData => ({
  run,
  observedAt: at(seconds),
  closed,
});

describe('formatRunnerCard', () => {
  it('shows finished stages with durations and the current stage with its elapsed and typical time', () => {
    expect(formatRunnerCard(card(liveRun(), 700))).toEqual({
      headline: '⏳ Orchard run · Build · 11m elapsed',
      tone: 'live',
      rows: [
        '✓ VM start — 8s',
        '✓ VM ready — 15s',
        '✓ Source sync — 8s',
        '✓ Private dependencies — 8s',
        '✓ Setup — 7m 11s · 2 commands',
        '⏳ Build — 3m so far · usually ~6m',
      ],
      details: 'ios · sweatcoin-app · lease 1a2b3c4d',
    });
    expect(formatRunnerCard(card(liveRun(), 520)).rows.at(-1)).toBe(
      '⏳ Build — just started · usually ~6m',
    );
  });

  it('ends a released run as finished when a service was only stopped by the release', () => {
    const run: RunnerRun = {
      ...liveRun(),
      state: 'released',
      current: undefined,
      finishedAt: at(1452),
      phases: [
        ...liveRun().phases.slice(0, -1),
        phase('build', 490, 853),
        phase('launch', 860, 1450, { status: 'interrupted', reason: 'vm_released' }),
        phase('verify', 980, 1056),
        phase('release', 1448, 1452),
      ],
    };
    const text = formatRunnerCard(card(run, 1500));
    expect(text.headline).toBe('✓ Orchard run finished · 24m 12s');
    expect(text.tone).toBe('succeeded');
    expect(text.rows).toContain('■ Launch — stopped with the VM after 9m 50s');
  });

  it('reads a service the runner has not closed yet as stopped once the VM is released', () => {
    const run: RunnerRun = {
      ...liveRun(),
      state: 'released',
      current: undefined,
      finishedAt: at(1452),
      phases: [
        ...liveRun().phases.slice(0, -1),
        phase('build', 490, 853),
        phase('launch', 860, undefined, { durationMs: 590_000 }),
        phase('release', 1448, 1452),
      ],
    };
    const text = formatRunnerCard(card(run, 1453));
    expect(text.headline).toBe('✓ Orchard run finished · 24m 12s');
    expect(text.rows).toContain('■ Launch — stopped with the VM after 9m 50s');
  });

  it('names the stage a released run failed at, with its exit code', () => {
    const run: RunnerRun = {
      ...liveRun(),
      state: 'released',
      current: undefined,
      finishedAt: at(900),
      phases: [
        phase('build', 490, 853, { status: 'failed', exitCode: 65 }),
        phase('release', 895, 900),
      ],
    };
    const text = formatRunnerCard(card(run, 950));
    expect(text).toMatchObject({ headline: '✗ Orchard run failed at Build · 15m', tone: 'failed' });
    expect(text.rows[0]).toBe('✗ Build — failed after 6m 3s (exit 65)');
  });

  it('reports a VM that failed to start', () => {
    const run: RunnerRun = {
      ...liveRun(),
      state: 'failed',
      current: undefined,
      finishedAt: at(300),
      phases: [
        phase('vm_start', 0, 8),
        phase('guest_ready', 8, 300, { status: 'failed', reason: 'lease_failed' }),
      ],
    };
    expect(formatRunnerCard(card(run, 310)).headline).toBe('✗ Orchard run failed at VM ready · 5m');
  });

  it('shows an idle VM with a service still running, and a card whose live updates stopped', () => {
    const idle: RunnerRun = {
      ...liveRun(),
      current: undefined,
      phases: [phase('build', 490, 853), phase('launch', 860), phase('verify', 980, 1056)],
    };
    expect(formatRunnerCard(card(idle, 1200))).toMatchObject({
      headline: '⏸ Orchard VM ready · waiting for the next step · 20m elapsed',
      rows: ['✓ Build — 6m 3s', '⏳ Launch — still running in the background', '✓ Verify — 1m 16s'],
    });
    const closed = formatRunnerCard(card(liveRun(), 700, true));
    expect(closed).toMatchObject({
      headline: '■ Orchard run · live updates stopped',
      tone: 'stopped',
    });
    expect(closed.rows.at(-1)).toBe('■ Build — still running when updates stopped');
  });

  it('labels a stage this engine does not know yet from its name', () => {
    const run = { ...liveRun(), current: undefined, phases: [phase('warm_cache', 0, 5)] };
    expect(formatRunnerCard(card(run, 10)).rows).toEqual(['✓ warm cache — 5s']);
  });
});

describe('runnerStatusSchema', () => {
  const file = {
    schema: 'orchard-runner-status',
    version: 1,
    workspaceId: 'task-20261126-1000-abc',
    updatedAt: at(700),
    terminal: false,
    runs: [liveRun()],
  };

  it('accepts the runner contract and ignores fields it does not know', () => {
    const parsed = runnerStatusSchema.parse({ ...file, extra: true });
    expect(parsed.runs[0]?.phases).toHaveLength(6);
    expect(parsed).not.toHaveProperty('extra');
  });

  it('rejects another schema, a newer version and free text outside the allowed patterns', () => {
    expect(runnerStatusSchema.safeParse({ ...file, schema: 'other' }).success).toBe(false);
    expect(runnerStatusSchema.safeParse({ ...file, version: 2 }).success).toBe(false);
    const forged = { ...liveRun(), profile: '<https://evil.example|click>' };
    expect(runnerStatusSchema.safeParse({ ...file, runs: [forged] }).success).toBe(false);
  });
});
