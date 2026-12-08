/**
 * Slack Events — Bolt app, event handlers, button handlers
 *
 * Owns: Slack Bolt app, app_mention/message handlers, button actions,
 * routing incoming messages to tasks. Does NOT own the HTTP server or GitHub endpoints.
 */

import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { App, ExpressReceiver, SocketModeReceiver } =
  require('@slack/bolt') as typeof import('@slack/bolt');

import type { Application } from 'express';
import { z } from 'zod';
import type { App as AppType, BlockAction, ButtonAction, ViewSubmitAction } from '@slack/bolt';
import type { KnownBlock, ModalView } from '@slack/web-api';

import {
  initSlackClient,
  getBotUserId,
  fetchSlackThread,
  getBotId,
  addReaction,
  setSlackDryRun,
  getUserInfo,
  isExternalUser,
  isInternalMemoryUser,
  getSlackClient,
  isChannelShared,
  postEphemeral,
  invalidateMemoryMemberTrust,
} from './client.js';
import { ensureChannelCanvas } from './channel-canvas.js';
import { ensureChannelPins } from './channel-pins.js';
import { shouldCreateNewTask, shouldForwardMessageEvent, isAckableEvent } from './task-routing.js';
import { Task, activeTasks } from '../../tasks/task.js';
import { registerMemoryPreferenceHandlers } from '../../memory/slack-approval.js';
import { inputServices, routineMayUseInput } from '../../incoming/access.js';
import { registerInputControlHandlers } from '../../system/input-controls.js';
import { inputControlBlocks } from '../../system/input-panels.js';
import { AGENT_PROMPTS } from '../../agents/prompts.js';
import { editableToolApproval } from '../../agents/tool-approval-gate.js';
import {
  MAX_FIELD_LENGTH,
  argumentBlockId,
  describeEdits,
  editFields,
  parseEditSubmission,
  type EditField,
} from '../../agents/tool-call-edit.js';
import { logger } from '../../system/logger.js';
import { getIsShuttingDown } from '../../system/shutdown.js';
import { findTaskByThread, loadMetadata } from '../../tasks/persistence.js';
import { rawMessageBody } from './message-body.js';
import {
  getChannelMessageTriggers,
  fireTrigger,
  triggerWhat,
  triggerWhen,
  triggerWhere,
  buildTriggerApprovalBlocks,
} from '../../system/trigger-scheduler.js';
import { messageMatchesTrigger } from '../../system/trigger-match.js';
import { routineRefusalText, type RoutineInputs } from '../../system/routine-approval.js';
import {
  isEventRoutine,
  parseApprovalReference,
  routineDigest,
} from '../../system/routine-review.js';
import {
  MAX_EDITABLE_PROMPT,
  triggerEditChanges,
  type TriggerEdit,
} from '../../system/trigger-edit.js';
import type { Trigger } from '../../types/trigger.js';
import { generateTaskTitle } from '../../tasks/title-generator.js';
import {
  observeSlack,
  initiativeAction,
  initiativeOrigin,
  attachInitiativeOrigin,
} from '../../proactivity/index.js';
import { setSlackThreadStatus } from './status.js';
import type { SlackThread, SlackAuthor } from '../../types/task.js';

/**
 * Slack configuration
 *
 * If `slackAppToken` is set, the Bolt app runs in Socket Mode (outbound
 * WebSocket, no webhook URL). Otherwise it mounts an HTTP receiver on the
 * shared Express app at `/webhooks/slack` and uses `slackSigningSecret` to
 * verify inbound requests.
 */
export interface SlackConfig {
  slackBotToken: string;
  slackSigningSecret?: string;
  slackAppToken?: string;
  dryRun?: boolean;
}

/**
 * Lifecycle handle returned by mountSlackApp.
 *
 * Mounting only registers handlers; `start()` opens the Socket Mode
 * WebSocket (no-op in HTTP mode, which is driven by the shared HTTP
 * server). Callers should defer `start()` until task recovery has
 * completed so startup-time events cannot race recovery.
 */
export interface SlackLifecycle {
  start: () => Promise<void>;
  stop: () => Promise<void>;
}

const inboundMessageSchema = z
  .object({
    type: z.literal('message'),
    channel: z.string(),
    ts: z.string().optional(),
    subtype: z.string().optional(),
    user: z.string().optional(),
    bot_id: z.string().optional(),
    text: z.string().optional(),
    thread_ts: z.string().optional(),
  })
  .passthrough();
const editedMessageSchema = z.object({
  channel: z.string(),
  message: z
    .object({
      ts: z.string(),
      user: z.string().optional(),
      bot_id: z.string().optional(),
      subtype: z.string().optional(),
      text: z.string().optional(),
      thread_ts: z.string().optional(),
    })
    .passthrough(),
  previous_message: z.object({ text: z.string().optional() }).passthrough().optional(),
});

const agentSessionStoppedSchema = z
  .object({
    type: z.literal('agent_session_stopped'),
    channel: z.string(),
    thread_ts: z.string(),
    user: z.string(),
  })
  .passthrough();

let app: AppType | null = null;

/** The input whose Settings button the card of an event routine carries: one a person owns and the routine is linked to. */
function controlledInput(routine: Trigger): string | undefined {
  const condition = routine.conditions.find((c) => c.type === 'incoming_event');
  const input = condition ? inputServices()?.store.input(condition.input_id) : null;
  return input?.owner && routineMayUseInput(input, routine.id) ? input.id : undefined;
}

async function updateTaskApprovalMessage(
  taskId: string | null,
  body: { channel?: { id?: string }; message?: { ts?: string } },
  text: string,
  blocks: unknown[] = [],
): Promise<void> {
  if (!taskId || !body.channel?.id || !body.message?.ts) return;
  const task = await Task.get(taskId);
  await task.updateSlackMessageSafely(body.channel.id, body.message.ts, text, blocks);
}

/**
 * Mount Slack Bolt app on an existing Express app
 *
 * Registers Bolt event/action handlers and initializes the Slack
 * client. In HTTP mode the ExpressReceiver hooks routes onto the
 * shared Express app immediately. In Socket Mode the WebSocket is
 * NOT opened here — call `start()` on the returned lifecycle once
 * the rest of bootstrap (task recovery, scheduler) is ready.
 */
