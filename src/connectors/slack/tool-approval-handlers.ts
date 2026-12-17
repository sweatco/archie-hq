// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The Slack handlers of a tool call's approval: its Approve and Deny buttons, and the window Approve opens for
 * a call whose arguments can be edited. Each reads through approval-views.ts, calls one decision and shows its
 * outcome. The rules are the decision's.
 */
import type { App, ViewSubmitAction } from '@slack/bolt';
import { editableToolApproval } from '../../agents/tool-approval-gate.js';
import { parseEditedInput } from '../../agents/tool-call-edit.js';
import { logger } from '../../system/logger.js';
import { loadMetadata } from '../../tasks/persistence.js';
import { Task } from '../../tasks/task.js';
import { clickedCard, openWindow, tellIn, type ButtonClick } from './approval-interaction.js';
import {
  APPROVAL_FAILED_TEXT,
  APPROVE_TOOL_CALL,
  CHANGE_NEEDS_MEMBER_TEXT,
  STALE_TOOL_APPROVAL_TEXT,
  TOOL_CALL_NOT_APPROVED_TEXT,
  argumentErrors,
  enteredArguments,
  toolCallApprovedText,
  toolCallDeniedText,
  toolCallWindowOrigin,
  toolCallWindowView,
  type ToolCallWindowOrigin,
} from './approval-views.js';
import { getUserInfo, isExternalUser, isInternalMemoryUser } from './client.js';

/** Parse a tool-approval button value (`<taskId>|<digest>`). */
function parseToolApprovalButtonValue(value: string): { taskId: string; digest: string } {
  const pipe = value.indexOf('|');
  if (pipe === -1) return { taskId: value, digest: '' };
  return { taskId: value.slice(0, pipe), digest: value.slice(pipe + 1) };
}

type Approver = { id: string; name: string };

/**
 * Resolve who acts, from one lookup: the approver for attribution, and whether they may change a value, which
 * only a confirmed member of this workspace may. Never blocks resolution.
 */
async function resolveSubmitter(
  userId: string,
): Promise<{ approver: Approver | undefined; mayChange: boolean }> {
  try {
    const info = await getUserInfo(userId);
    const mayChange = isInternalMemoryUser(info);
    if (isExternalUser(info)) {
      logger.system(
        `Tool-call approver ${userId} is external/guest — identity omitted from the finding`,
      );
      return { approver: undefined, mayChange };
    }
    return { approver: { id: userId, name: info.realName }, mayChange };
  } catch (error) {
    logger.warn('Slack', `Failed to resolve tool-call approver ${userId}`, error);
    return { approver: { id: userId, name: userId }, mayChange: false };
  }
}

/** Resolve the clicker for attribution; never blocks resolution. */
async function resolveApprover(userId: string | undefined): Promise<Approver | undefined> {
  return userId ? (await resolveSubmitter(userId)).approver : undefined;
}

// Before an approval window opens, only what is on this host is read: Slack gives a click three seconds.

/** Takes an Approve click on a tool call that can be edited by opening its window. False when the call cannot be edited, so the click approves it as it is. */
async function openToolCallWindow(
  taskId: string,
  digest: string,
  body: ButtonClick,
): Promise<boolean> {
  const metadata = await loadMetadata(taskId);
  const editable = editableToolApproval(metadata?.pending_tool_approval, digest);
  if (!editable) return false;
  const { userId, place, tell } = clickedCard(body);
  logger.server(
    `Approve clicked by ${userId} on an editable tool call for task ${taskId} (${digest})`,
  );
  await openWindow(body.trigger_id, toolCallWindowView({ taskId, digest }, editable, place), tell);
  return true;
}

/** The pending call a window was opened for, while it can still be edited. */
async function editableCall(origin: ToolCallWindowOrigin) {
  try {
    const metadata = await loadMetadata(origin.task_id);
    return editableToolApproval(
      metadata?.pending_tool_approval,
      origin.digest,
      origin.requested_at,
    );
  } catch (error) {
    logger.error('Server', 'Error reading the task for a tool-call approval window', error);
    return undefined;
  }
}

/**
 * Register the MCP tool-call approve/deny button handlers and the approval window's submission.
 *
 * Same shape and same trust model as the merge pair: any workspace member who
 * can see the prompt may resolve it — identity is resolved for the audit
 * finding only, and an external/guest clicker still resolves with their
 * identity omitted, mirroring edit mode and merge. Only changing a value in the
 * window needs a confirmed member. The Task method's atomic
 * read-compare-clear on the digest is the single verification point.
 */
