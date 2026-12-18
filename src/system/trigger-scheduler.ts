/**
 * Trigger Scheduler
 *
 * In-memory index of enabled triggers, backed by the trigger store on disk.
 * A 60s interval checks schedule conditions and fires due ones. Channel-message
 * triggers are fired by the Slack dispatch hook (see connectors/slack/events.ts),
 * which queries this module's index by channel.
 *
 * Mirrors reminder-scheduler.ts's index-and-tick pattern. The only genuinely new
 * piece is recurrence math, offloaded to `croner` (DST-correct, zero deps).
 */

import { Cron } from 'croner';
import type { Task } from '../tasks/task.js';
import { appendSlackMessage, generateTaskId } from '../tasks/persistence.js';
import type { SlackThread } from '../types/task.js';
import type { Trigger, TriggerBinding, TriggerCondition } from '../types/trigger.js';
import { describeCheck } from '../incoming/filter.js';
import type { PointerCheck } from '../incoming/types.js';
import { listTriggers, saveTrigger, deleteTrigger, updateLiveTrigger } from './trigger-store.js';
import { AGENT_PROMPTS } from '../agents/prompts.js';
import { emitEvent } from './event-bus.js';
import { logger } from './logger.js';
import { isAppAuthorId } from './trigger-match.js';
import {
  postSlackMessage,
  isChannelReachable,
  channelReachability,
} from '../connectors/slack/client.js';
import { ensureChannelCanvas } from '../connectors/slack/channel-canvas.js';
import { ensureChannelPins } from '../connectors/slack/channel-pins.js';
import { formatConversationLabel } from '../connectors/slack/channel-ids.js';
import { RENAME_UNSAFE } from '../tasks/title-generator.js';

// ---- Limits / config ----

/** Recurring schedule triggers must fire no more often than once per hour. */
export const MIN_RECURRING_INTERVAL_MS = 60 * 60_000;
/** The most runs triggers may start in a UTC day, from ARCHIE_TRIGGERS_DAILY_RUN_CAP. Null when unset: no cap. */
export function dailyRunCap(): number | null {
  const raw = (process.env.ARCHIE_TRIGGERS_DAILY_RUN_CAP ?? '').trim();
  if (!raw) return null;
  if (!/^[1-9]\d*$/.test(raw))
    throw new Error('ARCHIE_TRIGGERS_DAILY_RUN_CAP must be a whole number of 1 or more');
  return Number(raw);
}

/** Global kill switch — set ARCHIE_TRIGGERS_ENABLED=false (or 0) to disable. */
export function triggersEnabled(): boolean {
  const v = process.env.ARCHIE_TRIGGERS_ENABLED;
  return v !== 'false' && v !== '0';
}

// ---- In-memory index (enabled triggers only) ----

const enabledTriggers = new Map<string, Trigger>();
let schedulerTimer: ReturnType<typeof setInterval> | undefined;

// ---- Daily fire cap (reset on date change) ----

let fireDay = '';
let fireCount = 0;
function withinDailyCap(): boolean {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== fireDay) {
    fireDay = today;
    fireCount = 0;
  }
  const cap = dailyRunCap();
  if (cap !== null && fireCount >= cap) return false;
  fireCount++;
  return true;
}

/** Run slots taken today, across schedule, message and event fires. */
export function dailyFireCount(): number {
  return new Date().toISOString().slice(0, 10) === fireDay ? fireCount : 0;
}

// The day each event Task took its slot, until the Task starts. Kept in memory like the count itself.
const unstartedEventSlots = new Map<string, string>();

/** Gives back the run slot of an event Task that was discarded before it started. A second call does nothing. */
export function releaseEventSlot(taskId: string): void {
  const day = unstartedEventSlots.get(taskId);
  if (day === undefined) return;
  unstartedEventSlots.delete(taskId);
  if (day === fireDay && fireCount > 0) fireCount--;
}

// ---- Cron helpers (exported for tools + tests) ----

/** Next fire instant for a cron expression in a timezone, after `from` (default now). */
export function computeNextRun(cron: string, tz: string, from?: Date): Date | null {
  try {
    return new Cron(cron, { timezone: tz }).nextRun(from ?? new Date());
  } catch (err) {
    logger.warn('trigger-scheduler', `Invalid cron "${cron}" (${tz}): ${err}`);
    return null;
  }
}

/**
 * Validate that a recurring cron fires no more often than once per hour.
 * Returns `{ ok }` or `{ ok: false, error }`. Checks the gap between the next
 * two occurrences — the tightest cadence the expression produces.
 */
