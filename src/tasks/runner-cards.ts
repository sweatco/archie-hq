/**
 * Live Orchard run cards: one self-editing card per runner lease in the task's thread.
 *
 * While a task is active its watcher polls the orchard-runner status file in the task's `shared/` folder. A run that starts gets a card at once; the card is edited in place as stages advance (at most every EDIT_INTERVAL_MS, plus once at the end), and the final state is written when the run ends. When the task stops, the watcher keeps going for a short wind-down so the VM release that follows task completion still lands, then marks any unfinished card as no longer live. The card is channel-agnostic: a `runner_card` event feeds the CLI, and the task delivers it to Slack.
 */

import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { slackErrorCode } from '../connectors/slack/api-errors.js';
import { emitEvent } from '../system/event-bus.js';
import { logger } from '../system/logger.js';
import {
  formatRunnerCard,
  isRunFinished,
  RUNNER_STATUS_FILE,
  runnerStatusSchema,
  type RunnerCardData,
  type RunnerRun,
  type RunnerStatus,
} from '../system/runner-status.js';
import type { RunnerCardState } from '../types/task.js';
import type { SlackMessageRef } from '../types/trigger.js';
import { getSharedPath } from './persistence.js';

/** Default on; set ARCHIE_RUNNER_CARDS=false to turn the cards off. */
export function isRunnerCardsEnabled(): boolean {
  return process.env.ARCHIE_RUNNER_CARDS !== 'false';
}

const POLL_MS = 5_000;
// chat.update is rate-limited per workspace; a card's text changes only a couple of times a minute anyway.
const EDIT_INTERVAL_MS = 20_000;
// Long enough for the orchard reaper to release a completed task's VM.
const WIND_DOWN_MS = 180_000;
const STATUS_FILE_MAX_BYTES = 256 * 1024;
// The runner reports at most five runs; more new ones in one activation means the file is not the runner's.
const NEW_CARDS_PER_ACTIVATION = 5;
// A card whose post, or final edit, keeps failing is given up rather than retried until the task stops.
const DELIVERY_ATTEMPTS = 5;
/** Slack errors after which a card can never be edited again. */
const CARD_GONE = new Set([
  'message_not_found',
  'channel_not_found',
  'is_archived',
  'cant_update_message',
]);

/** What the watcher needs from its task: stored card refs and Slack delivery. */
export interface RunnerCardHost {
  readonly taskId: string;
  runnerCard(leaseId: string): RunnerCardState | undefined;
  recordRunnerCard(leaseId: string, card: RunnerCardState): Promise<void>;
  /** Posts into the task's thread; undefined when the task has no Slack thread to post in. */
  postRunnerCard(card: RunnerCardData): Promise<SlackMessageRef | undefined>;
  updateRunnerCard(ref: SlackMessageRef, card: RunnerCardData): Promise<void>;
}

type CachedStatus = { key: string; status: RunnerStatus | null };

class RunnerCardWatcher {
  private timer?: ReturnType<typeof setInterval>;
  private inFlight?: Promise<void>;
  private watchingSince = Date.now();
  private windDownUntil?: number;
  private cached?: CachedStatus;
  private posted = 0;
  /** Per lease: the last text delivered (headline and rows), when, and how many attempts failed since. */
  private readonly delivered = new Map<string, { text: string; at: number; failures?: number }>();
  /** Cards finished in this process, whether or not the host could persist that. */
  private readonly finished = new Set<string>();
  /** Cards posted or edited by this watcher, so a `Task` instance that has not loaded them yet cannot post again. */
  private readonly cards = new Map<string, RunnerCardState>();
  /** The last run seen for each card, so a card can be closed after its run left the file. */
  private readonly runs = new Map<string, RunnerRun>();

  constructor(
    private host: RunnerCardHost,
    private readonly onDispose: () => void,
  ) {}

  attach(host: RunnerCardHost): void {
    this.host = host;
    this.windDownUntil = undefined;
    this.watchingSince = Date.now();
    this.posted = 0;
    this.timer ??= setInterval(() => this.poll(), POLL_MS);
    this.timer.unref();
    this.poll();
  }

  windDown(): void {
    this.windDownUntil ??= Date.now() + WIND_DOWN_MS;
    this.poll();
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.onDispose();
  }

  /** Starts a pass unless one is in flight. A failed pass is logged and retried on the next poll. */
  poll(): void {
    this.inFlight ??= this.pass()
      .catch((error: unknown) =>
        logger.warn('runner-card', `Run card pass failed for ${this.host.taskId}`, error),
      )
      .finally(() => {
        this.inFlight = undefined;
      });
  }

