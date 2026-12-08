/**
 * Trigger Store
 *
 * File-based persistence for triggers — one JSON file per trigger under
 * TRIGGERS_DIR. Mirrors the task persistence helpers (src/tasks/persistence.ts)
 * in spirit: simple load/save/list/delete over a flat directory.
 *
 * The trigger scheduler (trigger-scheduler.ts) holds the in-memory index; this
 * module is the durable source of truth.
 */

import { mkdir, readFile, writeFile, readdir, unlink, rm, rename } from 'fs/promises';
import { existsSync } from 'fs';
import { resolve, sep } from 'path';
import type { Trigger } from '../types/trigger.js';
import { TRIGGERS_DIR, TRIGGERS_DATA_DIR } from './workdir.js';
import { logger } from './logger.js';
import { createKeyedLock } from './keyed-lock.js';

// Serializes the pending lifecycle (approve, edit, withdraw, delete), edits to live triggers
// and an event fire's writes, per trigger id. Not reentrant: nothing inside a locked section
// may call another locked function. The scheduler tick's writes are NOT covered.
const triggerLock = createKeyedLock();

/**
 * Generate a unique trigger ID.
 * Format: trg-YYYYMMDD-HHMM-xxxxxx (mirrors generateTaskId).
 */
export function generateTriggerId(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  const hours = String(now.getHours()).padStart(2, '0');
  const minutes = String(now.getMinutes()).padStart(2, '0');
  const random = Math.random().toString(36).substring(2, 8);
  return `trg-${year}${month}${day}-${hours}${minutes}-${random}`;
}

/**
 * Trigger ids are always minted by `generateTriggerId` as
 * `trg-<digits>-<digits>-<alnum>`. Validate any caller-supplied id — a PM tool
 * arg, the `/triggers/:id` route param, an approval `ref`, a Slack button value
 * — against that shape before it reaches a filesystem path. The allowed charset
 * excludes `.` and the path separators, so a validated id cannot express path
 * traversal (`../…`). This is the single sanitiser guarding every store path.
 */
const TRIGGER_ID_RE = /^trg-[A-Za-z0-9-]+$/;

export function isValidTriggerId(id: string): boolean {
  return typeof id === 'string' && TRIGGER_ID_RE.test(id);
}

/**
 * Return the id ONLY if it matches the trigger-id shape, as the value read from
 * the regex match (not the raw input). Building a path from the matched value —
 * rather than the caller's string — is what breaks the path-injection taint
 * flow: the result is provably constrained to `[A-Za-z0-9-]`, so it can carry
 * no `.` or separator and cannot express traversal. Returns null on no match.
 */
function matchedTriggerId(id: string): string | null {
  if (typeof id !== 'string') return null;
  const m = TRIGGER_ID_RE.exec(id);
  return m ? m[0] : null;
}

/**
 * Path to a trigger's JSON file. Throws on any id that would escape
 * TRIGGERS_DIR. Two guards: the id-shape check above, and — the canonical
 * path-injection remediation — resolving the candidate path and requiring it to
 * stay within the resolved base directory (`startsWith(base + sep)`), so the
 * returned path handed to `readFile`/`unlink`/`writeFile` is provably contained.
 */
export function getTriggerPath(id: string): string {
  const safeId = matchedTriggerId(id);
  if (safeId === null) {
    throw new Error(`Invalid trigger id: ${JSON.stringify(id)}`);
  }
  // Build from `safeId` (the regex-matched value), and additionally require the
  // resolved path to sit directly inside TRIGGERS_DIR — belt-and-suspenders
  // containment on top of the shape barrier.
  const base = resolve(TRIGGERS_DIR);
  const full = resolve(base, `${safeId}.json`);
  if (!full.startsWith(base + sep)) {
    throw new Error(`Invalid trigger id: ${JSON.stringify(id)}`);
  }
  return full;
}

/**
 * Path to a trigger's persistent data directory. Same two guards as {@link getTriggerPath},
 * because this path is handed to `mkdir`/`rm` and to a sandbox grant; no `.json` suffix.
 */