export function validateRecurringInterval(
  cron: string,
  tz: string,
): { ok: true } | { ok: false; error: string } {
  let runs: Date[];
  try {
    // Sample several upcoming runs and check the TIGHTEST gap, not just the
    // first — a schedule like "0 9,9:30 …" can have a wide first gap but a
    // sub-hour gap later in its cycle.
    runs = new Cron(cron, { timezone: tz }).nextRuns(6);
  } catch (err) {
    return {
      ok: false,
      error: `Invalid cron expression: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (runs.length < 2) {
    return { ok: false, error: 'Cron expression does not produce a recurring schedule.' };
  }
  let minGap = Infinity;
  for (let i = 1; i < runs.length; i++) {
    minGap = Math.min(minGap, runs[i].getTime() - runs[i - 1].getTime());
  }
  if (minGap < MIN_RECURRING_INTERVAL_MS) {
    return { ok: false, error: 'Recurring triggers must fire at most once per hour.' };
  }
  return { ok: true };
}

type TriggerTask = Pick<
  Task,
  'taskId' | 'metadata' | 'append' | 'setMemoryDestination' | 'save' | 'sendMessage'
>;
type CreateTriggerTask = () => Promise<TriggerTask>;

// ---- Public API ----

/**
 * Initialize the trigger scheduler. Rebuilds the in-memory index from disk,
 * then starts a 60s tick (plus an immediate check to fire overdue schedules
 * after downtime). No-op firing if the kill switch is off, but the index is
 * still built so list/management endpoints stay consistent.
 */
export async function initTriggerScheduler(createTask: CreateTriggerTask): Promise<void> {
  if (schedulerTimer) clearInterval(schedulerTimer);
  await rebuildFromDisk();
  const count = enabledTriggers.size;
  if (count > 0) {
    logger.system(`Trigger scheduler: loaded ${count} enabled trigger(s)`);
  }
  if (!triggersEnabled()) {
    logger.system('Trigger scheduler: firing disabled (ARCHIE_TRIGGERS_ENABLED=false)');
    return;
  }
  schedulerTimer = setInterval(() => {
    checkDue(createTask).catch((err) =>
      logger.error('trigger-scheduler', 'Error checking due triggers', err),
    );
  }, 60_000);
  checkDue(createTask).catch((err) =>
    logger.error('trigger-scheduler', 'Error on initial trigger check', err),
  );
}

/** Pending proposals older than this are GC'd on the boot scan. */
const PENDING_TTL_MS = 24 * 60 * 60_000;

// An edit renews the pending TTL, so a revised proposal isn't reaped on its original clock.
export function pendingSince(trigger: Pick<Trigger, 'created_at' | 'updated_at'>): number {
  return new Date(trigger.updated_at ?? trigger.created_at).getTime();
}

/**
 * Rebuild the in-memory index from disk (enabled triggers only). Also GC's
 * stale `pending` proposals — a proposal that was never approved/denied (e.g.
 * the process restarted before the user acted) would otherwise leave an inert
 * file forever. Pending triggers are never indexed regardless, so this is pure
 * cleanup.
 */
async function rebuildFromDisk(): Promise<void> {
  enabledTriggers.clear();
  try {
    const now = Date.now();
    for (const trigger of await listTriggers()) {
      if (trigger.status === 'enabled') {
        indexTrigger(trigger);
      } else if (trigger.status === 'pending' && now - pendingSince(trigger) > PENDING_TTL_MS) {
        await deleteTrigger(trigger.id);
        logger.system(`Trigger ${trigger.id}: GC'd stale pending proposal`);
      }
    }
  } catch (err) {
    logger.error('trigger-scheduler', 'Failed to rebuild triggers from disk', err);
  }
}

/**
 * Add (or refresh) an enabled trigger in the index. Computes an initial
 * `next_run_at` only for a recurring condition that is MISSING one (e.g. a
 * legacy record). A *past* `next_run_at` is deliberately left untouched so the
 * next `checkDue` fires the missed window once before advancing — this is what
 * makes boot catch-up work (M1): `checkDue` runs right after `rebuildFromDisk`,
 * sees the overdue condition, fires it a single time, then advances past all
 * missed windows via `computeNextRun(now)`.
 */
export function indexTrigger(trigger: Trigger): void {
  if (trigger.status !== 'enabled') {
    enabledTriggers.delete(trigger.id);
    return;
  }
  for (const cond of trigger.conditions) {
    if (cond.type === 'schedule' && cond.cron && !cond.next_run_at) {
      const next = computeNextRun(cond.cron, cond.tz);
      if (next) cond.next_run_at = next.toISOString();
    }
  }
  enabledTriggers.set(trigger.id, trigger);
}

/** Remove a trigger from the index. */
export function deindexTrigger(id: string): void {
  enabledTriggers.delete(id);
}

/** The enabled trigger as last indexed. An edit swaps in a new record, so its prompt and binding belong to one version. */
export function getEnabledTrigger(id: string): Trigger | undefined {
  return enabledTriggers.get(id);
}

/** All enabled channel-message triggers bound to / watching a given channel. */
export function getChannelMessageTriggers(channelId: string): Trigger[] {
  const out: Trigger[] = [];
  for (const trigger of enabledTriggers.values()) {
    if (
      trigger.conditions.some((c) => c.type === 'channel_message' && c.channel_id === channelId)
    ) {
      out.push(trigger);
    }
  }
  return out;
}

// ---- Schedule firing ----