export async function mountSlackApp(
  expressApp: Application,
  config: SlackConfig,
): Promise<SlackLifecycle> {
  const appToken = config.slackAppToken;
  const useSocketMode = !!appToken;

  if (useSocketMode) {
    if (!appToken?.startsWith('xapp-')) {
      throw new Error(
        'SLACK_APP_TOKEN must start with "xapp-" (app-level token with connections:write scope)',
      );
    }
    logger.plain('Slack: Socket Mode (outbound WebSocket, no webhook URL)');
  } else {
    if (!config.slackSigningSecret) {
      throw new Error('SLACK_SIGNING_SECRET is required when SLACK_APP_TOKEN is not set');
    }
    logger.plain('Slack webhook: POST /webhooks/slack');
  }

  // Enable dry-run mode (receive events, suppress outgoing messages)
  if (config.dryRun) {
    setSlackDryRun(true);
    logger.plain('Slack dry-run mode: outgoing messages suppressed');
  }

  // Initialize Slack client for outgoing messages
  await initSlackClient(config.slackBotToken);

  // Create Bolt app with the appropriate receiver
  let receiver: InstanceType<typeof SocketModeReceiver> | InstanceType<typeof ExpressReceiver>;
  if (appToken) {
    receiver = new SocketModeReceiver({ appToken });
  } else {
    const signingSecret = config.slackSigningSecret;
    if (!signingSecret) throw new Error('SLACK_SIGNING_SECRET is required in HTTP mode');
    receiver = new ExpressReceiver({
      signingSecret,
      endpoints: '/webhooks/slack',
      app: expressApp,
    });
  }

  const boltApp = new App({
    token: config.slackBotToken,
    receiver,
  });

  app = boltApp;

  // Handle app mentions - process inline
  boltApp.event('app_mention', async ({ event, body }) => {
    if (getIsShuttingDown()) {
      logger.system('Ignoring Slack event during shutdown');
      return;
    }

    await observeSlack({ ...event, event_id: body?.event_id } as unknown as Record<
      string,
      unknown
    >);
    const route = routeSlackEvent(event);
    if (route.action === 'discard') {
      return;
    }

    handleSlackEvent({
      type: event.type,
      channel: event.channel,
      user: event.user ?? '',
      raw: event,
      ts: event.ts,
      thread_ts: event.thread_ts,
    }).catch((err: unknown) => logger.error('Server', 'Error processing Slack event', err));
  });

  // Handle thread messages (replies without @mention) and DM messages
  boltApp.event('message', async ({ event: rawEvent, body }) => {
    const parsedEvent = inboundMessageSchema.safeParse(rawEvent);
    if (!parsedEvent.success) return;
    const event = parsedEvent.data;
    if (getIsShuttingDown()) return;
    if (await observeSlack({ ...event, event_id: body?.event_id })) return;
    // Message edits arrive as a `message_changed` subtype carrying both the new
    // (`message`) and prior (`previous_message`) versions. Handle these on a
    // dedicated path: we log the edit and wake the owning task so the agent can
    // reassess if the change is material. (Slack also fires `message_changed`
    // for link unfurls and attachment re-renders with unchanged text — those are
    // filtered out inside `handleSlackEdit`.)
    if (event.subtype === 'message_changed') {
      if (getIsShuttingDown()) {
        logger.system('Ignoring Slack edit during shutdown');
        return;
      }
      handleSlackEdit(event).catch((err: unknown) =>
        logger.error('Server', 'Error processing Slack message edit', err),
      );
      return;
    }

    if (!event.ts) return;

    // Decide whether this message should flow into task routing at all. A
    // top-level channel post is only forwarded when an enabled channel-message
    // trigger is watching this exact channel — kept cheap via the in-memory
    // index (consulted lazily, so unwatched channels and DMs/thread-replies
    // stay a no-op). handleSlackEvent then runs the same own-bot/external/
    // @mention filtering before firing any trigger.
    if (
      !shouldForwardMessageEvent(
        { ...event, ts: event.ts },
        (ch) => getChannelMessageTriggers(ch).length > 0,
      )
    ) {
      // Record, for a channel someone is actively watching, that the gate dropped an event and why — from the trigger owner's side a silent drop is indistinguishable from "nothing was posted", and this line is what makes "why didn't my trigger fire?" answerable.
      //
      // Deliberately `debug`, not `warn`. Two classes reach here and both are routine: a denylisted noise subtype, and an app post that is not a top-level channel message (app posts reach triggers but never wake a task, so a bot thread reply satisfies neither arm). Neither is an anomaly worth a warning, and the class this was originally written to catch — an unenumerated subtype vanishing — is now structurally impossible rather than merely logged, because the gate is a denylist.
      //
      // The message must not claim the denylist is the reason: `bot_message` is deliberately absent from it, so naming the denylist for a dropped bot reply would state the one fact the line exists to convey, wrongly. Report the subtype and let the reader compare it against the list.
      //
      // Consulting the trigger index here means it is no longer a lazy lookup on the dropped path; that is fine, it is an in-memory read.
      if (getChannelMessageTriggers(event.channel).length > 0) {
        logger.debug(
          'Slack',
          `Dropped a message event in trigger-watched channel ${event.channel} (ts ${event.ts}): subtype "${event.subtype ?? 'none'}"${event.bot_id ? ', app-authored' : ''} is not routed, so no channel-message trigger saw it`,
        );
      }
      return;
    }

    // In channels, @mentions are handled by app_mention handler, so skip them here
    // to avoid double-processing. But in DMs, app_mention doesn't fire, so we must
    // process mention-containing DMs here.
    const isDm = event.channel?.startsWith('D');
    const botUserId = getBotUserId();
    if (!isDm && botUserId && event.text?.includes(`<@${botUserId}>`)) {
      return;
    }

    if (getIsShuttingDown()) {
      logger.system('Ignoring Slack event during shutdown');
      return;
    }

    const route = routeSlackEvent(event);
    if (route.action === 'discard') {
      return;
    }

    handleSlackEvent({
      type: event.type,
      channel: event.channel,
      user: event.user || '',
      raw: event,
      ts: event.ts,
      thread_ts: event.thread_ts,
    }).catch((err: unknown) => logger.error('Server', 'Error processing Slack event', err));
  });

  boltApp.event('agent_session_stopped', async ({ event: rawEvent }) => {
    if (getIsShuttingDown()) return;
    const parsedEvent = agentSessionStoppedSchema.safeParse(rawEvent);
    if (!parsedEvent.success) return;
    handleAgentSessionStopped(parsedEvent.data).catch((err: unknown) =>
      logger.error('Server', 'Error handling Slack stop button', err),
    );
  });

  boltApp.action<BlockAction<ButtonAction>>(/^initiative_/, async ({ ack, body, action }) => {
    await ack();
    initiativeAction(body.user?.id ?? '', action.value ?? '').catch((error) =>
      logger.warn('initiative', 'Control failed', error),
    );
  });

  // Handle the bot itself being added to a channel — scan for an existing
  // "Archie" canvas and adopt/announce it immediately (so a canvas already in
  // the channel isn't missed until the first message). Only the bot's own join
  // matters; `routeSlackEvent`'s own-bot filter is not on this path, so the
  // self-join check here is load-bearing.
  boltApp.event('member_joined_channel', async ({ event }) => {
    if (getIsShuttingDown()) return;
    const botUserId = getBotUserId();
    if (!botUserId || event.user !== botUserId) return;
    if (typeof event.channel !== 'string' || event.channel.startsWith('D')) return;
    Promise.all([ensureChannelCanvas(event.channel), ensureChannelPins(event.channel)]).catch(
      (err: unknown) =>
        logger.error('Server', 'Error scanning channel context on channel join', err),
    );
  });

  for (const eventName of ['user_change', 'team_join'] as const) {
    boltApp.event(eventName, async ({ event }) => {
      const userId = event.user?.id;
      if (typeof userId === 'string') invalidateMemoryMemberTrust(userId);
    });
  }

  // Handle edit mode approval button
  boltApp.action<BlockAction<ButtonAction>>('approve_edit_mode', async ({ action, ack, body }) => {
    await ack();

    const taskId = action.value;
    if (!taskId) return;
    const userId = body.user?.id || 'unknown';

    logger.server(`Edit mode approved by ${userId} for task ${taskId}`);

    try {
      await updateTaskApprovalMessage(taskId, body, `✅ *Edit mode approved* by <@${userId}>`);

      const task = await Task.get(taskId);
      // Resolve the approver to a name (+email when the users:read.email scope is
      // granted) so repo agents can author their commits as this person. Best
      // effort: a lookup failure just leaves commits bot-authored.
      //
      // Skip external/guest approvers: in a shared channel an outside
      // collaborator can see and click the button, and we don't want their
      // name/email written into our git history. Edit mode is still approved —
      // their commits just stay bot-authored (mirrors the external-author
      // bail-out the message-ingest path already applies).
      let approver: { id: string; name: string; email?: string } | undefined;
      if (userId && userId !== 'unknown') {
        try {
          const info = await getUserInfo(userId);
          if (isExternalUser(info)) {
            logger.system(
              `Edit-mode approver ${userId} is external/guest — commits stay bot-authored`,
            );
          } else {
            approver = { id: userId, name: info.realName, email: info.email };
          }
        } catch (error) {
          logger.warn('Slack', `Failed to resolve edit-mode approver ${userId}`, error);
        }
      }
      await task.handleEditModeApproval(approver);
    } catch (error) {
      logger.error('Server', 'Error handling edit mode approval', error);
    }
  });

  // Handle edit mode denial button
  boltApp.action<BlockAction<ButtonAction>>('deny_edit_mode', async ({ action, ack, body }) => {
    await ack();

    const taskId = action.value;
    if (!taskId) return;
    const userId = body.user?.id || 'unknown';

    logger.server(`Edit mode denied by ${userId} for task ${taskId}`);

    try {
      await updateTaskApprovalMessage(taskId, body, `❌ *Edit mode denied* by <@${userId}>`);

      const task = await Task.get(taskId);
      await task.handleEditModeDenial();
    } catch (error) {
      logger.error('Server', 'Error handling edit mode denial', error);
    }
  });

  // Handle max mode approval button
  boltApp.action<BlockAction<ButtonAction>>('approve_max_mode', async ({ action, ack, body }) => {
    await ack();

    const taskId = action.value;
    if (!taskId) return;
    const userId = body.user?.id || 'unknown';

    logger.server(`Max mode approved by ${userId} for task ${taskId}`);

    try {
      await updateTaskApprovalMessage(taskId, body, `✅ *Max mode approved* by <@${userId}>`);

      const task = await Task.get(taskId);
      // Best-effort display name for the knowledge.log finding. Unlike edit mode,
      // max mode has no git-authorship stake, so we skip the external-user skip
      // and email capture — the name is nice-to-have, not load-bearing.
      let approverName: string | undefined;
      if (userId && userId !== 'unknown') {
        try {
          approverName = (await getUserInfo(userId)).realName;
        } catch (error) {
          logger.warn('Slack', `Failed to resolve max-mode approver ${userId}`, error);
        }
      }
      await task.handleMaxModeApproval(approverName);
    } catch (error) {
      logger.error('Server', 'Error handling max mode approval', error);
    }
  });

  // Handle max mode denial button
  boltApp.action<BlockAction<ButtonAction>>('deny_max_mode', async ({ action, ack, body }) => {
    await ack();

    const taskId = action.value;
    if (!taskId) return;
    const userId = body.user?.id || 'unknown';

    logger.server(`Max mode denied by ${userId} for task ${taskId}`);

    try {
      await updateTaskApprovalMessage(taskId, body, `❌ *Max mode denied* by <@${userId}>`);

      const task = await Task.get(taskId);
      await task.handleMaxModeDenial();
    } catch (error) {
      logger.error('Server', 'Error handling max mode denial', error);
    }
  });

  // Handle research budget approval button (Defense 4)
  boltApp.action<BlockAction<ButtonAction>>(
    'approve_research_budget',
    async ({ action, ack, body }) => {
      await ack();

      const taskId = action.value;
      if (!taskId) return;
      const userId = body.user?.id || 'unknown';

      logger.server(`Research budget approved by ${userId} for task ${taskId}`);

      try {
        await updateTaskApprovalMessage(
          taskId,
          body,
          `✅ *Research budget extended* by <@${userId}> (+5 requests)`,
        );

        const task = await Task.get(taskId);
        await task.handleResearchBudgetApproval();
      } catch (error) {
        logger.error('Server', 'Error handling research budget approval', error);
      }
    },
  );

  // Handle research budget denial button (Defense 4)
  boltApp.action<BlockAction<ButtonAction>>(
    'deny_research_budget',
    async ({ action, ack, body }) => {
      await ack();

      const taskId = action.value;
      if (!taskId) return;
      const userId = body.user?.id || 'unknown';

      logger.server(`Research budget denied by ${userId} for task ${taskId}`);

      try {
        await updateTaskApprovalMessage(
          taskId,
          body,
          `❌ *Additional research denied* by <@${userId}>`,
        );

        const task = await Task.get(taskId);
        await task.handleResearchBudgetDenial();
      } catch (error) {
        logger.error('Server', 'Error handling research budget denial', error);
      }
    },
  );

  registerMergeActionHandlers(app);
  registerToolApprovalHandlers(app);
  registerTriggerApprovalWindow(app);
  registerMemoryPreferenceHandlers(app);
  registerInputControlHandlers(app);

  // Handle trigger approval button
  boltApp.action<BlockAction<ButtonAction>>(APPROVE_TRIGGER, async ({ action, ack, body }) => {
    await ack();

    if (!action.value) return;
    // An event routine's card also carries the digest of what it shows.
    const { triggerId, shown } = parseApprovalReference(action.value);
    const userId = body.user?.id || 'unknown';
    // The approval prompt was posted into a task thread; that task carries the
    // pending_trigger_id. Find it by the message thread so the same task-level
    // handler (shared with the CLI /approve path) runs.
    const parentTs: unknown = body.message?.thread_ts;
    const threadTs = typeof parentTs === 'string' ? parentTs : undefined;
    const threadId = threadTs ?? body.message?.ts;
    const tellApprover = async (text: string) => {
      if (body.channel?.id) await postEphemeral(body.channel.id, userId, text, threadTs);
    };

    logger.server(`Approve clicked on trigger ${triggerId} by ${userId}`);

    try {
      const { loadTrigger } = await import('../../system/trigger-store.js');
      // Only what is on this host is read before the window opens: Slack gives a click three seconds.
      const proposal = await loadTrigger(triggerId);
      if (proposal && cardShowsProposal(proposal, shown)) {
        await openApprovalWindow(
          body.trigger_id,
          approveTriggerView(proposal, {
            trigger_id: triggerId,
            digest: routineDigest(proposal),
            channel: body.channel?.id,
            ts: body.message?.ts,
            thread_ts: threadTs,
          }),
          tellApprover,
        );
        return;
      }
      const taskId = threadId ? await findTaskByThread(threadId) : null;
      let trigger: Trigger | null = null;
      let inputs: RoutineInputs | undefined;
      if (taskId && shown !== undefined) {
        const task = await Task.get(taskId);
        const approval = await task.approveEventRoutine(
          { kind: 'slack_user', userId },
          triggerId,
          shown,
        );
        if (approval.status === 'refused' && approval.reason === 'stale_card') {
          // An outdated card can never approve anything again, so it says so where it stands and loses its buttons.
          await updateTaskApprovalMessage(taskId, body, `ℹ️ ${routineRefusalText(approval)}`);
          return;
        }
        if (approval.status === 'refused') {
          // The card stays: the proposal is still pending, and the right person may yet approve it.
          await tellApprover(routineRefusalText(approval));
          return;
        }
        if (approval.status === 'approved') {
          trigger = approval.trigger;
          inputs = approval;
        }
      } else if (taskId) {
        const task = await Task.get(taskId);
        trigger = await task.handleTriggerApproval(userId, triggerId);
      } else {
        logger.warn(
          'Server',
          `approve_trigger: no task found for thread ${threadId}; approval refused`,
        );
      }
      // Cards are never retracted, so a stale click is routine: read the real state.
      let text: string;
      let blocks: unknown[] = [];
      if (trigger) {
        ({ text, blocks } = approvedTriggerCard(trigger, 'Approved', userId, inputs));
      } else {
        const existing = await loadTrigger(triggerId);
        if (existing?.status === 'enabled') {
          text = `✅ *${triggerWhat(existing)}* is already on — this was an earlier prompt for the same automation, so nothing changed.`;
          const inputId = controlledInput(existing);
          if (inputId) blocks = inputControlBlocks(text, inputId);
        } else if (existing?.status === 'paused') {
          text = `ℹ️ *${triggerWhat(existing)}* was already approved and is currently paused — this was an earlier prompt for it, so nothing changed. Ask me to resume it if you want it running.`;
        } else if (!existing) {
          text = `ℹ️ This proposal is no longer around — it was withdrawn or replaced, so nothing was set up.`;
        } else if (isEventRoutine(existing)) {
          // A card from before reviews carried a digest cannot say what it showed.
          text = `ℹ️ This card is out of date, so nothing was set up. Ask me to post the review again.`;
        } else if (shown !== undefined) {
          // A review card of a proposal that was edited into another kind of trigger.
          text = `ℹ️ ${routineRefusalText({ status: 'refused', reason: 'stale_card' })}`;
        } else {
          // Still pending: keep the buttons so it can be approved later.
          text = `⚠️ Approved by <@${userId}>, but the automation couldn't be enabled — Archie could not confirm it can deliver to its conversation. Click Approve again, or ask me to propose it again.`;
          blocks = buildTriggerApprovalBlocks(existing, text);
        }
      }
      try {
        await updateTaskApprovalMessage(taskId, body, text, blocks);
      } catch (failure) {
        // The decision stands; only its card could not be rewritten.
        logger.warn(
          'Slack',
          `Could not rewrite the approval card of trigger ${triggerId}`,
          failure,
        );
        await tellApprover(text);
      }
    } catch (error) {
      logger.error('Server', 'Error handling trigger approval', error);
      if (shown !== undefined)
        await tellApprover('The approval could not be processed. Please try again.').catch(
          (failure: unknown) => logger.warn('Slack', 'Could not report a failed approval', failure),
        );
    }
  });

  // Handle trigger denial button
  boltApp.action<BlockAction<ButtonAction>>('deny_trigger', async ({ action, ack, body }) => {
    await ack();

    const triggerId = action.value;
    if (!triggerId) return;
    const userId = body.user?.id || 'unknown';
    const parentTs: unknown = body.message?.thread_ts;
    const threadId = typeof parentTs === 'string' ? parentTs : body.message?.ts;

    logger.server(`Deny clicked on trigger ${triggerId} by ${userId}`);

    try {
      // Resolve before rendering: a stale card may hit an already-approved trigger.
      const taskId = threadId ? await findTaskByThread(threadId) : null;
      let result: Awaited<ReturnType<Task['handleTriggerDenial']>>;
      if (taskId) {
        const task = await Task.get(taskId);
        result = await task.handleTriggerDenial(triggerId);
      } else {
        const { withdrawPendingTrigger } = await import('../../system/trigger-store.js');
        const w = await withdrawPendingTrigger(triggerId);
        result =
          w.outcome === 'gone'
            ? { outcome: 'not_found' }
            : w.outcome === 'resolved'
              ? { outcome: 'already_live', status: w.status }
              : { outcome: 'withdrawn' };
      }
      let text: string;
      if (result.outcome === 'withdrawn') {
        text = `❌ Declined by <@${userId}> — no automation was set up.`;
      } else if (result.outcome === 'already_live') {
        text =
          result.status === 'paused'
            ? `ℹ️ This proposal was already approved and is currently paused, so nothing was declined. Ask me to remove it if you want it gone.`
            : `ℹ️ This proposal was already approved and is running, so nothing was declined. Ask me to pause or remove it instead.`;
      } else {
        text = `ℹ️ This proposal is no longer around — nothing to decline.`;
      }
      await updateTaskApprovalMessage(taskId, body, text);
      logger.server(`Trigger ${triggerId} deny resolved: ${result.outcome}`);
    } catch (error) {
      logger.error('Server', 'Error handling trigger denial', error);
    }
  });

  // Return a lifecycle handle. start()/stop() are no-ops in HTTP mode —
  // the shared HTTP server in src/index.ts drives the ExpressReceiver.
  return {
    async start() {
      if (useSocketMode) {
        await boltApp.start();
        logger.plain('Slack: Socket Mode connected');
      }
    },
    async stop() {
      if (useSocketMode && app) {
        await boltApp.stop();
        logger.plain('Slack: Socket Mode disconnected');
      }
    },
  };
}

