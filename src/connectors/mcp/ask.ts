import { AGENT_PROMPTS } from '../../agents/prompts.js';
import { plain } from '../../system/routine-review.js';
import { Task } from '../../tasks/task.js';
import { getChannelInfo, postSlackMessage } from '../slack/client.js';
import type { Caller } from './caller.js';

/**
 * Length of the request quoted in the Slack root; the task still receives the whole request.
 * Escaping can grow each character up to five times, and the result must stay under Slack's
 * markdown block limit.
 */
export const ASK_SLACK_COPY_MAX_CHARS = 2000;

function renderRequestRoot(slackUserId: string, message: string): string {
  const copy =
    message.length > ASK_SLACK_COPY_MAX_CHARS
      ? `${message.slice(0, ASK_SLACK_COPY_MAX_CHARS)}… (shortened here; I have the full request)`
      : message;
  return `<@${slackUserId}> asked through MCP:\n\n${plain(copy)}`;
}

/**
 * Start a task for a member's request: post it as a new thread in their DM with Archie, link
 * the task to that thread and hand the PM the request.
 */
export async function startAsk(caller: Caller, message: string): Promise<{ taskId: string }> {
  const channel = await getChannelInfo(caller.dmChannelId);
  const rootTs = await postSlackMessage({
    channel: caller.dmChannelId,
    text: renderRequestRoot(caller.slackUserId, message),
  });
  if (!rootTs) throw new Error('Slack returned no timestamp for the request post');

  const task = await Task.create();
  const entries = await task.linkRelayedRequest(
    { id: channel.id, name: channel.name },
    rootTs,
    { id: caller.slackUserId, displayName: caller.displayName },
    message,
  );
  await task.sendMessage(AGENT_PROMPTS.inboundNewTask(entries));
  return { taskId: task.taskId };
}