interface FireContext {
  kind: 'schedule' | 'message';
  /**
   * For message context: the thread the triggering message was posted in, exactly as `fetchSlackThread` returned it. This is what the fired task ingests — `Task.append(thread)` is the single path every other Slack task uses, so a triggered task's knowledge log is written by the same renderer, under the same redaction policy, with the same `msg:<ts>` ids.
   */
  thread?: SlackThread;
  /**
   * For message context: the already-rendered body of the triggering message — the same string the `contains` filter was matched against. It exists here as the ingestion floor's payload: `fetchSlackThread` drops a raw message that has neither a `user` nor a `botId`, so the message that fired the trigger is sometimes absent from `thread.messages` and `append` writes nothing for it. This field is what gets written in that case.
   */
  body?: string;
  /** For message context: the triggering message's author — its user id, else its bot id, and deliberately UNSET when the payload carried neither. That absence is the signal the ingestion floor keys on: it is the one reason `fetchSlackThread` drops a message that the redaction policy has nothing to say about. */
  authorId?: string;
  /** Human-readable channel name for the reason line shown to the agent. */
  channelName?: string;
}

/**
 * Pure planning step for a single tick: given a trigger and the current instant,
 * decide what changes. Returns how many schedule conditions are due, the
 * post-fire condition set, and whether the trigger stays enabled. No I/O, so the
 * catch-up (M1) and per-condition (M2) rules are unit-testable.
 *
 * Rules:
 * - A due recurring condition is advanced to its next future run
 *   (`computeNextRun(now)` skips every window missed during downtime → one
 *   catch-up fire, not one per missed window).
 * - A due one-off condition is dropped (fires once, then gone) — WITHOUT
 *   disturbing sibling conditions (M2: a mixed one-off + recurring trigger keeps
 *   its recurring schedule).
 * - The trigger stays active while any schedule condition still has a
 *   `next_run_at` or any `channel_message` condition remains; otherwise it's
 *   spent and should be paused.
 */
export function planTick(
  trigger: Trigger,
  now: Date,
): { dueCount: number; nextConditions: TriggerCondition[]; stillActive: boolean } {
  const nowMs = now.getTime();
  let dueCount = 0;
  const nextConditions: TriggerCondition[] = [];
  for (const cond of trigger.conditions) {
    const isDueSchedule =
      cond.type === 'schedule' &&
      !!cond.next_run_at &&
      new Date(cond.next_run_at).getTime() <= nowMs;
    if (!isDueSchedule) {
      nextConditions.push(cond);
      continue;
    }
    dueCount++;
    if (cond.type === 'schedule' && cond.cron) {
      const next = computeNextRun(cond.cron, cond.tz, now);
      if (next) nextConditions.push({ ...cond, next_run_at: next.toISOString() });
      // else: cron became uncomputable → drop this condition (don't re-fire forever)
    }
    // one-off due → dropped (not pushed)
  }
  const stillActive = nextConditions.some(
    (c) => (c.type === 'schedule' && !!c.next_run_at) || c.type === 'channel_message',
  );
  return { dueCount, nextConditions, stillActive };
}

/**
 * Pure decision for how an `update_trigger` call should change a trigger's
 * enabled/paused state, so the intent rules are unit-testable.
 *
 * - Explicit `status` wins.
 * - Otherwise, giving a *paused* trigger new conditions auto-resumes it — the
 *   user is rescheduling something that had stopped (e.g. a fired one-off) and
 *   clearly wants it live again. Editing only the prompt/summary of a paused
 *   trigger does NOT resume it (a deliberate pause is respected).
 *
 * `target` is the resulting status ('unchanged' = leave as-is); `statusChange`
 * is what to announce; `autoResume` flags an implicit resume so the caller can
 * tell the user.
 */
export function planStatusChange(input: {
  currentStatus: 'enabled' | 'paused';
  hasNewConditions: boolean;
  requestedStatus?: 'enabled' | 'paused';
}): {
  target: 'enabled' | 'paused' | 'unchanged';
  statusChange: 'resumed' | 'paused' | null;
  autoResume: boolean;
} {
  const explicitPause = input.requestedStatus === 'paused';
  const autoResume = input.hasNewConditions && input.currentStatus === 'paused' && !explicitPause;
  const wantEnable = input.requestedStatus === 'enabled' || autoResume;

  if (wantEnable && input.currentStatus !== 'enabled') {
    return { target: 'enabled', statusChange: 'resumed', autoResume };
  }
  if (explicitPause && input.currentStatus !== 'paused') {
    return { target: 'paused', statusChange: 'paused', autoResume: false };
  }
  return { target: 'unchanged', statusChange: null, autoResume: false };
}

// Re-entrancy guard: a tick that runs longer than the 60s interval must not
// overlap the next one (which could double-fire a not-yet-advanced condition).
let ticking = false;

/** Check for due schedule conditions and fire them (at most once per trigger per tick). */
async function checkDue(createTask: CreateTriggerTask): Promise<void> {
  if (!triggersEnabled() || ticking) return;
  ticking = true;
  try {
    const now = new Date();
    for (const trigger of [...enabledTriggers.values()]) {
      try {
        await tickTrigger(trigger, now, createTask);
      } catch (err) {
        // Isolate failures so one trigger's error (e.g. a disk write) doesn't
        // skip the rest of this tick.
        logger.error('trigger-scheduler', `Failed to tick trigger ${trigger.id}`, err);
      }
    }
  } finally {
    ticking = false;
  }
}

/** Fire a single trigger once if any of its schedule conditions are due, then
 * advance/expire those conditions and (de)persist. */
