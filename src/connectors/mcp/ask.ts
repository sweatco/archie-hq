import { AGENT_PROMPTS } from '../../agents/prompts.js';
import { logger } from '../../system/logger.js';
import { plain } from '../../system/routine-review.js';
import { Task } from '../../tasks/task.js';
import { generateTitleAndSync } from '../../tasks/title-generator.js';
import type { SlackThread } from '../../types/task.js';
import { getChannelInfo, postSlackMessage } from '../slack/client.js';
import type { Caller } from './caller.js';

/**
 * Length of the request quoted in the Slack root; the task still receives the whole request.
 * Escaping can grow each character up to five times, and the result must stay under Slack's
 * markdown block limit.
 */
export const ASK_SLACK_COPY_MAX_CHARS = 2000;

function renderRequestRoot(message: string): string {
  const copy =
    message.length > ASK_SLACK_COPY_MAX_CHARS
      ? `${message.slice(0, ASK_SLACK_COPY_MAX_CHARS)}… (shortened here; I have the full request)`
      : message;
  return plain(copy);
}

/**
 * Start a task for a member's request: post it as a new thread in their DM with Archie, link
 * the task to that thread and hand the PM the request.
 */
export async function startAsk(caller: Caller, message: string): Promise<{ taskId: string }> {
  const channel = await getChannelInfo(caller.dmChannelId);
  const rootTs = await postSlackMessage({
    channel: caller.dmChannelId,
    text: renderRequestRoot(message),
    footer: 'Asked through MCP',
  });
  if (!rootTs) throw new Error('Slack returned no timestamp for the request post');

  const task = await Task.create();
  const dmChannel = { id: channel.id, name: channel.name };
  const member = { id: caller.slackUserId, displayName: caller.displayName };
  const entries = await task.linkRelayedRequest(dmChannel, rootTs, member, message);

  const thread: SlackThread = {
    threadId: rootTs,
    channel: dmChannel,
    shared: false,
    messages: [
      {
        user: { id: member.id, username: member.displayName, realName: member.displayName },
        ownText: message,
        ts: rootTs,
      },
    ],
    currentMessageTs: rootTs,
    rootAuthorWasBot: true,
  };
  generateTitleAndSync(task, thread).catch((err) =>
    logger.warn('title-generator', `pipeline failed: ${err}`),
  );

  await task.sendMessage(AGENT_PROMPTS.inboundNewTask(entries));
  return { taskId: task.taskId };
}