  /** Resolves once the pass in flight, if any, is done. */
  settled(): Promise<void> {
    return this.inFlight ?? Promise.resolve();
  }

  private async pass(): Promise<void> {
    const status = await this.readStatus();
    const now = Date.now();
    let open = 0;
    for (const run of status?.runs ?? []) {
      const stored = this.stored(run.leaseId);
      if (stored?.final || this.finished.has(run.leaseId)) continue;
      // Checked per run: the task may stop while an earlier card of this pass is being delivered.
      if (stored) await this.refresh(run, stored, now);
      else if (this.windDownUntil === undefined && this.isNew(run, now)) await this.post(run, now);
      if (this.stored(run.leaseId)) this.runs.set(run.leaseId, run);
      if (this.stored(run.leaseId) && !this.finished.has(run.leaseId)) open++;
    }
    if (this.windDownUntil !== undefined && (open === 0 || now >= this.windDownUntil)) {
      await this.close(now);
      // The task may have been reopened while the last edits were in flight.
      if (this.windDownUntil !== undefined) this.dispose();
    }
  }

  private stored(leaseId: string): RunnerCardState | undefined {
    return this.host.runnerCard(leaseId) ?? this.cards.get(leaseId);
  }

  private async record(leaseId: string, card: RunnerCardState): Promise<void> {
    this.cards.set(leaseId, card);
    await this.host.recordRunnerCard(leaseId, card);
  }

  /** A run gets a card while it runs, or if it ended after this activation began. */
  private isNew(run: RunnerRun, now: number): boolean {
    const attempt = this.delivered.get(run.leaseId);
    if (attempt && now - attempt.at < EDIT_INTERVAL_MS) return false;
    if (this.posted >= NEW_CARDS_PER_ACTIVATION) return false;
    if (!isRunFinished(run)) return true;
    return (
      run.finishedAt !== undefined && Date.parse(run.finishedAt) >= this.watchingSince - POLL_MS
    );
  }

  private async post(run: RunnerRun, now: number): Promise<void> {
    const card = cardFor(run, now, false);
    const final = isRunFinished(run);
    try {
      const slack = await this.host.postRunnerCard(card);
      this.posted++;
      await this.record(run.leaseId, { final, ...(slack ? { slack } : {}) });
      emitEvent('runner_card', this.host.taskId, { action: 'post', cardId: run.leaseId, ...card });
      this.delivered.set(run.leaseId, { text: cardText(card), at: now });
      if (final) this.finished.add(run.leaseId);
    } catch (error) {
      logger.warn('runner-card', `Failed to post run card for ${this.host.taskId}`, error);
      const failures = (this.delivered.get(run.leaseId)?.failures ?? 0) + 1;
      this.delivered.set(run.leaseId, { text: '', at: now, failures });
      if (failures >= DELIVERY_ATTEMPTS || CARD_GONE.has(slackErrorCode(error) ?? ''))
        this.finished.add(run.leaseId);
    }
  }

  private async refresh(run: RunnerRun, stored: RunnerCardState, now: number): Promise<void> {
    const card = cardFor(run, now, false);
    const final = isRunFinished(run);
    const text = cardText(card);
    const last = this.delivered.get(run.leaseId);
    if (last?.text !== text) {
      if (last && now - last.at < EDIT_INTERVAL_MS && (!final || last.failures)) return;
      try {
        if (stored.slack) await this.host.updateRunnerCard(stored.slack, card);
        emitEvent('runner_card', this.host.taskId, {
          action: 'update',
          cardId: run.leaseId,
          ...card,
        });
        this.delivered.set(run.leaseId, { text, at: now });
      } catch (error) {
        logger.warn('runner-card', `Failed to update run card for ${this.host.taskId}`, error);
        const failures = (last?.failures ?? 0) + 1;
        this.delivered.set(run.leaseId, { text: last?.text ?? '', at: now, failures });
        const gone = CARD_GONE.has(slackErrorCode(error) ?? '');
        if (!gone && !(final && failures >= DELIVERY_ATTEMPTS)) return;
        // The card was deleted or cannot be reached: stop editing it rather than retry for the rest of the task.
        this.finished.add(run.leaseId);
        await this.record(run.leaseId, { ...stored, final: true });
        return;
      }
    }
    if (!final) return;
    this.finished.add(run.leaseId);
    await this.record(run.leaseId, { ...stored, final: true });
  }