async function tickTrigger(
  trigger: Trigger,
  now: Date,
  createTask: CreateTriggerTask,
): Promise<void> {
  const plan = planTick(trigger, now);
  if (plan.dueCount === 0) return;

  // Fire ONCE for the trigger this tick, even when several conditions coincide
  // (M2: "any match fires the trigger" — not one task per condition).
  await fireTrigger(trigger, { kind: 'schedule' }, createTask);

  // fireTrigger may have paused + deindexed the trigger (daily cap, unreachable
  // channel). If so, leave its conditions alone.
  if (!enabledTriggers.has(trigger.id)) return;

  trigger.conditions = plan.nextConditions;
  if (plan.stillActive) {
    await saveTrigger(trigger);
    enabledTriggers.set(trigger.id, trigger);
  } else {
    trigger.status = 'paused';
    await saveTrigger(trigger);
    deindexTrigger(trigger.id);
    emitEvent('trigger:paused', trigger.id, { reason: 'all schedule conditions fired' });
  }
}

/**
 * Fire a trigger: spawn a fresh read-only task, wire its delivery channel, and
 * seed the PM with the action prompt. Shared by the scheduler (schedule context)
 * and the Slack dispatch hook (message context).
 *
 * Firing posts no preamble — the spawned PM does the work and posts the result
 * itself, so the first message the channel sees is the actual output.
 */
export async function fireTrigger(
  trigger: Trigger,
  context: FireContext,
  createTask: CreateTriggerTask,
): Promise<void> {
  if (!triggersEnabled()) return;

  // Pre-flight for a channel-bound schedule fire: if the bound channel was
  // deleted or archived (or the bot removed and it archived), pause the trigger
  // and DM the creator instead of spawning a task that would post into the void.
  // Message-context fires skip this — we just received a message there, so it's
  // live — and DMs can't be deleted. Checked BEFORE the daily cap so a bail here
  // doesn't consume a cap slot (L2).
  if (context.kind !== 'message') {
    const reachable = await boundChannelReachable(trigger, async () => {
      trigger.status = 'paused';
      await saveTrigger(trigger);
    });
    if (!reachable) return;
  }

  if (!withinDailyCap()) {
    logger.warn(
      'trigger-scheduler',
      `Daily fire cap (${dailyRunCap()}) reached — dropping trigger ${trigger.id}`,
    );
    await notifyCreator(
      trigger,
      `⚠️ A trigger you set up couldn't run — Archie hit its daily limit of automated runs. It will resume tomorrow.`,
    );
    return;
  }

  const task = await createTask();
  task.metadata.triggered_by = trigger.id;

  // Wire delivery. A message fire ingests the triggering thread, which links it as the default channel and
  // posts nothing. A schedule fire has no thread, so the task is homed in the bound conversation — a channel
  // or the creator's DM — and its first user-facing message opens its own thread there.
  let delivery: string;
  // Set only for a channel-bound schedule fire: a message fire was already scanned, and a DM has no canvas or pins.
  let scanChannelId: string | undefined;
  if (context.kind === 'message' && context.thread) {
    // Ingestion, not announcement. `append` is the one path every other Slack task uses, and it does five things this branch would otherwise have to reinvent (and previously simply skipped): it writes the message to knowledge.log through the single renderer with the author line and the `msg:<ts>` id, applies the redaction policy via `shouldRedact`, skips file downloads for a redacted message while downloading them otherwise so the `[Attachments: …]` suffix carries usable local paths, links `slack:<channel>:<threadId>` as a channel, and promotes it to `default_channel`. That last pair is why `linkSlackThread` is NOT also called here — `append` links the identical key with the same shape, so doing both would double-write the same record.
    const thread = context.thread;
    const { entries } = await task.append(thread);

    // The ingestion floor, deliberately narrow. `fetchSlackThread` drops any raw message that has neither a `user` nor a `botId`, so the very message that fired this trigger can be missing from the thread it was fetched from — in which case `append` walked an empty (or incomplete) message list, returned no entry for it, and the PM would be woken by a fire whose triggering message it never sees. Writing it directly from the body dispatch already rendered is what closes that hole — and the line it returns joins the inline batch below.
    //
    // It fires ONLY for that reason, which is what `!context.authorId` tests — no user id and no bot id, so there is no identity for the redaction policy to classify in the first place. The fetch filter also drops a bot post from another workspace, and while the dispatch-side gate that is supposed to catch those first derives the team the same way (`bot_profile.team_id || team`, on both sides), the two read DIFFERENT PAYLOADS — the inbound `message` event on one side, what `conversations.replies` returns for that same ts on the other — so a post the event gate let through can still be dropped by the fetch. Writing on *any* absence would re-admit exactly that content, unredacted, past the one policy every other write to this log goes through. An empty body is refused for the same reason in miniature: an entry with no text claims a message the log does not actually carry. The ts comes from `thread.threadId` rather than being passed in separately — dispatch fires only on TOP-LEVEL messages, so the thread's root IS the message that fired, and the condition reads as what it actually asks: did the fetched thread contain its own root? Nothing else is needed: `append` registers the channel, promotes `default_channel` and advances `last_processed_ts` even when `thread.messages` is empty — only the per-message loop is skipped — so the thread is already owned and a second link would be redundant.
    if (
      !context.authorId &&
      context.body &&
      !thread.messages.some((m) => m.ts === thread.threadId)
    ) {
      const author = 'unknown';
      entries.push(
        await appendSlackMessage(
          task.taskId,
          { id: context.thread.channel.id, name: context.thread.channel.name },
          context.thread.threadId,
          { id: author, username: author, realName: author },
          context.body ?? '',
          { ts: context.thread.threadId },
        ),
      );
    }

    // The triggering message rides along inline. Pointing the PM at knowledge.log
    // was a pointer at a file its prompt no longer mentions — the same wake the
    // Slack path already carries, so the fire is actionable on arrival.
    delivery =
      'Post your reply in your default channel — the thread where the triggering message was posted.';
    if (entries.length > 0) {
      delivery += `\n\nThe message that fired this:\n\n${entries.join('\n\n')}`;
    }
  } else {
    // A schedule fire has no thread to reply in, so instead of handing the agent a detached "post it over
    // there" tool, the task is HOMED in the bound conversation: its first user-facing message opens the task's
    // own thread there (that message becomes the thread root), and every human reply to it routes back to
    // this task instead of starting a stranger one. `home_channel` is what `postToUser` reads to do that.
    if (trigger.binding.type === 'channel') scanChannelId = trigger.binding.channel_id;
    task.setMemoryDestination(trigger.binding.channel_id);
    task.metadata.home_channel = {
      channel_id: trigger.binding.channel_id,
      channel_name: trigger.binding.channel_name,
      ...homeThreadSession(trigger),
    };
    delivery = homedDelivery(trigger.binding);
  }
  await task.save(true);

  const reason =
    context.kind === 'message'
      ? `a new message in #${context.channelName ?? 'a channel'} matched your filter`
      : 'a scheduled run';
  const seed = `${trigger.action.prompt}\n\n${delivery}`;

  // Refresh the home channel's standing context — its "Archie" canvas and its pinned-message index — for a
  // channel-homed fire. Those stores are otherwise only refreshed by inbound Slack events, and a schedule
  // fire is not one, so without this the first agent on the task would read whatever was last cached (or
  // nothing at all) for the channel it is about to speak in. A message fire needs none of it: the event path
  // that dispatched it already scanned that channel.
  //
  // This must run BEFORE `sendMessage`, not after: `sendMessage` → `deliver` → `ensureAgentSpawned` →
  // `agent.spawn` assembles the first agent's system prompt inside that awaited call, so anything that has
  // to reach that prompt has to be in place beforehand.
  //
  // The scan announces canvas adoption in the channel exactly as it does for any other caller, and that is wanted
  // rather than tolerated: the notice reports a real change to what Archie reads in this channel, it is what
  // explains why the fire's output looks the way it does, and it carries no task footer so it cannot be mistaken
  // for the automation's own result. "Firing posts no preamble" is about the fire not announcing ITSELF.
  //
  // The `.catch` is deliberate rather than defensive: a canvas or pins scan is context, and a failed scan
  // must never cost the fire itself — a scheduled run that silently does not happen is far worse than one
  // that runs with a stale brief.
  if (scanChannelId) await refreshHomeContext(scanChannelId, trigger.id);

  logger.system(`Trigger ${trigger.id} fired (${context.kind}) → task ${task.taskId}`);
  await task.sendMessage(AGENT_PROMPTS.triggered(seed, reason));

  trigger.last_fired_at = new Date().toISOString();
  await saveTrigger(trigger);
  emitEvent('trigger:fired', task.taskId, { trigger_id: trigger.id });
}

