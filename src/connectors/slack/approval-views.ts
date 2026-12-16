// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What Slack shows of an approval that can be edited: the tool-call window, the automation window that approves a
 * proposal or edits a running trigger, the card once a click resolved it, and what the approver is told.
 * Presentation only. The handlers in tool-approval-handlers.ts and trigger-approval-handlers.ts call the decisions.
 */
import type { KnownBlock, ModalView } from '@slack/web-api';
import { z } from 'zod';
import {
  MAX_FIELD_LENGTH,
  editFields,
  shownText,
  type EditField,
  type EnteredValue,
} from '../../agents/tool-call-edit.js';
import { inputControlBlocks } from '../../system/input-panels.js';
import {
  routineRefusalText,
  type RoutineInputs,
  type TriggerApproval,
  type TriggerDenial,
} from '../../system/routine-approval.js';
import { routineDigest, type NothingApproved } from '../../system/routine-review.js';
import {
  MAX_EDITABLE_PROMPT,
  shownSummary,
  type LiveTriggerEdit,
  type TriggerEdit,
} from '../../system/trigger-edit.js';
import { EDIT_TRIGGER } from '../../system/trigger-panels.js';
import {
  buildTriggerApprovalBlocks,
  triggerWhat,
  triggerWhen,
  triggerWhere,
} from '../../system/trigger-scheduler.js';
import type { Trigger } from '../../types/trigger.js';
import type { EditOpening } from './trigger-edit-window.js';

/** Each is a button's action id and the callback id of the window it opens. */
export const APPROVE_TOOL_CALL = 'approve_tool_call';
export const APPROVE_TRIGGER = 'approve_trigger';

/** A window's submitted fields as Slack reports them: block id, then action id. */
export type WindowState = Record<
  string,
  Record<string, { value?: string | null; selected_options?: unknown[] }>
>;

/** Where the clicked card is, so a window's outcome can be shown there. */
export interface CardPlace {
  channel?: string;
  ts?: string;
  thread_ts?: string;
}

const cardPlaceSchema = {
  channel: z.string().optional(),
  ts: z.string().optional(),
  thread_ts: z.string().optional(),
};

function decoded<T>(schema: z.ZodType<T>, privateMetadata: string): T | undefined {
  try {
    return schema.parse(JSON.parse(privateMetadata));
  } catch {
    return undefined;
  }
}

function clip(text: string, cap: number): string {
  return text.length > cap ? `${text.slice(0, cap - 1)}…` : text;
}

// ---- Tool call ----

export const TOOL_CALL_NOT_APPROVED_TEXT =
  '⚠️ Nothing was approved — the approval request changed, expired, or was already resolved.';

export const CHANGE_NEEDS_MEMBER_TEXT =
  'Only a member of this workspace can change the values, so nothing was approved. ' +
  'Click Approve again and leave them as they are.';

export const WINDOW_NOT_OPENED_TEXT =
  '⚠️ The approval window could not open, so nothing was approved. Click Approve again.';

export const STALE_TOOL_APPROVAL_TEXT =
  '⚠️ This approval prompt is stale — the pending request changed, expired, or was already resolved. ' +
  'Nothing ran, and the task was not resumed — ping the thread if it is still needed.';

export const toolCallApprovedText = (userId: string, edited = false) =>
  `✅ *Tool call approved${edited ? ' with edits' : ''}* by <@${userId}>`;

export const toolCallDeniedText = (userId: string) => `❌ *Tool call denied* by <@${userId}>`;

const toolCallOriginSchema = z.object({
  task_id: z.string(),
  digest: z.string(),
  requested_at: z.string(),
  ...cardPlaceSchema,
});
export type ToolCallWindowOrigin = z.infer<typeof toolCallOriginSchema>;

export function toolCallWindowOrigin(privateMetadata: string): ToolCallWindowOrigin | undefined {
  return decoded(toolCallOriginSchema, privateMetadata);
}

/** Block ids are positional so an argument name never reaches Slack's id space. */
function argumentBlockId(index: number): string {
  return `arg_${index}`;
}