  /** The task stopped before these runs ended, or their runs left the file: say the card is no longer live. */
  private async close(now: number): Promise<void> {
    for (const run of this.runs.values()) {
      const stored = this.stored(run.leaseId);
      if (!stored || stored.final || this.finished.has(run.leaseId) || isRunFinished(run)) continue;
      const card = cardFor(run, now, true);
      // A reopened task must re-render this card even if its live text has not changed.
      this.delivered.delete(run.leaseId);
      try {
        if (stored.slack) await this.host.updateRunnerCard(stored.slack, card);
        emitEvent('runner_card', this.host.taskId, {
          action: 'update',
          cardId: run.leaseId,
          ...card,
        });
      } catch (error) {
        logger.warn('runner-card', `Failed to close run card for ${this.host.taskId}`, error);
      }
    }
  }

  /**
   * Reads the status file without following a link; the folder is agent-writable, so the file is parsed as untrusted and no part of it reaches the logs. A missing file is no run yet.
   */
  private async readStatus(): Promise<RunnerStatus | null> {
    const path = join(getSharedPath(this.host.taskId), RUNNER_STATUS_FILE);
    let handle: FileHandle;
    try {
      // Non-blocking, so a FIFO planted in its place cannot hold the open (and a thread-pool thread) forever.
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? 'unknown';
      if (code === 'ENOENT') return null;
      return this.reject(code === 'ELOOP' ? 'a symbolic link' : `unreadable (${code})`, code);
    }
    try {
      const info = await handle.stat();
      // The runner replaces the file atomically, so a new inode is a new status.
      const key = `${info.ino}:${info.mtimeMs}:${info.size}`;
      if (this.cached?.key === key) return this.cached.status;
      if (!info.isFile() || info.size > STATUS_FILE_MAX_BYTES)
        return this.reject('not a small regular file', key);
      // Read no more than the cap even if the file grows after the size check.
      const buffer = Buffer.alloc(STATUS_FILE_MAX_BYTES + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length > STATUS_FILE_MAX_BYTES) return this.reject('not a small regular file', key);
      let raw: unknown;
      try {
        raw = JSON.parse(buffer.toString('utf8', 0, length));
      } catch {
        return this.reject('not JSON', key);
      }
      const parsed = runnerStatusSchema.safeParse(raw);
      if (!parsed.success || parsed.data.workspaceId !== this.host.taskId)
        return this.reject('not a valid status for this task', key);
      this.cached = { key, status: parsed.data };
      return parsed.data;
    } finally {
      await handle.close();
    }
  }

  private reject(reason: string, key: string): null {
    if (this.cached?.key !== key)
      logger.warn(
        'runner-card',
        `Ignoring ${RUNNER_STATUS_FILE} for ${this.host.taskId}: ${reason}`,
      );
    this.cached = { key, status: null };
    return null;
  }
}

function cardFor(run: RunnerRun, now: number, closed: boolean): RunnerCardData {
  return { run, observedAt: new Date(now).toISOString(), closed };
}

/** What an edit would change; the "updated" time alone never triggers one. */
function cardText(card: RunnerCardData): string {
  const text = formatRunnerCard(card);
  return [text.headline, ...text.rows].join('\n');
}

/** One watcher per task, shared by every `Task` instance loaded for it. */
const watchers = new Map<string, RunnerCardWatcher>();

/** Start (or resume, cancelling a wind-down) the task's run cards. Called when the task activates. */
export function watchRunnerCards(host: RunnerCardHost): void {
  if (!isRunnerCardsEnabled()) return;
  let watcher = watchers.get(host.taskId);
  if (!watcher) {
    const created = new RunnerCardWatcher(host, () => {
      if (watchers.get(host.taskId) === created) watchers.delete(host.taskId);
    });
    watchers.set(host.taskId, created);
    watcher = created;
  }
  watcher.attach(host);
}

/** The task stopped: finish what is in flight, then stop watching. */
export function windDownRunnerCards(taskId: string): void {
  watchers.get(taskId)?.windDown();
}

/** Run a pass now and wait for it; the interval does the same every few seconds. */
export function pollRunnerCards(taskId: string): Promise<void> {
  const watcher = watchers.get(taskId);
  if (!watcher) return Promise.resolve();
  watcher.poll();
  return watcher.settled();
}

/** Stop watching at once, without a final edit. */
export function disposeRunnerCards(taskId: string): void {
  watchers.get(taskId)?.dispose();
}