/** True for a DM or a live channel. A channel that is gone pauses the trigger through `pause` and tells its creator. */
async function boundChannelReachable(
  trigger: Trigger,
  pause: () => Promise<unknown>,
  reachable: (channelId: string) => Promise<boolean> = isChannelReachable,
): Promise<boolean> {
  if (trigger.binding.type !== 'channel') return true;
  if (await reachable(trigger.binding.channel_id)) return true;
  logger.warn(
    'trigger-scheduler',
    `Trigger ${trigger.id} bound channel ${trigger.binding.channel_id} unreachable — pausing`,
  );
  await pause();
  deindexTrigger(trigger.id);
  emitEvent('trigger:paused', trigger.id, { reason: 'bound channel unreachable' });
  await notifyCreator(
    trigger,
    `⚠️ A trigger you set up was paused — its channel (#${trigger.binding.channel_name}) is gone or archived. Recreate it elsewhere if you still need it.`,
  );
  return false;
}

const SLACK_SESSION_TITLE_MAX = 200;

function homeThreadSession(trigger: Trigger): {
  initiator_user_id?: string;
  thread_title?: string;
} {
  const creator = trigger.created_by !== 'unknown' ? trigger.created_by : undefined;
  const initiator =
    trigger.binding.type === 'user' ? trigger.binding.user_id : creator || trigger.approved_by;
  const title = triggerWhat(trigger)
    .replace(RENAME_UNSAFE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, SLACK_SESSION_TITLE_MAX)
    .trim();
  return {
    ...(initiator && { initiator_user_id: initiator }),
    ...(title && { thread_title: title }),
  };
}