export function toolCallWindowView(
  call: { taskId: string; digest: string },
  editable: { heading: string; input: Record<string, unknown>; requestedAt: string },
  place: CardPlace,
): ModalView {
  const origin: ToolCallWindowOrigin = {
    task_id: call.taskId,
    digest: call.digest,
    requested_at: editable.requestedAt,
    ...place,
  };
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
          ...(field.value ? { initial_value: shownText(field.value) } : {}),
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

/** What the window's submitter entered for the call's arguments, by argument name. An argument whose field the window lacks is left out. */
export function enteredArguments(
  input: Record<string, unknown>,
  state: WindowState,
): Map<string, EnteredValue> {
  const entered = new Map<string, EnteredValue>();
  for (const [index, field] of editFields(input).entries()) {
    const blockId = argumentBlockId(index);
    const submitted = state[blockId]?.[blockId];
    if (!submitted || field.kind === 'fixed') continue;
    entered.set(
      field.key,
      field.kind === 'boolean'
        ? (submitted.selected_options?.length ?? 0) > 0
        : (submitted.value ?? ''),
    );
  }
  return entered;
}

/** Errors by argument name, as the window takes them: by block id. */
export function argumentErrors(
  input: Record<string, unknown>,
  errors: ReadonlyMap<string, string>,
): Record<string, string> {
  const byBlock: Record<string, string> = {};
  for (const [index, field] of editFields(input).entries()) {
    const error = errors.get(field.key);
    if (error !== undefined) byBlock[argumentBlockId(index)] = error;
  }
  return byBlock;
}

// ---- Automation ----

export const TRIGGER_NOT_APPROVED_TEXT =
  '⚠️ Nothing was approved — this proposal was already approved, declined or replaced.';

export const APPROVAL_FAILED_TEXT = 'The approval could not be processed. Please try again.';

/** What the person whose approval of a proposal was refused is told. */
export function triggerRefusalText(
  refusal: Extract<TriggerApproval, { status: 'refused' }>,
): string {
  return refusal.reason === 'may_not_change'
    ? CHANGE_NEEDS_MEMBER_TEXT
    : routineRefusalText(refusal);
}

export const EDIT_WINDOW_NOT_OPENED_TEXT =
  '⚠️ The window could not open, so nothing was changed. Click Edit again.';

export const EDIT_NOT_SAVED_TEXT = '⚠️ The change could not be saved. Click Edit again.';

// Where it runs is not named: the conversation may not see it.
const NOT_VISIBLE_TEXT = "This automation can't be edited from this conversation.";

/** What an Edit window's submitter is told when nothing was saved. */
export const NOT_CHANGED_TEXT: Record<
  Exclude<LiveTriggerEdit['status'], 'changed'> | Exclude<EditOpening['status'], 'open'>,
  string
> = {
  unchanged: 'Nothing was changed.',
  refused: 'Only a member of this workspace can change an automation, so nothing was changed.',
  not_visible: NOT_VISIBLE_TEXT,
  gone: 'ℹ️ Nothing was changed — this automation no longer exists.',
};

/** What an Edit click is told when its window does not open. */
export const EDIT_NOT_OPENED_TEXT: Record<Exclude<EditOpening['status'], 'open'>, string> = {
  gone: 'ℹ️ This automation no longer exists, so there is nothing to change.',
  not_visible: NOT_VISIBLE_TEXT,
};

/** For the submitter alone, when the notice of their edit is not posted where they made it. */
export const editedText = (trigger: Trigger) => `✏️ Automation updated — *${triggerWhat(trigger)}*`;

const TRIGGER_WHAT_BLOCK = 'what';
const TRIGGER_PROMPT_BLOCK = 'instructions';

export const BLANK_INSTRUCTIONS_ERROR = { [TRIGGER_PROMPT_BLOCK]: 'Instructions cannot be empty.' };

const triggerOriginSchema = z.object({ trigger_id: z.string(), ...cardPlaceSchema });
export type TriggerWindowOrigin = z.infer<typeof triggerOriginSchema>;

export function triggerWindowOrigin(privateMetadata: string): TriggerWindowOrigin | undefined {
  return decoded(triggerOriginSchema, privateMetadata);
}

/** An approval is checked against what its window showed; a save to a running trigger is not. */
const proposalOriginSchema = triggerOriginSchema.extend({ digest: z.string() });
export type ProposalWindowOrigin = z.infer<typeof proposalOriginSchema>;

export function proposalWindowOrigin(privateMetadata: string): ProposalWindowOrigin | undefined {
  return decoded(proposalOriginSchema, privateMetadata);
}

const TRIGGER_WINDOWS = {
  approve: {
    callbackId: APPROVE_TRIGGER,
    title: 'Approve automation',
    submit: 'Approve',
    hint: 'To change when or where it runs, ask Archie in the thread.',
  },
  edit: {
    callbackId: EDIT_TRIGGER,
    title: 'Edit automation',
    submit: 'Save',
    hint: 'To change when or where it runs, ask Archie.',
  },
} as const;

/** The window that approves a proposed trigger, or edits a running one: its summary and instructions. */
export function triggerWindowView(
  mode: keyof typeof TRIGGER_WINDOWS,
  trigger: Trigger,
  place: CardPlace,
): ModalView {
  const { callbackId, title, submit, hint } = TRIGGER_WINDOWS[mode];
  const origin: TriggerWindowOrigin | ProposalWindowOrigin = {
    trigger_id: trigger.id,
    ...(mode === 'approve' ? { digest: routineDigest(trigger) } : {}),
    ...place,
  };
  const prompt = shownText(trigger.action.prompt);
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
  const summary = shownSummary(trigger);
  return {
    type: 'modal',
    callback_id: callbackId,
    title: { type: 'plain_text', text: title },
    submit: { type: 'plain_text', text: submit },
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
      { type: 'context', elements: [{ type: 'mrkdwn', text: hint }] },
    ],
  };
}