export function getTriggerDataPath(id: string): string {
  const safeId = matchedTriggerId(id);
  if (safeId === null) {
    throw new Error(`Invalid trigger id: ${JSON.stringify(id)}`);
  }
  const base = resolve(TRIGGERS_DATA_DIR);
  const full = resolve(base, safeId);
  if (!full.startsWith(base + sep)) {
    throw new Error(`Invalid trigger id: ${JSON.stringify(id)}`);
  }
  return full;
}

/**
 * Ensure a trigger's persistent data directory exists, and return its path. Returns null
 * when the trigger's record is gone, having created nothing — a task outlives the fire
 * that created it, so without that check the next spawn would recreate the directory
 * after {@link deleteTrigger} removed it, and nothing scans for orphans.
 *
 * `existsSync` on the record rather than {@link loadTrigger}: `loadTrigger` also returns
 * null on a `JSON.parse` failure, and `saveTrigger` truncates before writing, so a spawn
 * reading mid-write would deny a live trigger its directory. Left empty on purpose;
 * conventions live in the `trigger-task` skill.
 */
export async function ensureTriggerDataDir(id: string): Promise<string | null> {
  if (!isValidTriggerId(id) || !existsSync(getTriggerPath(id))) return null;
  const path = getTriggerDataPath(id);
  await mkdir(path, { recursive: true });
  return path;
}

/**
 * Remove a trigger's persistent data directory and everything inside it. Silent on a
 * malformed id, matching {@link deleteTrigger}; `force: true` because a trigger that
 * never fired never got a directory.
 *
 * A real filesystem refusal propagates. Swallowing it was tried and reverted: it made
 * every caller report a deletion that had not happened, while the record was already
 * unlinked — leaving the notes both unreachable and unremovable.
 */
export async function removeTriggerDataDir(id: string): Promise<void> {
  if (!isValidTriggerId(id)) return; // malformed id → nothing to delete
  await rm(getTriggerDataPath(id), { recursive: true, force: true });
}

/** Ensure the triggers directory exists. */
async function ensureTriggersDir(): Promise<void> {
  if (!existsSync(TRIGGERS_DIR)) {
    await mkdir(TRIGGERS_DIR, { recursive: true });
  }
}