function homedDelivery(binding: TriggerBinding): string {
  return `You have no thread yet. Your first post_to_user opens this task's own thread in ${formatConversationLabel(binding.channel_name)}, and every message after that goes into that same thread. Until then you cannot post anywhere else.`;
}

async function refreshHomeContext(channelId: string, triggerId: string): Promise<void> {
  await Promise.all([ensureChannelCanvas(channelId), ensureChannelPins(channelId)]).catch((err) =>
    logger.warn(
      'trigger-scheduler',
      `Failed to refresh standing context for home channel ${channelId} on trigger ${triggerId}`,
      err,
    ),
  );
}

// ---- Event firing ----

type TriggeredTask = Pick<Task, 'taskId' | 'prepareTriggerDelivery' | 'startTriggered'>;

/** What one incoming event's fire takes from its handoff and from Task. */
export interface EventFire {
  /** The handoff that owns this fire. */
  origin: string;
  inputId: string;
  event: Uint8Array;
  /** The Task an earlier attempt reserved. Its run slot is already taken. */
  reservedTaskId?: string;
  /** Makes the Task id durable. Throws when the handoff's lease was lost. */
  reserve(taskId: string): void;
  /** Asked again just before the Task starts: the reason to stop, or null. */
  whyStop(): Promise<string | null>;
  prepare(input: Parameters<typeof Task.prepareTriggered>[0]): Promise<TriggeredTask>;
}

export type FireResult = { status: 'fired' } | { status: 'skipped'; reason: string };

const skipped = (reason: string): FireResult => ({ status: 'skipped', reason });

/**
 * Fire a routine for one incoming event: reserve a Task, prepare it, then start it.
 * `routine` carries the prompt and binding as they were at receipt. Each step can repeat, because the
 * reservation names the Task from the first attempt on. A skip leaves any prepared Task to the caller.
 */
export async function fireEvent(routine: Trigger, fire: EventFire): Promise<FireResult> {
  if (!triggersEnabled()) return skipped('triggers_disabled');
  const reachable = await boundChannelReachable(
    routine,
    () =>
      updateLiveTrigger(routine.id, (stored) => {
        stored.status = 'paused';
      }),
    async (channelId) => {
      const channel = await channelReachability(channelId);
      // Thrown, so the handoff retries: a lookup that failed says nothing about the channel.
      if (channel === 'unknown')
        throw new Error(`Could not check channel ${channelId} for trigger ${routine.id}`);
      return channel === 'reachable';
    },
  );
  if (!reachable) return skipped('destination_unreachable');

  let taskId = fire.reservedTaskId;
  if (!taskId) {
    if (!withinDailyCap()) {
      logger.warn(
        'trigger-scheduler',
        `Daily fire cap (${dailyRunCap()}) reached — skipping an event for trigger ${routine.id}`,
      );
      return skipped('daily_cap');
    }
    taskId = generateTaskId();
    unstartedEventSlots.set(taskId, fireDay);
    try {
      fire.reserve(taskId);
    } catch (error) {
      // The slot belongs to the reservation, so a reservation that was not saved frees it.
      releaseEventSlot(taskId);
      throw error;
    }
  }

  const task = await fire.prepare({
    taskId,
    origin: fire.origin,
    triggerId: routine.id,
    inputId: fire.inputId,
    binding: routine.binding,
    event: fire.event,
    homeSession: homeThreadSession(routine),
    brief: (eventPath) =>
      AGENT_PROMPTS.triggered(
        `${routine.action.prompt}\n\n${AGENT_PROMPTS.incomingEvent(eventPath)}\n\n${homedDelivery(routine.binding)}`,
        'an incoming event',
      ),
  });
  await task.prepareTriggerDelivery(routine.binding);
  if (routine.binding.type === 'channel')
    await refreshHomeContext(routine.binding.channel_id, routine.id);

  const stop = await fire.whyStop();
  if (stop) return skipped(stop);

  const started = await task.startTriggered();
  unstartedEventSlots.delete(taskId);
  if (started) {
    logger.system(`Trigger ${routine.id} fired (event) → task ${taskId}`);
    await updateLiveTrigger(routine.id, (stored) => {
      stored.last_fired_at = new Date().toISOString();
    });
    emitEvent('trigger:fired', taskId, { trigger_id: routine.id });
  }
  return { status: 'fired' };
}

// ---- Announcements (config changes only — never firing) ----

type TriggerChange = 'enabled' | 'edited' | 'paused' | 'resumed' | 'deleted';

/**
 * Post a one-line notice to the channel a trigger is bound to whenever its
 * configuration changes. This is the transparency guarantee: a trigger can be
 * managed from a DM, but its bound channel always sees the change. Best-effort —
 * a failed post is logged, not thrown.
 */
