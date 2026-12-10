/**
 * The orchard-runner live status contract and the text of the run card built from it.
 *
 * The orchard-runner MCP controller publishes `shared/runner-status.json` in a task's folder (documented in its README in archie-plugins). This module validates that file and turns one run into surface-agnostic card text, shared by the Slack block builder and the CLI so both read the same.
 */

import { z } from 'zod';

export const RUNNER_STATUS_FILE = 'runner-status.json';

const isoTime = z.iso.datetime();
const phaseName = z.string().regex(/^[a-z][a-z_]{0,31}$/);
const phaseStatus = z.enum([
  'running',
  'succeeded',
  'failed',
  'cancelled',
  'timed_out',
  'interrupted',
]);

const runnerPhaseSchema = z.object({
  phase: phaseName,
  status: phaseStatus,
  startedAt: isoTime,
  finishedAt: isoTime.optional(),
  durationMs: z.number().nonnegative(),
  count: z.number().int().positive(),
  exitCode: z.number().int().optional(),
  reason: phaseName.optional(),
  typicalMs: z.number().nonnegative().optional(),
});

/** One VM lease. Every free-text field is pattern-checked: the file sits in an agent-writable folder. */
export const runnerRunSchema = z.object({
  leaseId: z.uuid(),
  profile: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/),
  repository: z
    .string()
    .regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/)
    .optional(),
  state: z.enum(['active', 'released', 'failed']),
  startedAt: isoTime,
  finishedAt: isoTime.optional(),
  current: z.object({ phase: phaseName, startedAt: isoTime }).optional(),
  phases: z.array(runnerPhaseSchema).max(32),
});

export const runnerStatusSchema = z.object({
  schema: z.literal('orchard-runner-status'),
  version: z.literal(1),
  workspaceId: z.string(),
  updatedAt: isoTime,
  terminal: z.boolean(),
  runs: z.array(runnerRunSchema).max(16),
});

export type RunnerStatus = z.infer<typeof runnerStatusSchema>;
export type RunnerRun = z.infer<typeof runnerRunSchema>;
type RunnerPhase = RunnerRun['phases'][number];

/** What a `runner_card` event carries and every surface renders. */
export const runnerCardDataSchema = z.object({
  run: runnerRunSchema,
  /** The moment elapsed times are rendered for. */
  observedAt: isoTime,
  /** Live updates stopped (the task paused) before the run ended. */
  closed: z.boolean(),
});
export type RunnerCardData = z.infer<typeof runnerCardDataSchema>;

export interface RunnerCardText {
  headline: string;
  /** How the run stands, for surfaces that colour the headline. */
  tone: 'live' | 'succeeded' | 'failed' | 'stopped';
  rows: string[];
  details: string;
}

/** A run is over once its VM is gone or failed and nothing of it is still running. */
export function isRunFinished(run: RunnerRun): boolean {
  return run.state !== 'active' && !run.current;
}

const PHASE_LABELS: Record<string, string> = {
  vm_start: 'VM start',
  guest_ready: 'VM ready',
  sync: 'Source sync',
  dependencies: 'Private dependencies',
  setup: 'Setup',
  build: 'Build',
  launch: 'Launch',
  verify: 'Verify',
  command: 'Commands',
  collect: 'Collect results',
  release: 'Release VM',
};
const COMMAND_PHASES = new Set(['setup', 'build', 'launch', 'verify', 'command']);

function phaseLabel(phase: string): string {
  return PHASE_LABELS[phase] ?? phase.replace(/_/g, ' ');
}

/** `8s`, `7m 11s`, `1h 4m`. */
export function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${Math.max(seconds, ms > 0 ? 1 : 0)}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return seconds % 60 ? `${minutes}m ${seconds % 60}s` : `${minutes}m`;
  return minutes % 60
    ? `${Math.floor(minutes / 60)}h ${minutes % 60}m`
    : `${Math.floor(minutes / 60)}h`;
}