/** The card of an approved trigger, with the input controls when an event routine was linked to an owned input. */
function approvedTriggerCard(
  trigger: Trigger,
  verb: string,
  userId: string,
  inputs?: RoutineInputs,
): { text: string; blocks: unknown[] } {
  const note = inputs ? routineApprovalNote(inputs, userId) : '';
  const text = `✅ ${verb} by <@${userId}> — *${triggerWhat(trigger)}* is now on.${note}`;
  const [linkedInput] = inputs?.linked ?? [];
  return { text, blocks: linkedInput ? inputControlBlocks(text, linkedInput) : [] };
}

/** What the approval line adds for an event routine: who owns a new input, and what still waits for the operator. */
function routineApprovalNote(inputs: RoutineInputs, approverId: string): string {
  const owner = inputs.created.length > 0 ? ` <@${approverId}> owns its new input.` : '';
  const operator =
    inputs.awaitingOperator.length > 0
      ? ' It receives events once an operator links it to its input.'
      : '';
  return owner + operator;
}

/** Parse a merge-button value (`<taskId>|<github>#<pr_number>`) into the task id + expected PR identity. */
function parseMergeButtonValue(value: string): {
  taskId: string;
  expected: { github: string; pr_number: number };
} {
  const pipe = value.indexOf('|');
  const taskId = value.slice(0, pipe);
  const prRef = value.slice(pipe + 1);
  const hash = prRef.lastIndexOf('#');
  return {
    taskId,
    expected: { github: prRef.slice(0, hash), pr_number: Number(prRef.slice(hash + 1)) },
  };
}

