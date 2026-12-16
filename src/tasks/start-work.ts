// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Work handoff: a conversation's home starts an ordinary task in the thread under the stream message that asked for the work.
 *
 * This is the one place where a task starts another, so the limits on that live here. Only a home may do it, only for a person's message that woke it and that it has not parked on since, and once per message. What it creates is an ordinary task: it answers in its thread, asks for its own approvals there, parks and is reopened by replies as any task is. It cannot start work in turn, because it is not a home.
 */
import { AGENT_PROMPTS } from '../agents/prompts.js';
import { addReaction, fetchSlackThread, isExternalUser } from '../connectors/slack/client.js';
import { createKeyedLock } from '../system/keyed-lock.js';
import { logger } from '../system/logger.js';
import { activeTasks } from './active-tasks.js';
import { findTaskByThread, loadMetadata } from './persistence.js';
import { Task } from './task.js';
import { cleanTitle } from './title-generator.js';
import type { HomeState, SlackThread, SlackThreadMessage } from '../types/task.js';

export type StartWorkRefusal =
  /** The caller is not a home. */
  | 'not_a_home'
  /** The message is not one the home was ever handed. */
  | 'unknown_request'
  /** The message reached the home in an earlier turn; the home has parked since. */
  | 'request_closed'
  /** Slack did not return the message. */
  | 'request_unreadable'
  /** The message was written by a bot, an app or someone outside the workspace. */
  | 'not_a_person';

export type StartWorkResult =
  | { outcome: 'started'; taskId: string }
  /** This home already started work for this message. Nothing new was created. */
  | { outcome: 'already_started'; taskId: string }
  /** Another task owns the thread under the message, usually because someone replied in it first. */
  | { outcome: 'thread_taken'; taskId: string }
  | { outcome: 'refused'; reason: StartWorkRefusal };

/** One start at a time per request message, so two calls for the same message cannot each find no task and each create one. */
const startLock = createKeyedLock();

/** The Slack timestamp in a message id as the PM writes it: `msg:1716998400.123456` or the bare timestamp. */
function requestTsOf(messageId: string): string {
  return messageId.trim().replace(/^msg:/, '');
}

function refused(reason: StartWorkRefusal): StartWorkResult {
  return { outcome: 'refused', reason };
}

/**
 * The home's open request that `messageId` names, or why the home may not act on that message.
 *
 * A request is open when it is a stream message that woke the home since it last parked. That one check carries three rules for everything a home does on a person's behalf. The message is top-level in the home's own conversation and was addressed to Archie, because only such messages reach a home. A turn that no message caused has no open request, so it can do nothing in a person's name. And what a confused or misled home can do is bounded by the messages people actually sent it.
 */
export function openRequest(
  home: Task,
  messageId: string,
):
  | {
      state: HomeState;
      conversation: { channel_id: string; channel_name: string };
      requestTs: string;
    }
  | { refusal: 'not_a_home' | 'unknown_request' | 'request_closed' } {
  const state = home.metadata.home;
  const conversation = home.metadata.home_channel;
  if (!state || !conversation) return { refusal: 'not_a_home' };
  const requestTs = requestTsOf(messageId);
  if (!state.open_ts?.includes(requestTs)) {
    return { refusal: state.seen_ts.includes(requestTs) ? 'request_closed' : 'unknown_request' };
  }
  return { state, conversation, requestTs };
}

/**
 * Read the request from Slack and check who wrote it. The author is read here and never taken from the caller: a bot can address Archie too, and a home acts only for a person from the workspace.
 */
export async function readRequest(
  channelId: string,
  requestTs: string,
): Promise<
  | { thread: SlackThread; request: SlackThreadMessage }
  | { refusal: 'request_unreadable' | 'not_a_person' }