export async function announceTriggerChange(
  trigger: Trigger,
  change: TriggerChange,
  actorId?: string,
): Promise<void> {
  // A DM's only reader is the person who just made the change.
  if (trigger.binding.type === 'user') return;

  // The notice is posted IN the bound channel, so naming the channel again would
  // be redundant — omit "where" here (the approval card, posted in the task
  // thread, still shows it).
  const what = triggerWhat(trigger);
  const when = triggerWhen(trigger);
  let text: string;
  switch (change) {
    case 'enabled':
      text = `🔔 New automation added — *${what}* · ${when}`;
      break;
    case 'edited':
      text = `✏️ Automation updated${actorId ? ` by <@${actorId}>` : ''} — *${what}* · now ${when}`;
      break;
    case 'paused':
      text = `⏸️ Automation paused — *${what}* won't run until it's resumed.`;
      break;
    case 'resumed':
      text = `▶️ Automation resumed — *${what}* · ${when}`;
      break;
    case 'deleted':
      text = `🗑️ Automation removed — *${what}*`;
      break;
  }
  try {
    await postToBinding(trigger.binding, text);
  } catch (err) {
    logger.warn('trigger-scheduler', `Failed to announce ${change} for ${trigger.id}`, err);
  }
}

// ---- Human-readable rendering ----
//
// User-facing trigger text is built from three plain-English facets — WHAT it
// does (the PM's short summary, never the verbose internal prompt), WHEN it
// runs (cron humanized to prose, never a raw expression), and WHERE it posts.

const DOW_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** 24h hour+minute → "9:00 AM" / "3:15 PM" / "12:00 AM". */
function formatClock(hour: number, minute: number): string {
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  const ampm = hour < 12 ? 'AM' : 'PM';
  return `${h12}:${String(minute).padStart(2, '0')} ${ampm}`;
}

function ordinal(n: number): string {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return `${n}${s[(v - 20) % 10] || s[v] || s[0]}`;
}

/** Friendly timezone label: "Europe/London" → "London time", "UTC" → "UTC". */
export function friendlyTz(tz: string): string {
  if (!tz || tz === 'UTC') return 'UTC';
  const city = tz.split('/').pop()?.replace(/_/g, ' ');
  return city ? `${city} time` : tz;
}

/**
 * Turn a cron expression into plain English for the shapes the PM generates
 * (hourly, daily/weekday/weekend/weekly/monthly at a time). Falls back to a
 * generic phrase for anything unusual — the raw cron is never shown to users.
 */
export function describeSchedule(cron: string, tz: string): string {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return 'on a custom schedule';
  const [min, hour, dom, mon, dow] = parts;
  const isNum = (s: string) => /^\d+$/.test(s);
  const tzSuffix = ` (${friendlyTz(tz)})`;

  // Sub-daily cadences (no specific clock time → no timezone suffix).
  const hourStep = hour.match(/^\*\/(\d+)$/);
  if (hourStep) return `every ${hourStep[1]} hours`;
  if (hour === '*') {
    const minStep = min.match(/^\*\/(\d+)$/);
    if (minStep) return `every ${minStep[1]} minutes`;
    if (isNum(min)) return min === '0' ? 'every hour' : `every hour at :${min.padStart(2, '0')}`;
    return 'on a custom schedule';
  }

  const hours = hour.split(',');
  if (!isNum(min) || !hours.every(isNum)) return 'on a custom schedule';
  const time = hours.map((h) => formatClock(Number(h), Number(min))).join(' and ');

  if (dow !== '*') {
    if (dow === '1-5') return `every weekday at ${time}${tzSuffix}`;
    if (['0,6', '6,0', '6,7', '0,7'].includes(dow)) return `every weekend at ${time}${tzSuffix}`;
    const nums = dow.split(',').map((d) => (d === '7' ? 0 : Number(d)));
    if (nums.every((n) => Number.isInteger(n) && n >= 0 && n <= 6)) {
      return `every ${nums.map((n) => DOW_NAMES[n]).join(', ')} at ${time}${tzSuffix}`;
    }
    return 'on a custom schedule';
  }

  if (dom !== '*' && isNum(dom)) {
    const scope = mon === '*' ? 'each month' : 'certain months';
    return `on the ${ordinal(Number(dom))} of ${scope} at ${time}${tzSuffix}`;
  }

  if (dom === '*' && mon === '*') return `every day at ${time}${tzSuffix}`;
  return 'on a custom schedule';
}

/** Render a one-off instant in a timezone: "once on Jun 26 at 9:00 AM (London time)". */
function describeOneOff(iso: string, tz: string): string {
  try {
    const d = new Date(iso);
    const date = d.toLocaleDateString('en-US', { timeZone: tz, month: 'short', day: 'numeric' });
    const time = d.toLocaleTimeString('en-US', {
      timeZone: tz,
      hour: 'numeric',
      minute: '2-digit',
    });
    return `once on ${date} at ${time} (${friendlyTz(tz)})`;
  } catch {
    return `once at ${iso}`;
  }
}

/**
 * Plain-English "when" clause for a single condition.
 *
 * An author filter is rendered as WHO, not as "from a specific person". Two
 * readers need it: a human seeing the change notice in the bound channel — the
 * one place the "no silent changes" rule reaches them, and the place someone
 * being watched finds out — and the agent, which cannot manage what a listing
 * refuses to name. A `U…` renders as a mention on purpose (a config change is
 * exactly when the watched person should hear about it); a `B…` cannot be
 * mentioned at all, so an app is named by its id.
 *
 * The watched channel is named only when it differs from the delivery binding,
 * which is the case a listing is otherwise unable to express — in the common
 * watch-here-deliver-here trigger it would just be noise.
 */