/** What the window's submitter entered. Instructions too long for the window are not part of the edit. */
export function enteredTriggerEdit(state: WindowState): TriggerEdit {
  const prompt = state[TRIGGER_PROMPT_BLOCK]?.[TRIGGER_PROMPT_BLOCK]?.value;
  return {
    summary: state[TRIGGER_WHAT_BLOCK]?.[TRIGGER_WHAT_BLOCK]?.value ?? '',
    ...(typeof prompt === 'string' ? { prompt } : {}),
  };
}

interface ApprovedTrigger {
  trigger: Trigger;
  userId: string;
  edited?: boolean;
  inputs?: RoutineInputs;
}

/** What a card is rewritten to. No blocks leaves it without buttons. */
export interface ResolvedCard {
  text: string;
  blocks: unknown[];
}

/** The card of an approved trigger, with the input controls when an event routine was linked to an owned input. */
export function approvedTriggerCard({
  trigger,
  userId,
  edited = false,
  inputs,
}: ApprovedTrigger): ResolvedCard {
  const verb = edited ? 'Approved with edits' : 'Approved';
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

/** The card of an Approve click that approved nothing. `inputId` is the input whose controls a routine that is already on keeps. */
export function nothingApprovedCard(
  found: NothingApproved,
  userId: string,
  inputId?: string,
): ResolvedCard {
  switch (found.reason) {
    case 'already_on': {
      const text = `✅ *${triggerWhat(found.trigger)}* is already on — this was an earlier prompt for the same automation, so nothing changed.`;
      return { text, blocks: inputId ? inputControlBlocks(text, inputId) : [] };
    }
    case 'already_paused':
      return {
        text: `ℹ️ *${triggerWhat(found.trigger)}* was already approved and is currently paused — this was an earlier prompt for it, so nothing changed. Ask me to resume it if you want it running.`,
        blocks: [],
      };
    case 'gone':
      return {
        text: `ℹ️ This proposal is no longer around — it was withdrawn or replaced, so nothing was set up.`,
        blocks: [],
      };
    case 'old_card':
      return {
        text: `ℹ️ This card is out of date, so nothing was set up. Ask me to post the review again.`,
        blocks: [],
      };
    case 'stale_card':
      return {
        text: `ℹ️ ${routineRefusalText({ status: 'refused', reason: 'stale_card' })}`,
        blocks: [],
      };
    case 'still_pending': {
      const text = `⚠️ Approved by <@${userId}>, but the automation couldn't be enabled — Archie could not confirm it can deliver to its conversation. Click Approve again, or ask me to propose it again.`;
      // Still pending: keep the buttons so it can be approved later.
      return { text, blocks: buildTriggerApprovalBlocks(found.trigger, text) };
    }
  }
}

/** What the card of a proposal says after a Decline click. */
export function triggerDenialText(denial: TriggerDenial, userId: string): string {
  if (denial.outcome === 'withdrawn') {
    return `❌ Declined by <@${userId}> — no automation was set up.`;
  }
  if (denial.outcome === 'already_live') {
    return denial.status === 'paused'
      ? `ℹ️ This proposal was already approved and is currently paused, so nothing was declined. Ask me to remove it if you want it gone.`
      : `ℹ️ This proposal was already approved and is running, so nothing was declined. Ask me to pause or remove it instead.`;
  }
  return `ℹ️ This proposal is no longer around — nothing to decline.`;
}
