// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Steering: a conversation's home passes a person's stream message on to work that already has a thread in that conversation.
 *
 * A follow-up such as "also handle Android" belongs with the work it continues, and the person wrote it in the main stream. The home hands it over, the work task reads the message as the person wrote it and answers in its own thread.
 *
 * The limits are those of starting work, and for the same reasons (`openRequest`, `readRequest` in `start-work.ts`): only a home, only for a person's message that woke it and that it has not parked on since, and only a message written by a person from the workspace. What the work task is given as the person's words is the message read from Slack here, never the home's account of it.
 */
import { AGENT_PROMPTS } from '../agents/prompts.js';
import { addReaction } from '../connectors/slack/client.js';
import { createKeyedLock } from '../system/keyed-lock.js';
import { logger } from '../system/logger.js';
import type { SlackChannel, TaskMetadata } from '../types/task.js';
import { activeTasks } from './active-tasks.js';
import { findTaskByThread, isSafeTaskId, loadMetadata } from './persistence.js';
import { openRequest, readRequest, type StartWorkRefusal } from './start-work.js';
import { Task } from './task.js';
import { workRowFromMetadata } from './work-index.js';

export type ForwardRefusal =
  | StartWorkRefusal
  /** No task answers to that thread or id, or it is a home. */
  | 'unknown_work'
  /** The work lives in another conversation. */
  | 'not_here'
  /** The work was asked to step out of its thread. */
  | 'muted'
  /** The work has not been started yet. */
  | 'not_ready';

export type ForwardResult =
  | { outcome: 'forwarded'; taskId: string; url?: string }
  /** This home already passed this message to this task. Nothing was sent again. */
  | { outcome: 'already_forwarded'; taskId: string; url?: string }
  | { outcome: 'refused'; reason: ForwardRefusal };

/** One forward at a time per message and task, so two calls cannot both find nothing sent and both send. */
const forwardLock = createKeyedLock();

function refused(reason: ForwardRefusal): ForwardResult {
  return { outcome: 'refused', reason };
}

/**
 * The work that `reference` names, when it lives in `conversationId`. `reference` is a thread timestamp, as the conversation record shows a work row, or a task id, as a work report shows it.
 */
async function findWork(
  reference: string,
  conversationId: string,
): Promise<
  { metadata: TaskMetadata; channelKey: string; thread: SlackChannel } | { refusal: ForwardRefusal }
> {
  const named = reference.trim();
  const taskId = /^\d+\.\d+$/.test(named) ? await findTaskByThread(named) : named;
  // The id comes from the model and becomes a path, so it has to be an id before anything is read.
  if (!taskId || !isSafeTaskId(taskId)) return { refusal: 'unknown_work' };
  // A live task's metadata is ahead of its debounced copy on disk.
  const metadata = activeTasks.get(taskId)?.metadata ?? (await loadMetadata(taskId));
  if (!metadata || metadata.home) return { refusal: 'unknown_work' };

  // The thread the conversation record shows for this work. A task whose row is in another conversation has none here, whatever else it is linked to.
  const row = workRowFromMetadata(metadata);
  const linked =
    row?.conversation === conversationId
      ? Object.entries(metadata.channels).find(
          (entry): entry is [string, SlackChannel] =>
            entry[1].type === 'slack' && entry[1].thread_id === row.row.threadTs,
        )
      : undefined;
  if (!linked) return { refusal: 'not_here' };
  const [channelKey, thread] = linked;
  if (thread.muted) return { refusal: 'muted' };
  if (metadata.status === 'preparing') return { refusal: 'not_ready' };
  return { metadata, channelKey, thread };
}

/**
 * Pass the stream message `request` to the work `work` on behalf of `home`, with the home's `note`, or say why not.
 *
 * The work task is woken through its ordinary delivery path, as a reply in its thread would wake it, so a parked task is reopened and a running one reads the message at its next turn boundary. The message is written to the task's own log but its thread is not linked to the task: a reply under it still starts where it would have.
 */
export async function forwardToWork(
  home: Task,
  input: { request: string; work: string; note?: string },
): Promise<ForwardResult> {
  const open = openRequest(home, input.request);
  if ('refusal' in open) return refused(open.refusal);
  const { state, conversation, requestTs } = open;

  const found = await findWork(input.work, conversation.channel_id);
  if ('refusal' in found) return refused(found.refusal);
  const taskId = found.metadata.task_id;
  const url = found.thread.url;
  const key = `${requestTs}:${taskId}`;

  return forwardLock(`${conversation.channel_id}:${key}`, async () => {
    if (state.forwarded?.includes(key)) return { outcome: 'already_forwarded', taskId, url };

    const read = await readRequest(conversation.channel_id, requestTs);
    if ('refusal' in read) return refused(read.refusal);

    const task = await Task.get(taskId);
    const entry = await task.appendForwarded(read.thread, read.request);
    await task.sendMessage(AGENT_PROMPTS.forwardedRequest(entry, input.note));
    // Marked once the task has the message: marked earlier, a failed send would leave the home told that the work has it.
    await home.noteForwarded(key);
    logger.system(`Home ${home.taskId} passed stream message ${requestTs} to ${taskId}`);

    // The acknowledgment passes to the work task, as it does when work is started: the task clears it when it parks.
    home.releaseStreamAck(requestTs);
    addReaction(conversation.channel_id, requestTs, 'eyes').catch((error: unknown) =>
      logger.warn('Slack', 'Could not acknowledge message', error),
    );
    // The wake may have landed on another live copy of the task, which is then the one that parks.
    (activeTasks.get(taskId) ?? task).ackMessage(found.channelKey, requestTs);
    return { outcome: 'forwarded', taskId, url };
  });
}
