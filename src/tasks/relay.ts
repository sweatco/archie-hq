// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Relay: how the outcome of a work task reaches the home of its conversation.
 *
 * A work task that a home started says how its work stands (`Task.reportOutcome`). The report waits in an outbox and reaches the home as one wake per batch, so three threads that finish together make one stream message. The home is told what happened and is never shown the thread.
 *
 * What such a task asks of the home (`Task.askHome`) travels the same road, as a report of kind `ask`.
 *
 * The outbox is in the conversation's channel store and not on the home. A parked home is rebuilt from disk by whoever loads it, and a report written through one copy could be overwritten by another; the channel store serialises its own writes.
 *
 * This module owns the outbox, its timers and the counters the home's quiet rule reads. What the home is told is rendered by `AGENT_PROMPTS`.
 */
import { existsSync } from 'fs';
import { readdir } from 'fs/promises';
import { AGENT_PROMPTS } from '../agents/prompts.js';
import { buildThreadUrl } from '../connectors/slack/client.js';
import {
  SLACK_CHANNELS_DIR,
  loadChannelStore,
  updateChannelStore,
  type ChannelWorkReport,
} from '../system/channel-store.js';
import { logger } from '../system/logger.js';
import { getIsShuttingDown } from '../system/shutdown.js';
import type { SlackChannel, TaskMetadata, WorkOutcome } from '../types/task.js';
import { WORK_ASK_MAX_CHARS } from './outcomes.js';
import { activeTasks } from './active-tasks.js';
import { isHomeEnabled, withHome } from './home.js';
import { loadMetadata } from './persistence.js';

/** How long a `done` report or an ask waits for others before the home is woken. */
export const RELAY_WINDOW_MS = 60_000;
/** The wait for a report that someone is blocked or that work stopped short. Long enough to drop a question that is answered at once in its thread, short enough that the person is not left waiting. */
export const RELAY_URGENT_WINDOW_MS = 10_000;
/** After this many stream posts by the home since a person last wrote to it there, `done` reports and asks wait for the person's next stream message. */
export const RELAY_HOLD_AFTER_POSTS = 2;
/** Reports kept per conversation. The oldest drop out; each work thread still has what its task said. */
export const RELAY_OUTBOX_MAX = 20;
interface Conversation {
  id: string;
  name: string;
}

/** One report as the home is shown it. `taskId` and `at` identify the report in the outbox. `state` is `ask` when the task asks the home for something, and `summary` is then the ask. */
export interface WorkReportRow {
  taskId: string;
  at: string;
  state: WorkOutcome | 'ask';
  summary: string;
  title?: string;
  /** Link to the work thread. */
  url?: string;
  /** The person who asked for the work. */
  requester?: { id: string; name?: string };
}

/** What the home is told about its own stream, for the quiet rule. */
export interface StreamCounters {
  /** Minutes since a person last wrote to the home in the stream. Absent when nobody has since counting began. */
  minutesSinceRequest?: number;
  /** Stream messages the home has posted since then. */
  postsSince: number;
}

/** The thread a started work task lives in, which also names the conversation it reports to. */
function workThread(work: TaskMetadata): SlackChannel | null {
  const requestTs = work.started_by?.request_ts;
  if (!requestTs) return null;
  return (
    Object.values(work.channels).find(
      (channel): channel is SlackChannel =>
        channel.type === 'slack' && channel.thread_id === requestTs,
    ) ?? null
  );
}

/** Link to the work thread. Built when the stored one is missing, which it is for a thread linked before the workspace was known. */
function threadUrl(work: TaskMetadata): string | undefined {
  const thread = workThread(work);
  if (!thread) return undefined;
  return thread.url ?? buildThreadUrl(thread.channel_id, thread.thread_id) ?? undefined;
}

/** A report that someone is blocked or that work stopped short. It takes the short window and is never held. Finished work and an ask can wait. */
const isUrgent = (state: ChannelWorkReport['state']) =>
  state === 'needs_input' || state === 'failed';

/** A report's identity. The kind is part of it: a task's outcome and its ask can carry the same `at`. */
type ReportKey = Pick<ChannelWorkReport, 'taskId' | 'state' | 'at'>;

const sameReport = (a: ReportKey, b: ReportKey) =>
  a.taskId === b.taskId && a.at === b.at && (a.state === 'ask') === (b.state === 'ask');

async function removeReports(channelId: string, reports: readonly ReportKey[]): Promise<void> {
  if (reports.length === 0) return;
  await updateChannelStore(channelId, (store) => {
    store.homeOutbox = (store.homeOutbox ?? []).filter(
      (queued) => !reports.some((report) => sameReport(queued, report)),
    );
  });
}