export function registerToolApprovalHandlers(boltApp: Pick<App, 'action' | 'view'>): void {
  boltApp.action<ButtonClick>(APPROVE_TOOL_CALL, async ({ action, ack, body }) => {
    await ack();

    const { taskId, digest } = parseToolApprovalButtonValue(String(action.value ?? ''));
    const userId = body.user?.id || 'unknown';

    try {
      // A call whose arguments can be edited is approved from the window.
      if (await openToolCallWindow(taskId, digest, body)) return;
      logger.server(`Tool call approved by ${userId} for task ${taskId} (${digest})`);
      const approver = await resolveApprover(userId !== 'unknown' ? userId : undefined);
      const task = await Task.get(taskId);
      const disposition = await task.handleToolCallApproval(approver, digest);

      if (body.channel?.id && body.message?.ts) {
        const text =
          disposition === 'resolved' ? toolCallApprovedText(userId) : STALE_TOOL_APPROVAL_TEXT;
        await task.updateSlackMessageSafely(body.channel.id, body.message.ts, text, []);
      }
    } catch (error) {
      logger.error('Server', 'Error handling tool-call approval', error);
    }
  });

  boltApp.action<ButtonClick>('deny_tool_call', async ({ action, ack, body }) => {
    await ack();

    const { taskId, digest } = parseToolApprovalButtonValue(String(action.value ?? ''));
    const userId = body.user?.id || 'unknown';
    logger.server(`Tool call denied by ${userId} for task ${taskId} (${digest})`);

    try {
      const task = await Task.get(taskId);
      const disposition = await task.handleToolCallDenial(digest);

      if (body.channel?.id && body.message?.ts) {
        const text =
          disposition === 'resolved' ? toolCallDeniedText(userId) : STALE_TOOL_APPROVAL_TEXT;
        await task.updateSlackMessageSafely(body.channel.id, body.message.ts, text, []);
      }
    } catch (error) {
      logger.error('Server', 'Error handling tool-call denial', error);
    }
  });

  boltApp.view<ViewSubmitAction>(APPROVE_TOOL_CALL, async ({ ack, body, view }) => {
    const origin = toolCallWindowOrigin(view.private_metadata);
    // Field errors can only be answered in the ack, so the values are parsed first, against the call on disk.
    const editable = origin && (await editableCall(origin));
    const edited =
      editable &&
      parseEditedInput(editable.input, enteredArguments(editable.input, view.state.values));
    if (editable && edited?.status === 'invalid') {
      await ack({
        response_action: 'errors',
        errors: argumentErrors(editable.input, edited.errors),
      });
      return;
    }
    await ack();

    if (!origin) {
      logger.warn('Slack', 'Ignoring a tool-call approval submission without its task');
      return;
    }
    const userId = body.user.id;
    const tellSubmitter = tellIn(origin, userId);
    if (edited?.status !== 'valid') {
      await tellSubmitter(TOOL_CALL_NOT_APPROVED_TEXT);
      return;
    }
    logger.server(
      `Tool-call approval submitted by ${userId} for task ${origin.task_id} (${origin.digest})`,
    );

    try {
      const { approver, mayChange } = await resolveSubmitter(userId);
      const task = await Task.get(origin.task_id);
      const outcome = await task.handleToolCallApproval(approver, origin.digest, {
        input: edited.input,
        requestedAt: origin.requested_at,
        mayChange,
      });
      // The window outlives the card's buttons: a stale submission must not overwrite another resolution.
      if (outcome === 'stale' || outcome === 'refused') {
        await tellSubmitter(
          outcome === 'refused' ? CHANGE_NEEDS_MEMBER_TEXT : TOOL_CALL_NOT_APPROVED_TEXT,
        );
        return;
      }
      if (origin.channel && origin.ts) {
        const text = toolCallApprovedText(userId, outcome === 'edited');
        // Approved by now, so a failed card update must not read as a failed approval.
        try {
          await task.updateSlackMessageSafely(origin.channel, origin.ts, text, []);
        } catch (failure) {
          logger.warn('Slack', 'Could not rewrite the card of an approved tool call', failure);
          await tellSubmitter(text);
        }
      }
    } catch (error) {
      logger.error('Server', 'Error handling a tool-call approval submission', error);
      await tellSubmitter(APPROVAL_FAILED_TEXT);
    }
  });
}