const STALE_MERGE_PROMPT_TEXT =
  '⚠️ This merge prompt is stale — the pending request changed or was already resolved. Nothing was merged.';

/**
 * Register the merge approve/deny button handlers.
 *
 * Mirrors the edit-mode pair with one deliberate ordering change: the in-place
 * message update happens *after* the Task method, driven by its returned
 * disposition. The handlers do no slot verification of their own — the Task
 * method's atomic read-compare-clear is the single verification point, and a
 * handler-side verify-then-await would reopen the supersede race.
 *
 * Exported for tests, which pass a fake Bolt app recording `.action`
 * registrations; production registration happens in mountSlackApp.
 */
export function registerMergeActionHandlers(boltApp: Pick<AppType, 'action'>): void {
  boltApp.action<BlockAction<ButtonAction>>('approve_merge', async ({ action, ack, body }) => {
    await ack();

    const { taskId, expected } = parseMergeButtonValue(String(action.value ?? ''));
    const userId = body.user?.id || 'unknown';

    logger.server(
      `Merge approved by ${userId} for task ${taskId} (${expected.github}#${expected.pr_number})`,
    );

    try {
      const task = await Task.get(taskId);
      // Resolve the approver for the audit finding. External/guest approvers
      // still resolve the approval (they can see and intentionally click the
      // button) — only their identity is omitted, mirroring edit mode.
      let approver: { id: string; name: string; email?: string } | undefined;
      if (userId && userId !== 'unknown') {
        try {
          const info = await getUserInfo(userId);
          if (isExternalUser(info)) {
            logger.system(
              `Merge approver ${userId} is external/guest — identity omitted from the finding`,
            );
          } else {
            approver = { id: userId, name: info.realName, email: info.email };
          }
        } catch (error) {
          logger.warn('Slack', `Failed to resolve merge approver ${userId}`, error);
        }
      }

      const disposition = await task.handleMergeApproval(approver, expected);

      if (body.channel?.id && body.message?.ts) {
        const text =
          disposition === 'resolved'
            ? `✅ *Merge approved* by <@${userId}>`
            : STALE_MERGE_PROMPT_TEXT;
        await task.updateSlackMessageSafely(body.channel.id, body.message.ts, text, []);
      }
    } catch (error) {
      logger.error('Server', 'Error handling merge approval', error);
    }
  });
  boltApp.action<BlockAction<ButtonAction>>('deny_merge', async ({ action, ack, body }) => {
    await ack();

    const { taskId, expected } = parseMergeButtonValue(String(action.value ?? ''));
    const userId = body.user?.id || 'unknown';

    logger.server(
      `Merge denied by ${userId} for task ${taskId} (${expected.github}#${expected.pr_number})`,
    );

    try {
      const task = await Task.get(taskId);
      const disposition = await task.handleMergeDenial(expected);

      if (body.channel?.id && body.message?.ts) {
        const text =
          disposition === 'resolved'
            ? `❌ *Merge denied* by <@${userId}>`
            : STALE_MERGE_PROMPT_TEXT;
        await task.updateSlackMessageSafely(body.channel.id, body.message.ts, text, []);
      }
    } catch (error) {
      logger.error('Server', 'Error handling merge denial', error);
    }
  });
}

// ============================================================================
// Task Title Pipeline
// ============================================================================

/**
 * Fire-and-forget title generation + Slack sync.
 *
 * Generates a Haiku-authored title for the task and persists it on metadata.
 * For DM-originated tasks, also pushes the title to Slack via
 * `agents.sessions.rename` so the bot's DM list shows a meaningful name.
 *
 * Errors are swallowed by the called helpers — title is best-effort.
 */
async function generateTitleAndSync(task: Task, thread: SlackThread): Promise<void> {
  const title = await generateTaskTitle(thread);
  if (!title) return;

  task.metadata.title = title;
  task.debouncedSave();
  logger.system(`Task ${task.taskId} title set: "${title}"`);

  if (thread.channel.id.startsWith('D')) {
    await task.sendSlackTitle(thread.channel.id, thread.threadId);
  }
}

/** Parse a tool-approval button value (`<taskId>|<digest>`). */
function parseToolApprovalButtonValue(value: string): { taskId: string; digest: string } {
  const pipe = value.indexOf('|');
  if (pipe === -1) return { taskId: value, digest: '' };
  return { taskId: value.slice(0, pipe), digest: value.slice(pipe + 1) };
}

const toolCallApprovedText = (userId: string) => `✅ *Tool call approved* by <@${userId}>`;

const STALE_TOOL_APPROVAL_TEXT =
  '⚠️ This approval prompt is stale — the pending request changed, expired, or was already resolved. ' +
  'Nothing ran, and the task was not resumed — ping the thread if it is still needed.';

/**
 * Register the MCP tool-call approve/deny button handlers and the approval window's submission.
 *
 * Same shape and same trust model as the merge pair: any workspace member who
 * can see the prompt may resolve it — identity is resolved for the audit
 * finding only, and an external/guest clicker still resolves with their
 * identity omitted, mirroring edit mode and merge. Only changing a value in the
 * window needs a confirmed member. The Task method's atomic
 * read-compare-clear on the digest is the single verification point.
 *
 * Exported for tests, which pass a fake Bolt app recording `.action` and `.view`
 * registrations; production registration happens in mountSlackApp.
 */