/** Whole minutes, so a live card's text changes only when a minute ticks over, not on every poll. */
function formatMinutes(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function formatSoFar(ms: number): string {
  return ms < 60_000 ? 'just started' : `${formatMinutes(ms)} so far`;
}

function formatTypical(ms: number): string {
  return ms < 120_000
    ? formatDuration(Math.round(ms / 10_000) * 10_000)
    : `${Math.round(ms / 60_000)}m`;
}

function isFailure(phase: RunnerPhase): boolean {
  if (phase.status === 'failed' || phase.status === 'timed_out') return true;
  // A long-lived service (Metro) stopped by the VM release is how a run normally ends.
  return phase.status === 'interrupted' && phase.reason !== 'vm_released';
}

function since(from: string, to: string): number {
  return Math.max(0, Date.parse(to) - Date.parse(from));
}

function phaseRow(phase: RunnerPhase, card: RunnerCardData): string {
  const label = phaseLabel(phase.phase);
  const took = formatDuration(phase.durationMs);
  const commands =
    phase.count > 1 && COMMAND_PHASES.has(phase.phase) ? ` · ${phase.count} commands` : '';
  switch (phase.status) {
    case 'running': {
      // The VM is gone; the runner has not closed this record yet.
      if (card.run.state !== 'active') return `■ ${label} — stopped with the VM after ${took}`;
      if (card.closed) return `■ ${label} — still running when updates stopped`;
      const current = card.run.current;
      // A service the run has moved on from, such as Metro under the UI checks.
      if (current?.phase !== phase.phase) return `⏳ ${label} — still running in the background`;
      const usually = phase.typicalMs ? ` · usually ~${formatTypical(phase.typicalMs)}` : '';
      return `⏳ ${label} — ${formatSoFar(since(current.startedAt, card.observedAt))}${usually}`;
    }
    case 'succeeded':
      return `✓ ${label} — ${took}${commands}`;
    case 'failed': {
      const exit = phase.exitCode !== undefined ? ` (exit ${phase.exitCode})` : '';
      return `✗ ${label} — failed after ${took}${exit}${commands}`;
    }
    case 'timed_out':
      return `✗ ${label} — timed out after ${took}`;
    case 'cancelled':
      return `■ ${label} — cancelled after ${took}`;
    case 'interrupted':
      return phase.reason === 'vm_released'
        ? `■ ${label} — stopped with the VM after ${took}`
        : `✗ ${label} — interrupted after ${took}`;
  }
}

function headline(card: RunnerCardData): Pick<RunnerCardText, 'headline' | 'tone'> {
  const { run } = card;
  const failed = run.phases.filter(isFailure).at(-1);
  if (isRunFinished(run)) {
    const total = formatDuration(since(run.startedAt, run.finishedAt ?? card.observedAt));
    if (failed)
      return {
        headline: `✗ Orchard run failed at ${phaseLabel(failed.phase)} · ${total}`,
        tone: 'failed',
      };
    if (run.state === 'failed')
      return { headline: `✗ Orchard VM failed · ${total}`, tone: 'failed' };
    return { headline: `✓ Orchard run finished · ${total}`, tone: 'succeeded' };
  }
  if (card.closed) return { headline: '■ Orchard run · live updates stopped', tone: 'stopped' };
  const runFor = since(run.startedAt, card.observedAt);
  const elapsed = runFor < 60_000 ? 'under 1m elapsed' : `${formatMinutes(runFor)} elapsed`;
  if (run.current)
    return {
      headline: `⏳ Orchard run · ${phaseLabel(run.current.phase)} · ${elapsed}`,
      tone: 'live',
    };
  return { headline: `⏸ Orchard VM ready · waiting for the next step · ${elapsed}`, tone: 'live' };
}

export function formatRunnerCard(card: RunnerCardData): RunnerCardText {
  const { run } = card;
  const repository = run.repository ? ` · ${run.repository.split('/').pop()}` : '';
  return {
    ...headline(card),
    rows: run.phases.map((phase) => phaseRow(phase, card)),
    details: `${run.profile}${repository} · lease ${run.leaseId.slice(0, 8)}`,
  };
}