function describeCondition(
  c: TriggerCondition,
  bindingChannelId?: string,
  inputNames?: ReadonlyMap<string, string>,
): string {
  if (c.type === 'schedule') {
    return c.cron ? describeSchedule(c.cron, c.tz) : describeOneOff(c.next_run_at, c.tz);
  }
  if (c.type === 'incoming_event') {
    const filter = c.filter?.length ? ` where ${describeEventFilter(c.filter)}` : '';
    const name = inputNames?.get(c.input_id);
    return `on an event from input ${name ? `“${name}”` : `\`${c.input_id}\``}${filter}`;
  }
  if (c.type === 'new_input_event') {
    const filter = c.filter?.length ? ` where ${describeEventFilter(c.filter)}` : '';
    return `on an event from a new input “${c.purpose}”${filter}`;
  }
  const where = c.channel_id === bindingChannelId ? '' : ` in <#${c.channel_id}>`;
  const filters: string[] = [];
  if (c.match?.contains) filters.push(`mentioning "${c.match.contains}"`);
  if (c.match?.from_user) {
    filters.push(
      isAppAuthorId(c.match.from_user)
        ? `from the app \`${c.match.from_user}\``
        : `from <@${c.match.from_user}>`,
    );
  }
  return `on a new message${where}${filters.length ? ' ' + filters.join(' ') : ''}`;
}

// A filter may hold 16 checks of 64 values each, and a Slack card field holds 2000 characters.
const EVENT_FILTER_LABEL_MAX = 300;

function describeEventFilter(filter: readonly PointerCheck[]): string {
  const label = filter.map(describeCheck).join(' and ');
  return label.length > EVENT_FILTER_LABEL_MAX
    ? `${label.slice(0, EVENT_FILTER_LABEL_MAX - 1)}…`
    : label;
}

/** First sentence / clipped form of the internal prompt — fallback when no summary was set. */
function shortenPrompt(prompt: string): string {
  const s = (prompt.split(/(?<=[.!?])\s/)[0] ?? prompt).trim();
  return s.length > 90 ? `${s.slice(0, 87)}…` : s;
}

/** WHAT the trigger does — the PM's short summary, else a clipped internal prompt.
 * Trailing punctuation is stripped so it reads as a label inside a larger sentence. */
export function triggerWhat(trigger: Trigger): string {
  const raw = trigger.summary?.trim() || shortenPrompt(trigger.action.prompt);
  return raw.replace(/[.\s]+$/, '');
}

/** WHEN it runs, across all conditions ("every day at 9:00 AM" / "on a new message …"). An input in `inputNames` is named by it instead of its id. */
export function triggerWhen(trigger: Trigger, inputNames?: ReadonlyMap<string, string>): string {
  const bound = trigger.binding.type === 'channel' ? trigger.binding.channel_id : undefined;
  return trigger.conditions.map((c) => describeCondition(c, bound, inputNames)).join(' or ');
}

/** WHERE results are delivered ("#general" / "DM with Dana"). Not "your DM": the operator lists everyone's. */
export function triggerWhere(trigger: Trigger): string {
  return formatConversationLabel(trigger.binding.channel_name);
}

// `notice` replaces the heading but keeps the buttons, for an approval that left the proposal pending.
export function buildTriggerApprovalBlocks(trigger: Trigger, notice?: string): unknown[] {
  return [
    { type: 'section', text: { type: 'mrkdwn', text: notice ?? '*Set up this automation?*' } },
    {
      type: 'section',
      fields: [
        { type: 'mrkdwn', text: `*What*\n${triggerWhat(trigger)}` },
        { type: 'mrkdwn', text: `*When*\n${triggerWhen(trigger)}` },
        { type: 'mrkdwn', text: `*Where*\n${triggerWhere(trigger)}` },
      ],
    },
    {
      type: 'actions',
      elements: [
        {
          type: 'button',
          text: { type: 'plain_text', text: 'Approve' },
          action_id: 'approve_trigger',
          value: trigger.id,
          style: 'primary',
        },
        {
          type: 'button',
          text: { type: 'plain_text', text: 'Deny' },
          action_id: 'deny_trigger',
          value: trigger.id,
          style: 'danger',
        },
      ],
    },
  ];
}

/** Human-readable one-liner: "<when> → <what>". Used by CLI/API listings. */
export function describeTrigger(trigger: Trigger): string {
  return `${triggerWhen(trigger)} → ${triggerWhat(trigger)}`;
}

/**
 * Post a plain message to a trigger's binding.
 */
async function postToBinding(binding: TriggerBinding, text: string): Promise<void> {
  const channel = binding.channel_id;
  await postSlackMessage({ channel, text });
}

/** Best-effort DM to a trigger's creator (used for cap/failure notices). */
async function notifyCreator(trigger: Trigger, text: string): Promise<void> {
  if (!trigger.created_by || trigger.created_by === 'unknown') return; // no known human to DM
  try {
    await postSlackMessage({ channel: trigger.created_by, text });
  } catch (err) {
    logger.warn('trigger-scheduler', `Failed to notify creator of ${trigger.id}`, err);
  }
}