export function registerToolApprovalHandlers(boltApp: Pick<AppType, 'action' | 'view'>): void {
  /** Resolve the clicker for attribution; never blocks resolution. */
  const resolveApprover = async (
    userId: string | undefined,
  ): Promise<{ id: string; name: string } | undefined> => {
    if (!userId) return undefined;
    try {
      const info = await getUserInfo(userId);
      if (isExternalUser(info)) {
        logger.system(
          `Tool-call approver ${userId} is external/guest — identity omitted from the finding`,
        );
        return undefined;
      }
      return { id: userId, name: info.realName };
    } catch (error) {
      logger.warn('Slack', `Failed to resolve tool-call approver ${userId}`, error);
      return { id: userId, name: userId };
    }
  };
  boltApp.action<BlockAction<ButtonAction>>(APPROVE_TOOL_CALL, async ({ action, ack, body }) => {
    await ack();

    const { taskId, digest } = parseToolApprovalButtonValue(String(action.value ?? ''));
    const userId = body.user?.id || 'unknown';
    const channel = body.channel?.id;
    const ts = body.message?.ts;

    try {
      // Only what is on this host is read before the window opens: Slack gives a click three seconds.
      const metadata = await loadMetadata(taskId);
      const editable = editableToolApproval(metadata?.pending_tool_approval, digest);
      if (editable) {
        const parentTs: unknown = body.message?.thread_ts;
        const threadTs = typeof parentTs === 'string' ? parentTs : undefined;
        logger.server(
          `Approve clicked by ${userId} on an editable tool call for task ${taskId} (${digest})`,
        );
        await openApprovalWindow(
          body.trigger_id,
          approveToolCallView(editable, {
            task_id: taskId,
            digest,
            requested_at: editable.requestedAt,
            channel,
            ts,
            thread_ts: threadTs,
          }),
          async (text) => {
            if (channel) await postEphemeral(channel, userId, text, threadTs);
          },
        );
        return;
      }
      logger.server(`Tool call approved by ${userId} for task ${taskId} (${digest})`);
      const approver = await resolveApprover(userId !== 'unknown' ? userId : undefined);
      const task = await Task.get(taskId);
      const disposition = await task.handleToolCallApproval(approver, digest);

      if (channel && ts) {
        const text =
          disposition === 'resolved' ? toolCallApprovedText(userId) : STALE_TOOL_APPROVAL_TEXT;
        await task.updateSlackMessageSafely(channel, ts, text, []);
      }
    } catch (error) {
      logger.error('Server', 'Error handling tool-call approval', error);
    }
  });
  boltApp.action<BlockAction<ButtonAction>>('deny_tool_call', async ({ action, ack, body }) => {
    await ack();

    const { taskId, digest } = parseToolApprovalButtonValue(String(action.value ?? ''));
    const userId = body.user?.id || 'unknown';
    logger.server(`Tool call denied by ${userId} for task ${taskId} (${digest})`);

    try {
      const task = await Task.get(taskId);
      const disposition = await task.handleToolCallDenial(digest);

      if (body.channel?.id && body.message?.ts) {
        const text =
          disposition === 'resolved'
            ? `❌ *Tool call denied* by <@${userId}>`
            : STALE_TOOL_APPROVAL_TEXT;
        await task.updateSlackMessageSafely(body.channel.id, body.message.ts, text, []);
      }
    } catch (error) {
      logger.error('Server', 'Error handling tool-call denial', error);
    }
  });
  boltApp.view<ViewSubmitAction>(APPROVE_TOOL_CALL, async ({ ack, body, view }) => {
    const origin = toolCallWindowOrigin(view.private_metadata);
    // Field errors can only be answered in the ack, so the submission is checked first, from disk alone.
    let editable: ReturnType<typeof editableToolApproval>;
    if (origin) {
      try {
        const metadata = await loadMetadata(origin.task_id);
        const current = editableToolApproval(metadata?.pending_tool_approval, origin.digest);
        // A window opened for an earlier request of the same call must not approve a later one.
        editable = current?.requestedAt === origin.requested_at ? current : undefined;
      } catch (error) {
        logger.error('Server', 'Error reading the task for a tool-call approval window', error);
      }
    }
    const submission = editable && parseEditSubmission(editable.input, view.state.values);
    if (submission?.status === 'invalid') {
      await ack({ response_action: 'errors', errors: submission.errors });
      return;
    }
    await ack();

    if (!origin) {
      logger.warn('Slack', 'Ignoring a tool-call approval submission without its task');
      return;
    }
    const userId = body.user.id;
    const tellSubmitter = async (text: string) => {
      if (origin.channel) await postEphemeral(origin.channel, userId, text, origin.thread_ts);
    };
    if (!editable || submission?.status !== 'valid') {
      await tellSubmitter(TOOL_CALL_NOT_APPROVED_TEXT);
      return;
    }
    logger.server(
      `Tool-call approval submitted by ${userId} for task ${origin.task_id} (${origin.digest})`,
    );

    try {
      const changed = describeEdits(editable.input, submission.input).length > 0;
      if (changed && !(await isInternalEditor(userId))) {
        await tellSubmitter(CHANGE_NEEDS_MEMBER_TEXT);
        return;
      }
      const approver = await resolveApprover(userId);
      const task = await Task.get(origin.task_id);
      // An unchanged submission takes the Approve button's own path, so it can grant only the call as requested.
      const outcome = changed
        ? await task.handleToolCallEdit(approver, origin.digest, submission.input)
        : await task.handleToolCallApproval(approver, origin.digest);

      // The window outlives the card's buttons: a stale submission must not overwrite another resolution.
      if (outcome === 'stale') {
        await tellSubmitter(TOOL_CALL_NOT_APPROVED_TEXT);
        return;
      }
      if (origin.channel && origin.ts) {
        const text =
          outcome === 'edited'
            ? `✅ *Tool call approved with edits* by <@${userId}>`
            : toolCallApprovedText(userId);
        await task.updateSlackMessageSafely(origin.channel, origin.ts, text, []);
      }
    } catch (error) {
      logger.error('Server', 'Error handling a tool-call approval submission', error);
    }
  });
}

/** The Approve button's action id, and the callback id of the window it opens. */
const APPROVE_TOOL_CALL = 'approve_tool_call';
const TOOL_CALL_NOT_APPROVED_TEXT =
  '⚠️ Nothing was approved — the approval request changed, expired, or was already resolved.';

const CHANGE_NEEDS_MEMBER_TEXT =
  'Only a member of this workspace can change the values, so nothing was approved. ' +
  'Click Approve again and leave them as they are.';

const WINDOW_NOT_OPENED_TEXT =
  '⚠️ The approval window could not open, so nothing was approved. Click Approve again.';

/** Opens the window of an Approve click. A failure is told to the clicker alone; nothing is approved either way. */
async function openApprovalWindow(
  interactionTriggerId: string,
  view: ModalView,
  tellClicker: (text: string) => Promise<void>,
): Promise<void> {
  try {
    await getSlackClient().views.open({ trigger_id: interactionTriggerId, view });
  } catch (error) {
    logger.error('Server', 'Error opening an approval window', error);
    await tellClicker(WINDOW_NOT_OPENED_TEXT);
  }
}

/** Editing is limited to confirmed members of this workspace; a user who cannot be looked up, or an unknown home team, refuses. */
async function isInternalEditor(userId: string): Promise<boolean> {
  try {
    return isInternalMemoryUser(await getUserInfo(userId));
  } catch (error) {
    logger.warn('Slack', `Failed to resolve editor ${userId}`, error);
    return false;
  }
}

const toolCallWindowOriginSchema = z.object({
  task_id: z.string(),
  digest: z.string(),
  requested_at: z.string(),
  channel: z.string().optional(),
  ts: z.string().optional(),
  thread_ts: z.string().optional(),
});
type ToolCallWindowOrigin = z.infer<typeof toolCallWindowOriginSchema>;

function toolCallWindowOrigin(privateMetadata: string): ToolCallWindowOrigin | undefined {
  try {
    return toolCallWindowOriginSchema.parse(JSON.parse(privateMetadata));
  } catch {
    return undefined;
  }
}

function approveToolCallView(
  editable: { heading: string; input: Record<string, unknown> },
  origin: ToolCallWindowOrigin,
): ModalView {
  return {
    type: 'modal',
    callback_id: APPROVE_TOOL_CALL,
    title: { type: 'plain_text', text: 'Approve tool call' },
    submit: { type: 'plain_text', text: 'Approve' },
    close: { type: 'plain_text', text: 'Cancel' },
    private_metadata: JSON.stringify(origin),
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: editable.heading } },
      {
        type: 'context',
        elements: [
          {
            type: 'mrkdwn',
            text: 'Runs once with these values. Change any of them before approving.',
          },
        ],
      },
      ...editFields(editable.input).map(argumentBlock),
    ],
  };
}

function clip(text: string, cap: number): string {
  return text.length > cap ? `${text.slice(0, cap - 1)}…` : text;
}

function argumentBlock(field: EditField, index: number): KnownBlock {
  const blockId = argumentBlockId(index);
  const label = { type: 'plain_text' as const, text: clip(field.key, 2000) || '""' };
  switch (field.kind) {
    case 'text':
      return {
        type: 'input',
        block_id: blockId,
        optional: true,
        label,
        element: {
          type: 'plain_text_input',
          action_id: blockId,
          multiline: true,
          max_length: MAX_FIELD_LENGTH,
          ...(field.value ? { initial_value: field.value } : {}),
        },
      };
    case 'number':
      return {
        type: 'input',
        block_id: blockId,
        label,
        element: {
          type: 'number_input',
          action_id: blockId,
          is_decimal_allowed: true,
          initial_value: String(field.value),
        },
      };
    case 'boolean': {
      const option = { text: { type: 'plain_text' as const, text: 'true' }, value: 'true' };
      return {
        type: 'input',
        block_id: blockId,
        optional: true,
        label,
        element: {
          type: 'checkboxes',
          action_id: blockId,
          options: [option],
          ...(field.value ? { initial_options: [option] } : {}),
        },
      };
    }
    case 'json':
      return {
        type: 'input',
        block_id: blockId,
        label,
        hint: {
          type: 'plain_text',
          text: Array.isArray(field.value) ? 'JSON array' : 'JSON object',
        },
        element: {
          type: 'plain_text_input',
          action_id: blockId,
          multiline: true,
          max_length: MAX_FIELD_LENGTH,
          initial_value: field.json,
        },
      };
    case 'fixed':
      return {
        type: 'section',
        block_id: blockId,
        text: {
          type: 'plain_text',
          text: `${clip(field.key, 200)} (not editable): ${clip(JSON.stringify(field.value) ?? String(field.value), 500)}`,
        },
      };
  }
}

