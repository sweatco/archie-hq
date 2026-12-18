import { AGENT_PROMPTS } from '../../agents/prompts.js';
import { logger } from '../../system/logger.js';
import { plain } from '../../system/routine-review.js';
import { serviceRequestAuthor, Task } from '../../tasks/task.js';
import { generateTitleAndSync } from '../../tasks/title-generator.js';
import type { SlackAuthor, SlackThread } from '../../types/task.js';
import { getChannelInfo, postSlackMessage } from '../slack/client.js';
import type { SlackRuntime } from '../slack/runtime.js';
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
 * Posts the request as a new thread (a member's DM, a service's channel) through `slack`, the app
 * the caller was resolved through, and starts a task of that app's bot in it.
 */
export async function startAsk(
  slack: SlackRuntime,
  caller: Caller,
  message: string,
): Promise<{ taskId: string }> {
  const channelId = caller.kind === 'member' ? caller.dmChannelId : caller.channelId;
  const channel = await getChannelInfo(slack, channelId);
  const rootTs = await postSlackMessage(slack, {
    channel: channelId,
    text: renderRequestRoot(message),
    footer: caller.kind === 'member' ? 'Asked through MCP' : `Asked through MCP by ${caller.name}`,
  });
  if (!rootTs) throw new Error('Slack returned no timestamp for the request post');

  const task = await Task.create(slack.key);
  const threadChannel = { id: channel.id, name: channel.name };
  let entries: string[];
  let author: SlackAuthor;
  if (caller.kind === 'member') {
    const member = { id: caller.slackUserId, displayName: caller.displayName };
    entries = await task.linkRelayedRequest(threadChannel, rootTs, member, message);
    author = { id: member.id, username: member.displayName, realName: member.displayName };
  } else {
    const service = { clientId: caller.clientId, name: caller.name };
    entries = await task.linkServiceRequest(threadChannel, rootTs, service, message);
    author = serviceRequestAuthor(service);
  }

  const thread: SlackThread = {
    threadId: rootTs,
    channel: threadChannel,
    shared: false,
    messages: [{ user: author, ownText: message, ts: rootTs }],
    currentMessageTs: rootTs,
    rootAuthorWasBot: true,
  };
  generateTitleAndSync(task, thread).catch((err) =>
    logger.warn('title-generator', `pipeline failed: ${err}`),
  );

  await task.sendMessage(AGENT_PROMPTS.inboundNewTask(entries));
  return { taskId: task.taskId };
}
