import { offEvent, onEvent } from '../../system/event-bus.js';
import type { SystemEvent } from '../../system/event-bus.js';
import { PENDING_APPROVAL_TTL_MS } from '../../agents/tool-approval-gate.js';
import { isSafeTaskId, loadMetadata, readEvents } from '../../tasks/persistence.js';
import { idleDecision } from '../../tasks/recovery.js';
import { getTask } from '../../tasks/task.js';
import type { Task } from '../../tasks/task.js';
import type { TaskMetadata } from '../../types/task.js';
import { buildThreadUrl } from '../slack/client.js';
import { slackIfConfigured } from '../slack/runtime.js';
import { taskBotKey } from '../../agents/bots.js';
import type { Caller } from './caller.js';

export type AskState = 'working' | 'waiting_for_approval' | 'idle';

export interface AskResult {
  task_id: string;
  state: AskState;
  replies: string[];
  thread_url: string;
}

/** The bound `tools/debug-mcp/wait-for-task.ts` gives one wait, below an MCP client's tool-call timeout. */
export const ASK_WAIT_MS = 45_000;

/** Events reach `events.jsonl` after the bus, so a wake can read the log early; this reads it again. */
const RESULT_POLL_MS = 1_000;

/**
 * Approvals that park the task and leave no record in metadata, only the request event. The park
 * is a stop deferred to the turn's end, and a Slack click before then cancels it without an event,
 * so only a stop after the request shows the task is parked.
 */
const PARKING_APPROVALS: ReadonlySet<unknown> = new Set([
  'edit_mode',
  'max_mode',
  'research_budget',
]);

interface EventSummary {
  replies: string[];
  approvalRequested: boolean;
  parkedForApproval: boolean;
  turnEndedInLog: boolean;
}

function summarizeEvents(events: readonly SystemEvent[]): EventSummary {
  const summary: EventSummary = {
    replies: [],
    approvalRequested: false,
    parkedForApproval: false,
    turnEndedInLog: false,
  };
  for (const event of events) {
    switch (event.type) {
      case 'message': {
        const text = event.data['message'];
        const destination = event.data['destination'];
        const fromGitHub = typeof destination === 'string' && destination.startsWith('github:');
        if (event.data['to'] === 'pm-agent' && !fromGitHub) summary.replies = [];
        else if (event.data['to'] === 'user' && typeof text === 'string')
          summary.replies.push(text);
        break;
      }
      case 'approval:requested':
        if (PARKING_APPROVALS.has(event.data['approvalType'])) summary.approvalRequested = true;
        break;
      case 'approval:resolved':
        summary.approvalRequested = false;
        summary.parkedForApproval = false;
        break;
      case 'agent:active':
      case 'task:created':
        summary.turnEndedInLog = false;
        break;
      case 'task:resumed':
        summary.turnEndedInLog = false;
        summary.approvalRequested = false;
        summary.parkedForApproval = false;
        break;
      case 'task:stopped':
        summary.turnEndedInLog = true;
        if (summary.approvalRequested) summary.parkedForApproval = true;
        break;
      case 'agent:inactive':
      case 'task:completed':
        summary.turnEndedInLog = true;
        break;
      default:
        break;
    }
  }
  return summary;
}

function awaitsApproval(metadata: TaskMetadata, summary: EventSummary): boolean {
  return (
    !!metadata.pending_merge_approval ||
    toolApprovalPending(metadata) ||
    !!metadata.pending_trigger_id ||
    summary.parkedForApproval
  );
}

/** The engine discards a tool approval request older than its window, so it no longer blocks. */
function toolApprovalPending(metadata: TaskMetadata): boolean {
  const pending = metadata.pending_tool_approval;
  return !!pending && Date.parse(pending.requested_at) > Date.now() - PENDING_APPROVAL_TTL_MS;
}

/** `recover` is not an end: the idle check nudges the agent and it works on. */
function turnEnded(task: Task): boolean {
  return !task.isActive || idleDecision(task) === 'complete';
}

function threadUrl(metadata: TaskMetadata): string {
  const key = metadata.default_channel;
  const channel = key ? metadata.channels[key] : undefined;
  if (channel?.type !== 'slack') return '';
  if (channel.url !== undefined) return channel.url;
  const slack = slackIfConfigured(taskBotKey(metadata));
  return (slack && buildThreadUrl(slack, channel.channel_id, channel.thread_id)) ?? '';
}

async function readMetadata(taskId: string): Promise<TaskMetadata | null> {
  if (!isSafeTaskId(taskId)) return null;
  return getTask(taskId)?.metadata ?? (await loadMetadata(taskId));
}

export async function readResult(taskId: string): Promise<AskResult> {
  const metadata = await readMetadata(taskId);
  if (!metadata) throw new Error(`Task ${taskId} not found`);
  const summary = summarizeEvents((await readEvents(taskId)).events);
  const live = getTask(taskId);

  let state: AskState = 'idle';
  if (awaitsApproval(metadata, summary)) state = 'waiting_for_approval';
  // A live task also waits for the log to show its turn ended: events persist in order, so
  // every reply sent during the turn is then readable.
  else if (live && !(turnEnded(live) && summary.turnEndedInLog)) state = 'working';

  return { task_id: taskId, state, replies: summary.replies, thread_url: threadUrl(metadata) };
}

/**
 * Wait up to `timeoutMs` for the task to end its turn or ask for approval. Replies are read
 * from the persisted log, so one sent before the wait began is included.
 */
export async function waitForResult(
  taskId: string,
  timeoutMs: number = ASK_WAIT_MS,
): Promise<AskResult> {
  const deadline = Date.now() + timeoutMs;
  let changed = false;
  let wake: (() => void) | undefined;
  const listener = (event: SystemEvent): void => {
    if (event.taskId !== taskId) return;
    changed = true;
    wake?.();
  };
  const nextChange = (ms: number): Promise<void> =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        wake = undefined;
        resolve();
      }, ms);
      wake = () => {
        clearTimeout(timer);
        wake = undefined;
        resolve();
      };
    });

  onEvent(listener);
  try {
    for (;;) {
      changed = false;
      const result = await readResult(taskId);
      const remainingMs = deadline - Date.now();
      if (result.state !== 'working' || remainingMs <= 0) return result;
      if (!changed) await nextChange(Math.min(remainingMs, RESULT_POLL_MS));
    }
  } finally {
    offEvent(listener);
  }
}

/**
 * A member may read a task only when its conversation is their own DM with Archie; a service only
 * a task it started.
 */
export async function callerOwnsTask(caller: Caller, taskId: string): Promise<boolean> {
  const metadata = await readMetadata(taskId);
  if (caller.kind === 'service') return metadata?.mcp_service?.client_id === caller.clientId;
  return (
    caller.dmChannelId.startsWith('D') &&
    metadata?.memory_destination?.channel_id === caller.dmChannelId
  );
}