/** The Approve button's action id, and the callback id of the window it opens. */
const APPROVE_TRIGGER = 'approve_trigger';
const TRIGGER_WHAT_BLOCK = 'what';
const TRIGGER_PROMPT_BLOCK = 'instructions';
const TRIGGER_NOT_APPROVED_TEXT =
  '⚠️ Nothing was approved — this proposal was already approved, declined or replaced.';

/** Whether a card still shows a pending proposal. A card without a digest shows no event routine. */
function cardShowsProposal(trigger: Trigger, shown: string | undefined): boolean {
  if (trigger.status !== 'pending') return false;
  return shown === undefined ? !isEventRoutine(trigger) : routineDigest(trigger) === shown;
}

const triggerWindowOriginSchema = z.object({
  trigger_id: z.string(),
  digest: z.string(),
  channel: z.string().optional(),
  ts: z.string().optional(),
  thread_ts: z.string().optional(),
});
type TriggerWindowOrigin = z.infer<typeof triggerWindowOriginSchema>;

function triggerWindowOrigin(privateMetadata: string): TriggerWindowOrigin | undefined {
  try {
    return triggerWindowOriginSchema.parse(JSON.parse(privateMetadata));
  } catch {
    return undefined;
  }
}

/** Register the submission of a proposed trigger's approval window. Approving rules are the Approve button's. */
export function registerTriggerApprovalWindow(boltApp: Pick<AppType, 'view'>): void {
  boltApp.view<ViewSubmitAction>(APPROVE_TRIGGER, async ({ ack, body, view }) => {
    const values = view.state.values;
    const prompt = values[TRIGGER_PROMPT_BLOCK]?.[TRIGGER_PROMPT_BLOCK]?.value;
    if (typeof prompt === 'string' && !prompt.trim()) {
      await ack({
        response_action: 'errors',
        errors: { [TRIGGER_PROMPT_BLOCK]: 'Instructions cannot be empty.' },
      });
      return;
    }
    await ack();

    const origin = triggerWindowOrigin(view.private_metadata);
    if (!origin) {
      logger.warn('Slack', 'Ignoring a trigger approval submission without its trigger');
      return;
    }
    const userId = body.user.id;
    const edit: TriggerEdit = {
      summary: values[TRIGGER_WHAT_BLOCK]?.[TRIGGER_WHAT_BLOCK]?.value ?? '',
      ...(typeof prompt === 'string' ? { prompt } : {}),
    };
    const tellSubmitter = async (text: string) => {
      if (origin.channel) await postEphemeral(origin.channel, userId, text, origin.thread_ts);
    };
    logger.server(`Trigger ${origin.trigger_id} approval submitted by ${userId}`);

    let approved: { taskId: string; card: ReturnType<typeof approvedTriggerCard> };
    try {
      const { loadTrigger } = await import('../../system/trigger-store.js');
      const stored = await loadTrigger(origin.trigger_id);
      const changed = stored !== null && triggerEditChanges(stored, edit).length > 0;
      if (changed && !(await isInternalEditor(userId))) {
        await tellSubmitter(CHANGE_NEEDS_MEMBER_TEXT);
        return;
      }
      const threadId = origin.thread_ts ?? origin.ts;
      const taskId = threadId ? await findTaskByThread(threadId) : null;
      if (!taskId) {
        await tellSubmitter(TRIGGER_NOT_APPROVED_TEXT);
        return;
      }
      const task = await Task.get(taskId);
      const approval = await task.approveTriggerWithEdit(
        { kind: 'slack_user', userId },
        origin.trigger_id,
        origin.digest,
        edit,
      );
      if (approval.status === 'refused') {
        await tellSubmitter(routineRefusalText(approval));
        return;
      }
      if (approval.status === 'not_pending') {
        await tellSubmitter(TRIGGER_NOT_APPROVED_TEXT);
        return;
      }
      const verb = approval.edited ? 'Approved with edits' : 'Approved';
      approved = { taskId, card: approvedTriggerCard(approval.trigger, verb, userId, approval) };
    } catch (error) {
      logger.error('Server', 'Error handling a trigger approval submission', error);
      await tellSubmitter('The approval could not be processed. Please try again.').catch(
        (failure: unknown) =>
          logger.warn('Slack', 'Could not report a failed trigger approval', failure),
      );
      return;
    }
    // The routine is enabled by now, so a failed card update must not read as a failed approval.
    try {
      await updateTaskApprovalMessage(
        approved.taskId,
        { channel: { id: origin.channel }, message: { ts: origin.ts } },
        approved.card.text,
        approved.card.blocks,
      );
    } catch (error) {
      logger.error('Server', 'Error updating the card of an approved trigger', error);
      await tellSubmitter(approved.card.text).catch((failure: unknown) =>
        logger.warn('Slack', 'Could not report an approved trigger', failure),
      );
    }
  });
}

function approveTriggerView(trigger: Trigger, origin: TriggerWindowOrigin): ModalView {
  const prompt = trigger.action.prompt;
  const instructions: KnownBlock =
    prompt.length <= MAX_EDITABLE_PROMPT
      ? {
          type: 'input',
          block_id: TRIGGER_PROMPT_BLOCK,
          label: { type: 'plain_text', text: 'Instructions' },
          element: {
            type: 'plain_text_input',
            action_id: TRIGGER_PROMPT_BLOCK,
            multiline: true,
            max_length: MAX_EDITABLE_PROMPT,
            initial_value: prompt,
          },
        }
      : {
          type: 'section',
          text: {
            type: 'plain_text',
            text: `Instructions (too long to edit here): ${clip(prompt, 2900)}`,
          },
        };
  const summary = trigger.summary?.trim();
  return {
    type: 'modal',
    callback_id: APPROVE_TRIGGER,
    title: { type: 'plain_text', text: 'Approve automation' },
    submit: { type: 'plain_text', text: 'Approve' },
    close: { type: 'plain_text', text: 'Cancel' },
    private_metadata: JSON.stringify(origin),
    blocks: [
      {
        type: 'input',
        block_id: TRIGGER_WHAT_BLOCK,
        optional: true,
        label: { type: 'plain_text', text: 'What' },
        element: {
          type: 'plain_text_input',
          action_id: TRIGGER_WHAT_BLOCK,
          max_length: 150,
          ...(summary ? { initial_value: summary } : {}),
        },
      },
      instructions,
      {
        type: 'section',
        fields: [
          { type: 'mrkdwn', text: `*When*\n${clip(triggerWhen(trigger), 1900)}` },
          { type: 'mrkdwn', text: `*Where*\n${clip(triggerWhere(trigger), 1900)}` },
        ],
      },
      {
        type: 'context',
        elements: [
          { type: 'mrkdwn', text: 'To change when or where it runs, ask Archie in the thread.' },
        ],
      },
    ],
  };
}

// ============================================================================
// Slack Routing
// ============================================================================

type SlackRouteResult = { action: 'discard'; reason: string } | { action: 'process' };

function routeSlackEvent(event: {
  bot_id?: string;
  user?: string;
  type: string;
}): SlackRouteResult {
  const ourBotId = getBotId();
  if (event.bot_id && ourBotId && event.bot_id === ourBotId) {
    return { action: 'discard', reason: 'Own bot message' };
  }

  // Also discard anything Slack attributes to our own bot USER rather than to a `bot_id`. This is insurance, and it has no known reachable path today: everything Archie posts goes through `postSlackMessage` with the bot token, so it carries our `bot_id` and the check above already catches it, and the canvas and pin scans are read-only (no `pins.add`, no `canvases.create`, no `conversations.setTopic` anywhere in this codebase). The reason to keep it anyway is that the cost is one comparison and the failure mode is a feedback loop: `handleSlackEvent` refreshes the canvas and pin index, so the day any of those paths starts writing, a filterless trigger in a watched channel would fire on Archie's own housekeeping and each firing would refresh again.
  const ourBotUserId = getBotUserId();
  if (event.user && ourBotUserId && event.user === ourBotUserId) {
    return { action: 'discard', reason: 'Own bot user message' };
  }

  return { action: 'process' };
}

// ============================================================================
// Stop Button
// ============================================================================

/** Slack does not end the session itself; `Task.stop()`'s status clear does. */
export async function handleAgentSessionStopped(event: {
  channel: string;
  thread_ts: string;
  user: string;
}): Promise<void> {
  const taskId = await findTaskByThread(event.thread_ts);
  const task = taskId ? activeTasks.get(taskId) : undefined;
  if (!task?.isActive) {
    await setSlackThreadStatus(event.channel, event.thread_ts, '');
    return;
  }

  try {
    const userInfo = await getUserInfo(event.user);
    if (isExternalUser(userInfo)) {
      logger.system(`Ignoring stop from external/guest user ${event.user}`);
      return;
    }
  } catch (error) {
    // Fail open, as inbound messages do.
    logger.warn('Slack', `Failed to classify stop requester ${event.user}`, error);
  }

  logger.system(`Task ${taskId} stopped from Slack by ${event.user}`);
  await task.stop();
}

// ============================================================================
// Slack Event Handler
// ============================================================================