// ---- Delivery timers ----

/** One pending delivery per conversation. In memory only: `resumeRelays` re-arms from the outbox after a restart. */
const timers = new Map<string, { at: number; timer: ReturnType<typeof setTimeout> }>();
const delivering = new Set<Promise<void>>();

/** Arrange a delivery no later than `delayMs` from now. An earlier one already arranged stands, so a report never pushes delivery back. */
function scheduleRelay(conversation: Conversation, delayMs: number): void {
  const at = Date.now() + delayMs;
  const pending = timers.get(conversation.id);
  if (pending && pending.at <= at) return;
  if (pending) clearTimeout(pending.timer);
  const timer = setTimeout(() => {
    timers.delete(conversation.id);
    // Reports stay in the outbox through a shutdown and are delivered after the restart.
    if (getIsShuttingDown()) return;
    const delivery = deliverReports(conversation)
      .catch((error: unknown) =>
        logger.error('relay', `Could not deliver work reports to ${conversation.id}`, error),
      )
      .finally(() => delivering.delete(delivery));
    delivering.add(delivery);
  }, delayMs);
  // A pending delivery must not hold the process open.
  timer.unref();
  timers.set(conversation.id, { at, timer });
}

/** Drop every pending delivery. For tests. */
export function clearRelayTimers(): void {
  for (const { timer } of timers.values()) clearTimeout(timer);
  timers.clear();
}

/** Resolves once no delivery is under way. For tests, which fake the clock and cannot otherwise tell when a delivery that a timer began has finished. */
export async function relaysSettled(): Promise<void> {
  while (delivering.size > 0) await Promise.all(delivering);
}

// ---- Outbox ----

/** Put `report` in the outbox of the conversation that holds `thread`, in place of the same task's earlier one of its kind, and arrange delivery. An outcome and an ask are different kinds, so neither replaces the other. */
async function queue(thread: SlackChannel, report: ChannelWorkReport): Promise<void> {
  const isAsk = report.state === 'ask';
  await updateChannelStore(thread.channel_id, (store) => {
    const others = (store.homeOutbox ?? []).filter(
      (queued) => queued.taskId !== report.taskId || (queued.state === 'ask') !== isAsk,
    );
    store.homeOutbox = [...others, report].slice(-RELAY_OUTBOX_MAX);
  });
  scheduleRelay(
    { id: thread.channel_id, name: thread.channel_name },
    isUrgent(report.state) ? RELAY_URGENT_WINDOW_MS : RELAY_WINDOW_MS,
  );
}

/**
 * Queue a work task's current outcome for the home of its conversation and arrange its delivery. A newer report from the same task replaces the one still waiting.
 */
export async function queueWorkReport(work: TaskMetadata): Promise<void> {
  const outcome = work.outcome;
  const thread = workThread(work);
  if (!outcome || !thread || !isHomeEnabled()) return;
  await queue(thread, { taskId: work.task_id, ...outcome });
}

/**
 * Queue what a work task asks of the home of its conversation: something only the home can do, such as a message in the stream. It reaches the home in a report wake, so the home can answer it with a message and cannot start work for it. It travels as finished work does, within the long window and subject to the quiet rule, which bounds what a task that asks again and again can make the home post.
 *
 * False when nothing was queued: the task was not started by a home, it was asked to step out of its thread, or the ask is empty.
 */
export async function queueWorkAsk(work: TaskMetadata, note: string): Promise<boolean> {
  const thread = workThread(work);
  const ask = note.replace(/\s+/g, ' ').trim().slice(0, WORK_ASK_MAX_CHARS);
  if (!thread || thread.muted || !ask || !isHomeEnabled()) return false;
  await queue(thread, {
    taskId: work.task_id,
    state: 'ask',
    summary: ask,
    at: new Date().toISOString(),
  });
  return true;
}

/** Take the task's waiting outcome report out of the outbox, leaving its ask. For a result the task posted in the stream itself. */
export async function withdrawWorkReport(work: TaskMetadata): Promise<void> {
  const thread = workThread(work);
  if (!thread) return;
  const store = await loadChannelStore(thread.channel_id);
  const waiting = (store?.homeOutbox ?? []).filter(
    (report) => report.taskId === work.task_id && report.state !== 'ask',
  );
  await removeReports(thread.channel_id, waiting);
}

