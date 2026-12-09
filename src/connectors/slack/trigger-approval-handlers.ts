// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The Slack handlers of a trigger: the Approve and Deny buttons of a proposal's card, the window Approve opens,
 * and the Edit button of a running trigger with its window. Each reads through approval-views.ts, calls one
 * decision and shows its outcome. The rules are the decision's.
 */
import type { App, SlackViewMiddlewareArgs, ViewSubmitAction } from '@slack/bolt';
import { inputServices, routineMayUseInput } from '../../incoming/access.js';
import { logger } from '../../system/logger.js';
import {
  denyPendingTrigger,
  routineRefusalText,
  type RoutineInputs,
  type TriggerDenial,
} from '../../system/routine-approval.js';
import {
  cardShowsProposal,
  parseApprovalReference,
  whyNothingApproved,
} from '../../system/routine-review.js';
import {
  blanksInstructions,
  editLiveTrigger,
  editOpening,
  noticeLandsIn,
  type EditPlace,
  type TriggerEdit,
} from '../../system/trigger-edit.js';
import { EDIT_TRIGGER, withTriggerTitle } from '../../system/trigger-panels.js';
import { announceTriggerChange } from '../../system/trigger-scheduler.js';
import { loadTrigger } from '../../system/trigger-store.js';
import { findTaskByThread } from '../../tasks/persistence.js';
import { Task } from '../../tasks/task.js';
import type { Trigger } from '../../types/trigger.js';
import {
  clickedCard,
  isInternalEditor,
  openWindow,
  tellIn,
  updateTaskApprovalMessage,
  type ButtonClick,
  type Tell,
} from './approval-interaction.js';
import {
  APPROVAL_FAILED_TEXT,
  APPROVE_TRIGGER,
  BLANK_INSTRUCTIONS_ERROR,
  CHANGE_NEEDS_MEMBER_TEXT,
  EDIT_NOT_OPENED_TEXT,
  EDIT_NOT_SAVED_TEXT,
  EDIT_WINDOW_NOT_OPENED_TEXT,
  NOT_CHANGED_TEXT,
  TRIGGER_NOT_APPROVED_TEXT,
  approvedTriggerCard,
  editedText,
  enteredTriggerEdit,
  nothingApprovedCard,
  triggerDenialText,
  triggerWindowOrigin,
  triggerWindowView,
  type ResolvedCard,
  type TriggerWindowOrigin,
} from './approval-views.js';
import { fetchChannelIsPrivate, fetchMessage, updateMessage } from './client.js';

type WindowSubmission = Pick<SlackViewMiddlewareArgs<ViewSubmitAction>, 'ack' | 'body' | 'view'>;

/** The conversation an Edit window is opened from, as trigger visibility reads it: a DM with whoever clicked, or a channel. */
function editPlace(channelId: string | undefined, userId: string): EditPlace {
  return {
    origin: channelId?.startsWith('D')
      ? { kind: 'dm', userId, channelId }
      : { kind: 'channel', channelId },
    // One channel, not the workspace list: refreshing that can outlast the three seconds Slack gives a click.
    resolvePrivacy: (id) => fetchChannelIsPrivate(id).catch(() => true),
  };
}

/** The input whose Settings button the card of an event routine carries: one a person owns and the routine is linked to. */
function controlledInput(routine: Trigger): string | undefined {
  const condition = routine.conditions.find((c) => c.type === 'incoming_event');
  const input = condition ? inputServices()?.store.input(condition.input_id) : null;
  return input?.owner && routineMayUseInput(input, routine.id) ? input.id : undefined;
}

// Before an approval window opens, only what is on this host is read: Slack gives a click three seconds.

/** Takes an Approve click on a card that still shows its pending proposal by opening its window. False when the card does not, so the click is answered from the card. */
async function openTriggerApprovalWindow(
  triggerId: string,
  shown: string | undefined,
  body: ButtonClick,
): Promise<boolean> {
  const proposal = await loadTrigger(triggerId);
  if (!proposal || !cardShowsProposal(proposal, shown)) return false;
  const { place, tell } = clickedCard(body);
  await openWindow(body.trigger_id, triggerWindowView('approve', proposal, place), tell);
  return true;
}

interface TriggerWindowSubmission {
  origin: TriggerWindowOrigin;
  userId: string;
  edit: TriggerEdit;
  tellSubmitter: Tell;
}