export async function handleSlackEvent(event: {
  type: string;
  channel: string;
  user: string;
  raw: unknown;
  ts: string;
  thread_ts?: string;
}): Promise<void> {
  const threadId = event.thread_ts || event.ts;
  // Key under which this thread is (or will be) linked in task.metadata.channels.
  const channelKey = `slack:${event.channel}:${threadId}`;

  // ---- External-author bail-out --------------------------------------------
  // Resolve the event author and bail if external (different team, or guest).
  // No agent spawn, no task creation, no reactions, no log entries. The redacted
  // history is appended lazily the next time an internal user triggers the
  // handler: `fetchSlackThread` re-reads full history but strips nothing itself —
  // redaction is a RENDER decision, made by `shouldRedact` in message-body.ts as
  // the messages are written out.
  //
  // Note this guard is `event.user`-gated, so an app post (which carries no
  // `user`) is never classified here. Paths that can be reached by an app post
  // therefore gate on the bot's own team themselves — see the app-post check in
  // `dispatchChannelMessageTriggers`.
  if (event.user) {
    try {
      const authorInfo = await getUserInfo(event.user);
      if (isExternalUser(authorInfo)) {
        logger.system(`Skipping event from external/guest user ${event.user}`);
        return;
      }
    } catch (error) {
      // Fail open — if we can't classify, don't silently drop the event.
      logger.warn('Slack', `Failed to classify event author ${event.user}`, error);
    }
  }

  // Instant acknowledgment — react before any LLM processing. Only @mentions
  // and DM messages are acknowledged; plain thread replies in an engaged channel
  // are not. Moving the ack (clearing it from the previously-acked message)
  // and recording which message holds it is done via `task.ackMessage` once we
  // have a task in hand — see below — so the bookkeeping survives follow-up
  // messages.
  const isAckable = isAckableEvent(event.type, event.channel);
  if (isAckable) {
    addReaction(event.channel, event.ts, 'eyes').catch((error: unknown) =>
      logger.warn('Slack', 'Could not acknowledge message', error),
    );
  }

  const thread = await fetchSlackThread(event.channel, threadId, event.ts);
  const shared = await isChannelShared(event.channel);

  // Refresh the channel's "Archie" project-context canvas before the PM wakes,
  // so the spawn-time injection reads fresh state. No-op for DMs and TTL-bounded.
  // Runs after the external-author bail-out above, so a purely-external trigger
  // never causes a scan. Never throws.
  //
  // The pinned-messages index is refreshed on exactly the same terms: before the PM wakes, no-op for DMs, TTL-bounded, after the external-author bail-out above so a purely-external trigger never causes a scan, and never throws.
  await Promise.all([ensureChannelCanvas(event.channel), ensureChannelPins(event.channel)]);

  const taskId = await findTaskByThread(threadId);
  const initiative = await initiativeOrigin(event.channel, threadId);
  if (taskId) {
    logger.system(`Processing #${thread.channel.name} (thread: ${threadId})`);
    const task = await Task.get(taskId);

    // Check if channel is muted
    const channel = task.metadata.channels[channelKey];
    if (channel?.type === 'slack' && channel.muted) {
      const isDm = event.channel.startsWith('D');
      if (event.type === 'app_mention' || isDm) {
        // @mention unmutes the channel; a DM message is an implicit @mention
        // (there's no other re-engagement path in a DM)
        channel.muted = false;
        task.debouncedSave();
        logger.system(
          `Channel ${threadId} unmuted by ${event.type === 'app_mention' ? '@mention' : 'DM message'}`,
        );
      } else {
        // Channel is muted and no @mention — skip
        logger.system(`Skipping muted channel ${threadId}`);
        return;
      }
    }

    // Thread reply to an existing task — route to it. `entries` are the lines
    // just ingested; they ride along on the wake below so the PM reads the
    // messages in its own stream instead of going to fetch them.
    const { entries } = await task.append(thread);
    if (isAckable) task.ackMessage(channelKey, event.ts);
    if (!task.metadata.title) {
      generateTitleAndSync(task, thread).catch((err) =>
        logger.warn('title-generator', `pipeline failed: ${err}`),
      );
    }
    await sendSharedChannelWarnings(task, event.channel, threadId, thread, shared);
    const initiativeContext =
      initiative && task.metadata.initiative_origin?.delivery_id !== initiative.deliveryId
        ? attachInitiativeOrigin(task.metadata, initiative)
        : '';
    if (initiativeContext) task.debouncedSave();
    await task.sendMessage(AGENT_PROMPTS.inboundActivity(entries) + initiativeContext);
  } else if (
    shouldCreateNewTask(event.type, event.channel, thread.rootAuthorWasBot, !!initiative) &&
    thread.messages.length > 0
  ) {
    logger.system(`Processing #${thread.channel.name} (thread: ${threadId})`);

    // Start a new task when: the bot was @mentioned, this is a DM, OR a human is
    // replying to a thread Archie itself started (a top-level post it made via the
    // post_to_channel explore tool). A reply inside a human-started thread never
    // lands here — its root author isn't the bot — so it stays ignored, as before.
    //
    // The `thread.messages.length > 0` conjunct is a content floor on TASK CREATION specifically. Inverting the subtype gate to a denylist deliberately forwards subtypes nobody enumerated, which is what fixes the trigger arm, but this branch spends a PM turn: a payload with no author and no body (an assistant-container notice, a `tombstone`, a `bot_add`) otherwise reached `Task.create()` and woke the PM on an empty knowledge log. Checking the fetched thread rather than the subtype keeps that robust — any future subtype carrying nothing is refused for the same reason, with no list to maintain.
    //
    // It is deliberately NOT applied to the trigger branch below. That path renders from the raw event, not from the fetched thread, precisely because `fetchSlackThread` drops a message with neither a `user` nor a `botId` — gating it on `thread.messages` would reintroduce the very blindness this change removes.
    const task = await Task.create();
    const { entries } = await task.append(thread);
    // Ack the triggering message. For @mention/DM the :eyes: was already added
    // before the thread fetch; for a reply to a bot-started thread, add it now.
    if (!isAckable && thread.rootAuthorWasBot)
      addReaction(event.channel, event.ts, 'eyes').catch((error: unknown) =>
        logger.warn('Slack', 'Could not acknowledge message', error),
      );
    if (isAckable || thread.rootAuthorWasBot) task.ackMessage(channelKey, event.ts);
    if (!task.metadata.title) {
      generateTitleAndSync(task, thread).catch((err) =>
        logger.warn('title-generator', `pipeline failed: ${err}`),
      );
    }
    await sendSharedChannelWarnings(task, event.channel, threadId, thread, shared);
    const initiativeContext = initiative ? attachInitiativeOrigin(task.metadata, initiative) : '';
    if (initiativeContext) task.debouncedSave();
    await task.sendMessage(AGENT_PROMPTS.inboundNewTask(entries) + initiativeContext);
  } else if (event.type === 'message' && !event.channel.startsWith('D') && !event.thread_ts) {
    // Ambient top-level channel message (no task, not an @mention, not a thread
    // reply) — the only place channel-message triggers fire. @mentions and DMs
    // are excluded above so a message aimed at Archie never also fires a trigger.
    await dispatchChannelMessageTriggers(event, thread.channel.name, thread);
  }
  // Otherwise: a reply in a human-started thread the bot wasn't part of — ignore
}

/**
 * Fire any channel-message triggers watching this channel whose filter matches
 * the message. Each match spawns an independent read-only task that replies in
 * the triggering thread. External authors are already filtered upstream.
 *
 * The filter is matched against the *rendered* body — the same text an agent would be shown — not against the raw event's top-level `text`. That distinction is the whole point: a webhook or app post carries an empty `text` with all of its content in `attachments`/`blocks`, so matching the raw field made every such post invisible to `contains` filters. `rawMessageBody` runs the payload through the full inbound extraction, so blocks, attachment cards and files all become matchable.
 *
 * There is deliberately no fallback to the raw text and no re-fetch of the message by `ts`: a fallback would silently restore the original bug on exactly the payloads it was meant to fix, and a thread re-fetch can't see a message that has neither a `user` nor a `botId` anyway. If extraction yields an empty body, an empty body is what the filter sees.
 *
 * The author filter is matched the same way — against the author the payload actually carries, which for an app post is a `bot_id` and no `user` at all. The decision itself lives in `system/trigger-match.ts`; the only thing done here is assembling both ids, and the assembled pair is what `fireTrigger` is handed too, so the id that decided the fire is the id the fired task is told about.
 */