// Temp file + rename so a reader never sees a torn record (loadTrigger reports one as
// missing). The temp name must not end in `.json`, or listTriggers reads an orphan as a trigger.
export async function saveTrigger(trigger: Trigger): Promise<void> {
  await ensureTriggersDir();
  const target = getTriggerPath(trigger.id);
  const tmp = `${target}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  await writeFile(tmp, JSON.stringify(trigger, null, 2));
  await rename(tmp, target);
}

/** Load a trigger by ID. Returns null if missing or unparseable. */
export async function loadTrigger(id: string): Promise<Trigger | null> {
  if (!isValidTriggerId(id)) return null; // malformed id → treat as "not found"
  const path = getTriggerPath(id);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(await readFile(path, 'utf-8')) as Trigger;
  } catch (err) {
    logger.warn('trigger-store', `Failed to parse trigger ${id}: ${err}`);
    return null;
  }
}

/** Whether a trigger's record is on disk, readable or not: a record that cannot be read is not a trigger that is gone. */
export function triggerExists(id: string): boolean {
  return isValidTriggerId(id) && existsSync(getTriggerPath(id));
}

/** List all triggers on disk (any status). */
export async function listTriggers(): Promise<Trigger[]> {
  await ensureTriggersDir();
  const entries = await readdir(TRIGGERS_DIR, { withFileTypes: true });
  const triggers: Trigger[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const trigger = await loadTrigger(entry.name.replace(/\.json$/, ''));
    if (trigger) triggers.push(trigger);
  }
  return triggers;
}

/** Delete a trigger's file and its persistent data directory. No-op if already gone. */
/** Caller must hold the trigger's lock. */
async function removeTriggerRecord(id: string): Promise<void> {
  const path = getTriggerPath(id);
  if (existsSync(path)) {
    await unlink(path);
  }
  // Every deletion entry point funnels through here, so no caller has to change.
  await removeTriggerDataDir(id);
}

export async function deleteTrigger(id: string): Promise<void> {
  if (!isValidTriggerId(id)) return; // malformed id → nothing to delete
  await triggerLock(id, () => removeTriggerRecord(id));
}

// The pending check must happen inside the lock: checking outside let the unlink queue
// behind a concurrent approval, leaving an indexed trigger with no record.
export async function withdrawPendingTrigger(id: string): Promise<PendingWithdrawal> {
  if (!isValidTriggerId(id)) return { outcome: 'gone' };
  return triggerLock(id, async () => {
    const trigger = await loadTrigger(id);
    if (!trigger) return { outcome: 'gone' } as const;
    if (trigger.status !== 'pending')
      return { outcome: 'resolved', status: trigger.status } as const;
    await removeTriggerRecord(id);
    return { outcome: 'withdrawn' } as const;
  });
}

/**
 * Flip a proposed (`pending`) trigger to `enabled` and record the approver.
 * Returns the updated trigger, or null when it doesn't exist or isn't pending.
 * The caller is responsible for indexing it into the scheduler (which computes
 * the first `next_run_at` for schedule conditions).
 *
 * `finalize` sees the record as it is inside the lock and may change it. Returning false
 * leaves the proposal pending and unchanged; it must be synchronous.
 */
export async function enableProposedTrigger(
  id: string,
  approverId: string,
  finalize?: (trigger: Trigger) => boolean,
): Promise<Trigger | null> {
  return triggerLock(id, async () => {
    const trigger = await loadTrigger(id);
    if (!trigger || trigger.status !== 'pending') return null;
    if (finalize && !finalize(trigger)) return null;
    trigger.status = 'enabled';
    trigger.approved_by = approverId;
    await saveTrigger(trigger);
    return trigger;
  });
}

export type PendingWithdrawal =
  | { outcome: 'withdrawn' }
  | { outcome: 'resolved'; status: Trigger['status'] }
  | { outcome: 'gone' };

export type PendingUpdate =
  | { outcome: 'updated'; trigger: Trigger }
  | { outcome: 'resolved'; status: Trigger['status'] }
  | { outcome: 'gone' };

export type LiveUpdate<Refusal extends string> =
  | { outcome: 'updated'; trigger: Trigger }
  | { outcome: 'refused'; reason: Refusal }
  | { outcome: 'gone' };

/**
 * Changes an approved trigger by re-reading its record inside the lock, so a concurrent writer's change is kept.
 * Returns null when the record is gone or still pending. `mutate` must be synchronous.
 */
export async function updateLiveTrigger(
  id: string,
  mutate: (trigger: Trigger) => void,
): Promise<Trigger | null> {
  const update = await updateLiveTriggerUnless(id, (trigger) => {
    mutate(trigger);
    return undefined;
  });
  return update.outcome === 'updated' ? update.trigger : null;
}

/** {@link updateLiveTrigger} for a change that depends on what the record holds: when `mutate` returns why it does not apply, nothing is written. */
export async function updateLiveTriggerUnless<Refusal extends string>(
  id: string,
  mutate: (trigger: Trigger) => Refusal | undefined,
): Promise<LiveUpdate<Refusal>> {
  if (!isValidTriggerId(id)) return { outcome: 'gone' };
  return triggerLock(id, async () => {
    const trigger = await loadTrigger(id);
    if (!trigger || trigger.status === 'pending') return { outcome: 'gone' } as const;
    const reason = mutate(trigger);
    if (reason !== undefined) return { outcome: 'refused', reason } as const;
    await saveTrigger(trigger);
    return { outcome: 'updated', trigger } as const;
  });
}

// `mutate` must be synchronous: nothing but the store may be awaited inside the lock.
export async function updatePendingTrigger(
  id: string,
  mutate: (trigger: Trigger) => void,
): Promise<PendingUpdate> {
  return triggerLock(id, async () => {
    const trigger = await loadTrigger(id);
    if (!trigger) return { outcome: 'gone' } as const;
    if (trigger.status !== 'pending')
      return { outcome: 'resolved', status: trigger.status } as const;
    mutate(trigger);
    trigger.updated_at = new Date().toISOString();
    await saveTrigger(trigger);
    return { outcome: 'updated', trigger } as const;
  });
}