/** Acknowledges a trigger window's submission and reads it. Undefined when it was answered with a field error, or names no trigger. */
async function receiveTriggerWindow({
  ack,
  body,
  view,
}: WindowSubmission): Promise<TriggerWindowSubmission | undefined> {
  const edit = enteredTriggerEdit(view.state.values);
  if (blanksInstructions(edit)) {
    await ack({ response_action: 'errors', errors: BLANK_INSTRUCTIONS_ERROR });
    return undefined;
  }
  await ack();

  const origin = triggerWindowOrigin(view.private_metadata);
  if (!origin) {
    logger.warn('Slack', 'Ignoring a trigger window submission without its trigger');
    return undefined;
  }
  const userId = body.user.id;
  return { origin, userId, edit, tellSubmitter: tellIn(origin, userId) };
}

/** Shows a saved edit in the panel its window was opened from. A failure leaves the row stale, and is only logged. */
async function rewritePanelRow(origin: TriggerWindowOrigin, saved: Trigger): Promise<void> {
  if (!origin.channel || !origin.ts) return;
  try {
    const message = await fetchMessage(origin.channel, origin.ts, origin.thread_ts);
    const blocks = message && withTriggerTitle(message.blocks, saved);
    if (message && blocks) await updateMessage(origin.channel, origin.ts, message.text, blocks);
  } catch (error) {
    logger.warn('Slack', 'Could not update the panel an Edit window was opened from', error);
  }
}