async function dispatchChannelMessageTriggers(
  event: { channel: string; user: string; ts: string; raw: unknown },
  channelName: string,
  thread: SlackThread,
): Promise<void> {
  const triggers = getChannelMessageTriggers(event.channel);
  if (triggers.length === 0) return;

  // An app post from ANOTHER workspace never fires a trigger. The external-author bail-out earlier in
  // `handleSlackEvent` is guarded by `if (event.user)`, and an app post carries no `user`, so it is not
  // classified there; and this path renders from the raw event rather than the fetched thread, so
  // `fetchSlackThread`'s own external-bot filter never sees it either. Before app posts were forwarded at
  // all, the subtype allowlist closed this by accident. Now that they are forwarded deliberately, the gate
  // has to be explicit — and it mirrors the rule thread ingestion and the pin index already draw (drop a
  // bot from a foreign team, keep internal bots) rather than inventing a stricter one.
  const raw = event.raw as
    { bot_id?: string; team?: string; bot_profile?: { team_id?: string } } | null | undefined;
  if (raw?.bot_id) {
    const botTeamId = raw.bot_profile?.team_id || raw.team;
    if (isExternalUser({ teamId: botTeamId })) {
      logger.system(
        `Skipping channel-message triggers for an app post from another workspace in ${channelName} (bot ${raw.bot_id}, team ${botTeamId})`,
      );
      return;
    }
  }

  // Rendered once, after the no-triggers short-circuit above: a channel nobody
  // is watching must stay free, and extraction resolves mentions (a network
  // read) so it is not free.
  const body = await rawMessageBody(event.raw, event.channel);

  // The author, as BOTH ids the payload can carry. An app post routinely has a
  // `bot_id` and no `user`, so an author filter tested against `event.user`
  // alone can never match one — see `trigger-match.ts` for why that mattered.
  const author = { userId: event.user || undefined, botId: raw?.bot_id };

  for (const trigger of triggers) {
    if (!messageMatchesTrigger(trigger, { channelId: event.channel, body, author })) continue;
    try {
      await fireTrigger(
        trigger,
        {
          kind: 'message',
          thread,
          body,
          authorId: author.userId || author.botId,
          channelName,
        },
        () => Task.create(),
      );
    } catch (err) {
      logger.error('Slack', `Failed to fire channel-message trigger ${trigger.id}`, err);
    }
  }
}

/**
 * Handle a `message_changed` event — a user edited a previously sent message.
 *
 * We only act when all of these hold:
 *  - the text actually changed (Slack also fires this subtype for link unfurls
 *    and attachment re-renders, where new and previous text are identical),
 *  - the edit isn't bot-authored (our own posts or other integrations),
 *  - a task already follows this thread (mirrors plain-reply handling — we never
 *    engage a thread the bot wasn't invited to), and
 *  - the editor is an internal (non-external/guest) user.
 *
 * When they hold we record an edit notice and wake the task with that notice
 * inline, as one more piece of thread activity. The agent decides whether the
 * change is material; a cosmetic edit can simply be a no-op on its end.
 */
async function handleSlackEdit(raw: unknown): Promise<void> {
  const parsedEvent = editedMessageSchema.safeParse(raw);
  if (!parsedEvent.success) return;
  const event = parsedEvent.data;
  const msg = event.message;
  const prev = event.previous_message;
  if (!msg.user) return;
  const authorId = msg.user;

  // Skip bot-authored edits (our own messages or other integrations).
  if (msg.bot_id || msg.subtype === 'bot_message' || msg.user === getBotUserId()) return;

  const oldRaw: string = prev?.text ?? '';
  const newRaw: string = msg.text ?? '';
  // Unchanged text = an unfurl/attachment re-render, not a human edit. Drop it.
  if (newRaw === oldRaw) return;

  const channelId: string = event.channel;
  const editedTs: string = msg.ts;
  const threadId: string = msg.thread_ts || msg.ts;

  // Only act on threads a task already follows — same rule as plain replies.
  const taskId = await findTaskByThread(threadId);
  if (!taskId) return;

  // External-author bail-out + author resolution in one (cached) lookup.
  let authorInfo: Awaited<ReturnType<typeof getUserInfo>> | undefined;
  try {
    authorInfo = await getUserInfo(authorId);
    if (isExternalUser(authorInfo)) {
      logger.system(`Skipping edit from external/guest user ${msg.user}`);
      return;
    }
  } catch (error) {
    // Fail open — if we can't classify, don't silently drop the edit.
    logger.warn('Slack', `Failed to classify edit author ${msg.user}`, error);
  }

  const task = await Task.get(taskId);
  const channelKey = `slack:${channelId}:${threadId}`;
  const channel = task.metadata.channels[channelKey];

  // Respect mute — a muted channel isn't woken by edits either.
  if (channel?.type === 'slack' && channel.muted) {
    logger.system(`Skipping edit in muted channel ${threadId}`);
    return;
  }

  // Run the edited message through the same extraction as any other inbound
  // message — blocks, attachment cards, link chips, entity decoding — not just
  // mention resolution. Editing a message to add a Jira link used to log the
  // raw `<url|label>` mrkdwn while the identical link posted fresh logged as
  // `label (url)`, and anything carried in `blocks` was lost on the edit path.
  // Only the new text is logged — the pre-edit text already lives in the log
  // under the same `msg:<ts>` id.
  const newText = await rawMessageBody(msg, channelId);
  const author: SlackAuthor = {
    id: authorId,
    username: authorInfo?.name ?? authorId,
    realName: authorInfo?.realName ?? authorId,
    teamId: authorInfo?.teamId,
    isRestricted: authorInfo?.isRestricted,
    isUltraRestricted: authorInfo?.isUltraRestricted,
    isBot: authorInfo?.isBot,
    isAppUser: authorInfo?.isAppUser,
  };

  const recorded = await task.appendSlackEdit(channelKey, author, editedTs, newText);
  if (!recorded) return;

  const channelLabel = channel?.type === 'slack' ? channel.channel_name : channelId;
  logger.system(`Processing edit in #${channelLabel} (msg: ${editedTs})`);
  // One entry, delivered like any other thread activity: the `[edited]` line
  // carries the same `msg:<ts>` id as the message it revises, so the PM can tell
  // which of the messages it has already seen just changed.
  await task.sendMessage(AGENT_PROMPTS.inboundActivity([recorded]));
}

const SHARED_CHANNEL_WARNING_TEXT =
  ':warning: *Heads up:* this thread is in a Slack channel shared with an external organisation. ' +
  'Archie filters messages from external participants — if you need Archie to see something an ' +
  'external person said, re-say it yourself. Also be aware that anything Archie posts here ' +
  '(including on your behalf) is visible to the external org, so mind what you ask Archie to share.';

const FORWARD_NOTICE_TEXT =
  ':information_source: You forwarded a message originally authored by an external user. ' +
  'Archie will process its contents — just making sure you are aware.';

/**
 * Persist isShared and post ephemeral warnings to internal users in the thread.
 *
 * Warning A (shared-channel awareness): one ephemeral per (thread × user).
 * Warning B (forward-from-external): one ephemeral per (thread × forwarder).
 *
 * Both lists live on the SlackChannel metadata for the thread.
 */
async function sendSharedChannelWarnings(
  task: Task,
  channelId: string,
  threadId: string,
  thread: import('../../types/task.js').SlackThread,
  shared: boolean,
): Promise<void> {
  const channelKey = `slack:${channelId}:${threadId}`;
  const ch = task.metadata.channels[channelKey];
  if (!ch || ch.type !== 'slack') return;

  // Snapshot isShared for observability. Runtime decisions still use isChannelShared cache.
  ch.isShared = shared;

  if (!shared) {
    task.debouncedSave();
    return;
  }

  // Warning A — diff thread participants vs already-warned set.
  // Skip externals (they don't need our warning) and the bot.
  const warned = new Set(ch.warnedUsers ?? []);
  const botUserId = getBotUserId();
  const internalParticipants = new Set<string>();
  for (const msg of thread.messages) {
    if (isExternalUser(msg.user)) continue;
    if (!msg.user.id || msg.user.id === botUserId) continue;
    internalParticipants.add(msg.user.id);
  }
  const toWarn = [...internalParticipants].filter((u) => !warned.has(u));
  for (const userId of toWarn) {
    await postEphemeral(channelId, userId, SHARED_CHANNEL_WARNING_TEXT, threadId);
    warned.add(userId);
  }
  if (toWarn.length > 0) {
    ch.warnedUsers = [...warned];
  }

  // Warning B — for each message that carries at least one externally-authored
  // attachment, notify the forwarder (the message's top-level author) once
  // per thread.
  const forwardNotified = new Set(ch.forwardNotifiedUsers ?? []);
  const forwardersToNotify = new Set<string>();
  for (const msg of thread.messages) {
    if (!msg.user.id || forwardNotified.has(msg.user.id)) continue;
    const hasExternalAttachment = (msg.attachments ?? []).some(
      (att) => att.author && isExternalUser(att.author),
    );
    if (hasExternalAttachment) {
      forwardersToNotify.add(msg.user.id);
    }
  }
  for (const userId of forwardersToNotify) {
    await postEphemeral(channelId, userId, FORWARD_NOTICE_TEXT, threadId);
    forwardNotified.add(userId);
  }
  if (forwardersToNotify.size > 0) {
    ch.forwardNotifiedUsers = [...forwardNotified];
  }

  task.debouncedSave();
}