> {
  const thread = await fetchSlackThread(channelId, requestTs, requestTs);
  const request = thread.messages.find((message) => message.ts === requestTs);
  if (!request) return { refusal: 'request_unreadable' };
  if (request.user.isBot || request.user.isAppUser || isExternalUser(request.user)) {
    return { refusal: 'not_a_person' };
  }
  return { thread, request };
}

async function reportExisting(
  home: Task,
  taskId: string,
  requestTs: string,
): Promise<StartWorkResult> {
  // A live task's metadata is ahead of its debounced copy on disk.
  const metadata = activeTasks.get(taskId)?.metadata ?? (await loadMetadata(taskId));
  const startedHere =
    metadata?.started_by?.home === home.taskId && metadata.started_by.request_ts === requestTs;
  return { outcome: startedHere ? 'already_started' : 'thread_taken', taskId };
}

/**
 * Start the work task for the stream message `request` on behalf of `home`, or say why not. `request` is the message's id as the PM was shown it. `reply` is the work task's first message in its thread, posted before it wakes.
 *
 * The request must be open on the home (`openRequest`) and written by a person from the workspace (`readRequest`). A home can start at most one task per message a person sent it.
 */
export async function startWork(
  home: Task,
  input: { request: string; brief: string; reply: string; title?: string },
): Promise<StartWorkResult> {
  const open = openRequest(home, input.request);
  if ('refusal' in open) return refused(open.refusal);
  const { state, conversation, requestTs } = open;

  return startLock(`${conversation.channel_id}:${requestTs}`, async () => {
    const existing = await findTaskByThread(requestTs);
    if (existing) return reportExisting(home, existing, requestTs);

    const read = await readRequest(conversation.channel_id, requestTs);
    if ('refusal' in read) return refused(read.refusal);
    const { thread, request } = read;

    const task = await Task.createStartedWork({
      home: home.taskId,
      conversation: thread.channel,
      requestTs,
      requester: { id: request.user.id, name: request.user.realName },
      brief: input.brief,
      title: (input.title && cleanTitle(input.title)) || undefined,
      // Whoever the home already warned in this conversation is not warned again in the thread.
      shared: {
        isShared: thread.shared,
        warnedUsers: state.warnedUsers,
        forwardNotifiedUsers: state.forwardNotifiedUsers,
      },
    });
    logger.system(`Home ${home.taskId} started ${task.taskId} for stream message ${requestTs}`);

    // The acknowledgment passes to the work task, which clears it when it parks. It is added again because the home's 👀 may have moved on to a later stream message.
    home.releaseStreamAck(requestTs);
    addReaction(conversation.channel_id, requestTs, 'eyes').catch((error: unknown) =>
      logger.warn('Slack', 'Could not acknowledge message', error),
    );
    const channelKey = `slack:${conversation.channel_id}:${requestTs}`;
    task.ackMessage(channelKey, requestTs);

    // Taking the thread in must not be what stops the work from starting: the task is on disk and runnable, and its prompt tells it to read the thread when no message came with the wake.
    const latestTs = thread.messages[thread.messages.length - 1]?.ts ?? requestTs;
    const entries = await task
      .append({ ...thread, currentMessageTs: latestTs })
      .then((appended) => appended.entries)
      .catch((error: unknown) => {
        logger.warn('start-work', `Could not take in the request for ${task.taskId}`, error);
        return [];
      });
    if (task.metadata.title && conversation.channel_id.startsWith('D')) {
      await task.sendSlackTitle(conversation.channel_id, requestTs);
    }
    // Posted before the wake, whose status would otherwise land on a thread with no reply: in a DM, that pulls the person's view into the thread.
    const replied = await task
      .postToUser(input.reply, task.pmDef.id)
      .then(() => true)
      .catch((error: unknown) => {
        logger.warn('start-work', `Could not post the first reply of ${task.taskId}`, error);
        return false;
      });
    await task.sendMessage(
      AGENT_PROMPTS.startedWork(input.brief, entries, replied ? input.reply : undefined),
    );
    return { outcome: 'started', taskId: task.taskId };
  });
}