/** Register the Approve and Deny buttons of a proposal's card with the approval window, and the Edit button of a running trigger with the window it opens. */
export function registerTriggerApprovalHandlers(boltApp: Pick<App, 'action' | 'view'>): void {
  boltApp.action<ButtonClick>(APPROVE_TRIGGER, async ({ action, ack, body }) => {
    await ack();

    if (!action.value) return;
    // An event routine's card also carries the digest of what it shows.
    const { triggerId, shown } = parseApprovalReference(action.value);
    const { userId, place, tell } = clickedCard(body);
    // The approval prompt was posted into a task thread; that task carries the
    // pending_trigger_id. Find it by the message thread so the same task-level
    // handler (shared with the CLI /approve path) runs.
    const threadId = place.thread_ts ?? place.ts;

    logger.server(`Approve clicked on trigger ${triggerId} by ${userId}`);

    try {
      // A card that still shows its proposal is approved from the window, where it can be edited first.
      if (await openTriggerApprovalWindow(triggerId, shown, body)) return;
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
          const stale = nothingApprovedCard({ reason: 'stale_card' }, userId);
          await updateTaskApprovalMessage(taskId, body, stale.text, stale.blocks);
          return;
        }
        if (approval.status === 'refused') {
          // The card stays: the proposal is still pending, and the right person may yet approve it.
          await tell(routineRefusalText(approval));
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
      let card: ResolvedCard;
      if (trigger) {
        card = approvedTriggerCard({ trigger, userId, inputs });
      } else {
        // Cards are never retracted, so a stale click is routine: read the real state.
        const found = whyNothingApproved(await loadTrigger(triggerId), shown !== undefined);
        const inputId = found.reason === 'already_on' ? controlledInput(found.trigger) : undefined;
        card = nothingApprovedCard(found, userId, inputId);
      }
      try {
        await updateTaskApprovalMessage(taskId, body, card.text, card.blocks);
      } catch (failure) {
        // The decision stands; only its card could not be rewritten.
        logger.warn(
          'Slack',
          `Could not rewrite the approval card of trigger ${triggerId}`,
          failure,
        );
        await tell(card.text);
      }
    } catch (error) {
      logger.error('Server', 'Error handling trigger approval', error);
      if (shown !== undefined)
        await tell(APPROVAL_FAILED_TEXT).catch((failure: unknown) =>
          logger.warn('Slack', 'Could not report a failed approval', failure),
        );
    }
  });

  boltApp.action<ButtonClick>('deny_trigger', async ({ action, ack, body }) => {
    await ack();

    const triggerId = action.value;
    if (!triggerId) return;
    const { userId, place } = clickedCard(body);
    const threadId = place.thread_ts ?? place.ts;

    logger.server(`Deny clicked on trigger ${triggerId} by ${userId}`);

    try {
      // Resolve before rendering: a stale card may hit an already-approved trigger.
      const taskId = threadId ? await findTaskByThread(threadId) : null;
      let denial: TriggerDenial;
      if (taskId) {
        const task = await Task.get(taskId);
        denial = await task.handleTriggerDenial(triggerId);
      } else {
        denial = await denyPendingTrigger(triggerId);
      }
      await updateTaskApprovalMessage(taskId, body, triggerDenialText(denial, userId));
      logger.server(`Trigger ${triggerId} deny resolved: ${denial.outcome}`);
    } catch (error) {
      logger.error('Server', 'Error handling trigger denial', error);
    }
  });

  boltApp.view<ViewSubmitAction>(APPROVE_TRIGGER, async (args) => {
    const submission = await receiveTriggerWindow(args);
    if (!submission) return;
    const { origin, userId, edit, tellSubmitter } = submission;
    logger.server(`Trigger ${origin.trigger_id} approval submitted by ${userId}`);

    let task: Task;
    let card: ResolvedCard;
    try {
      const threadId = origin.thread_ts ?? origin.ts;
      const taskId = threadId ? await findTaskByThread(threadId) : null;
      if (!taskId) {
        await tellSubmitter(TRIGGER_NOT_APPROVED_TEXT);
        return;
      }
      const mayChange = await isInternalEditor(userId);
      task = await Task.get(taskId);
      const approval = await task.approveTriggerWithEdit(
        { kind: 'slack_user', userId },
        origin.trigger_id,
        origin.digest,
        edit,
        mayChange,
      );
      if (approval.status === 'refused') {
        await tellSubmitter(
          approval.reason === 'may_not_change'
            ? CHANGE_NEEDS_MEMBER_TEXT
            : routineRefusalText(approval),
        );
        return;
      }
      if (approval.status === 'not_pending') {
        await tellSubmitter(TRIGGER_NOT_APPROVED_TEXT);
        return;
      }
      card = approvedTriggerCard({
        trigger: approval.trigger,
        userId,
        edited: approval.edited,
        inputs: approval,
      });
    } catch (error) {
      logger.error('Server', 'Error handling a trigger approval submission', error);
      await tellSubmitter(APPROVAL_FAILED_TEXT).catch((failure: unknown) =>
        logger.warn('Slack', 'Could not report a failed trigger approval', failure),
      );
      return;
    }
    // The routine is enabled by now, so a failed card update must not read as a failed approval.
    try {
      if (origin.channel && origin.ts)
        await task.updateSlackMessageSafely(origin.channel, origin.ts, card.text, card.blocks);
    } catch (error) {
      logger.error('Server', 'Error updating the card of an approved trigger', error);
      await tellSubmitter(card.text).catch((failure: unknown) =>
        logger.warn('Slack', 'Could not report an approved trigger', failure),
      );
    }
  });

  boltApp.action<ButtonClick>(EDIT_TRIGGER, async ({ action, ack, body }) => {
    await ack();

    const triggerId = action.value;
    if (!triggerId) return;
    const { userId, place, tell } = clickedCard(body);
    logger.server(`Edit clicked on trigger ${triggerId} by ${userId}`);

    try {
      const opening = await editOpening(triggerId, editPlace(place.channel, userId));
      if (opening.status !== 'open') {
        await tell(EDIT_NOT_OPENED_TEXT[opening.status]);
        return;
      }
      await openWindow(
        body.trigger_id,
        triggerWindowView('edit', opening.trigger, place),
        tell,
        EDIT_WINDOW_NOT_OPENED_TEXT,
      );
    } catch (error) {
      logger.error('Server', 'Error handling an Edit click on a trigger', error);
    }
  });

  boltApp.view<ViewSubmitAction>(EDIT_TRIGGER, async (args) => {
    const submission = await receiveTriggerWindow(args);
    if (!submission) return;
    const { origin, userId, edit, tellSubmitter } = submission;

    try {
      const mayChange = await isInternalEditor(userId);
      const result = await editLiveTrigger(
        origin.trigger_id,
        origin.digest,
        edit,
        mayChange,
        editPlace(origin.channel, userId),
      );
      if (result.status !== 'changed') {
        await tellSubmitter(NOT_CHANGED_TEXT[result.status]);
        return;
      }
      const saved = result.trigger;
      logger.server(`Trigger ${saved.id} edited by ${userId} (${result.changes.join('; ')})`);
      await announceTriggerChange(saved, 'edited', userId);
      if (!noticeLandsIn(saved, origin.channel)) await tellSubmitter(editedText(saved));
      await rewritePanelRow(origin, saved);
    } catch (error) {
      logger.error('Server', 'Error handling a trigger edit submission', error);
      await tellSubmitter(EDIT_NOT_SAVED_TEXT);
    }
  });
}