/**
 * The reports the home should be given now, and what the stream counters say.
 *
 * The quiet rule is applied here: once the home has posted `RELAY_HOLD_AFTER_POSTS` times since a person last wrote to it, `done` reports and asks stay queued. A person's next stream message starts the count over (`takeAlongWorkReports`), which is what releases them.
 *
 * Reports that no longer hold are removed here and never delivered: a `needs_input` whose task has heard from someone since it asked, and a report whose task is gone. Call under the conversation's `withHome` lock, and pass what was delivered to `settleWorkReports`.
 */
export async function claimWorkReports(
  channelId: string,
): Promise<{ reports: WorkReportRow[]; stream: StreamCounters }> {
  const store = await loadChannelStore(channelId);
  const counters = store?.homeStream;
  const stream: StreamCounters = {
    postsSince: counters?.postsSince ?? 0,
    ...(counters?.lastRequestAt
      ? {
          minutesSinceRequest: Math.max(
            0,
            Math.round((Date.now() - Date.parse(counters.lastRequestAt)) / 60_000),
          ),
        }
      : {}),
  };
  const quiet = stream.postsSince >= RELAY_HOLD_AFTER_POSTS;

  const reports: WorkReportRow[] = [];
  const stale: ChannelWorkReport[] = [];
  for (const report of store?.homeOutbox ?? []) {
    // A live task's metadata is ahead of its debounced copy on disk.
    const work = activeTasks.get(report.taskId)?.metadata ?? (await loadMetadata(report.taskId));
    if (!work || (report.state === 'needs_input' && work.outcome?.at !== report.at)) {
      stale.push(report);
      continue;
    }
    if (quiet && !isUrgent(report.state)) continue;
    reports.push({
      taskId: report.taskId,
      at: report.at,
      state: report.state,
      summary: report.summary,
      title: work.title,
      url: threadUrl(work),
      requester: work.requested_by,
    });
  }
  await removeReports(channelId, stale);
  return { reports, stream };
}

/**
 * A person wrote to the home in the stream: restart the stream counters and return every report waiting for the home, the held ones included, so they ride along with the person's message in one wake. Never throws, because a report must not cost the person their answer. Call under the conversation's `withHome` lock.
 */
export async function takeAlongWorkReports(channelId: string): Promise<WorkReportRow[]> {
  try {
    await updateChannelStore(channelId, (store) => {
      store.homeStream = { lastRequestAt: new Date().toISOString(), postsSince: 0 };
    });
    return (await claimWorkReports(channelId)).reports;
  } catch (error) {
    logger.warn('relay', `Could not read the work reports waiting for ${channelId}`, error);
    return [];
  }
}

/** Take delivered reports out of the outbox. A report queued since the claim stays. */
export async function settleWorkReports(
  channelId: string,
  delivered: readonly WorkReportRow[],
): Promise<void> {
  await removeReports(channelId, delivered);
}

/**
 * Wake the home with the reports that are due. The wake names no stream message, so the home has no request open and cannot start work in a turn that only reports caused.
 *
 * A report is taken out of the outbox after the home has it, not before: a crash in between delivers it twice, where the other order would lose it.
 */
async function deliverReports(conversation: Conversation): Promise<void> {
  if (!isHomeEnabled()) return;
  await withHome(conversation, async (home) => {
    const { reports, stream } = await claimWorkReports(conversation.id);
    if (reports.length === 0) return;
    await home.sendMessage(AGENT_PROMPTS.workReports(reports, stream));
    await settleWorkReports(conversation.id, reports);
    logger.system(`Home ${home.taskId}: given ${reports.length} work report(s)`);
  });
}

/**
 * After a restart, arrange delivery for every conversation whose outbox still holds reports.
 */
export async function resumeRelays(): Promise<void> {
  if (!isHomeEnabled() || !existsSync(SLACK_CHANNELS_DIR)) return;
  for (const file of await readdir(SLACK_CHANNELS_DIR)) {
    if (!file.endsWith('.json')) continue;
    const channelId = file.slice(0, -'.json'.length);
    const store = await loadChannelStore(channelId);
    if (!store?.homeTaskId || !store.homeOutbox?.length) continue;
    const home = await loadMetadata(store.homeTaskId);
    if (!home?.home_channel) continue;
    scheduleRelay({ id: channelId, name: home.home_channel.channel_name }, RELAY_URGENT_WINDOW_MS);
  }
}

// ---- Stream counter ----

/** The home posted in the stream. The count starts over when a person next writes to it there (`takeAlongWorkReports`). */
export async function noteStreamPost(channelId: string): Promise<void> {
  await updateChannelStore(channelId, (store) => {
    store.homeStream = {
      ...store.homeStream,
      postsSince: (store.homeStream?.postsSince ?? 0) + 1,
    };
  });
}
