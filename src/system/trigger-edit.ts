// SPDX-License-Identifier: AGPL-3.0-or-later
/** Editing a trigger from its window, before approval or while it runs: its summary and, when short enough, its instructions. */
import { MAX_FIELD_LENGTH, levenshtein } from '../agents/tool-call-edit.js';
import type { Trigger } from '../types/trigger.js';
import { routineDigest } from './routine-review.js';
import { deindexTrigger, indexTrigger } from './trigger-scheduler.js';
import { loadTrigger, updateLiveTriggerUnless } from './trigger-store.js';
import { triggerVisibleFrom, type TriggerOrigin } from './trigger-visibility.js';

export const MAX_EDITABLE_PROMPT = MAX_FIELD_LENGTH;

/** An empty summary leaves the trigger without one; no prompt means the instructions were not editable. */
export interface TriggerEdit {
  summary: string;
  prompt?: string;
}

function editedSummary(edit: TriggerEdit): string | undefined {
  return edit.summary.trim() || undefined;
}

/** One entry per field the edit changes, for the audit finding. Empty when nothing changed. */
export function triggerEditChanges(trigger: Trigger, edit: TriggerEdit): string[] {
  const changes: string[] = [];
  const before = trigger.summary?.trim() ?? '';
  const after = editedSummary(edit) ?? '';
  if (before !== after) changes.push(`summary: "${before}" → "${after}"`);
  const prompt = trigger.action.prompt;
  if (edit.prompt !== undefined && edit.prompt !== prompt) {
    changes.push(
      `instructions: changed ${levenshtein(prompt, edit.prompt)} of ${prompt.length} characters, now ${edit.prompt.length}`,
    );
  }
  return changes;
}

export function applyTriggerEdit(trigger: Trigger, edit: TriggerEdit): void {
  const summary = editedSummary(edit);
  if ((trigger.summary?.trim() ?? '') !== (summary ?? '')) trigger.summary = summary;
  if (edit.prompt !== undefined) trigger.action.prompt = edit.prompt;
}

/** A window may not blank the instructions it lets its approver edit. */
export function blanksInstructions(edit: TriggerEdit): boolean {
  return edit.prompt !== undefined && !edit.prompt.trim();
}

/** The conversation an edit comes from, and how a channel's current privacy is read for it. */
export interface EditPlace {
  origin: TriggerOrigin;
  resolvePrivacy: (channelId: string) => Promise<boolean>;
}

export type EditOpening =
  | { status: 'open'; trigger: Trigger }
  | { status: 'gone' }
  /** The conversation may not list it. */
  | { status: 'not_visible' };

/**
 * Whether the window that edits a trigger opens from a conversation. Only a running trigger is edited there, and
 * only where a list may show it: the window shows its instructions.
 */
export async function editOpening(
  id: string,
  { origin, resolvePrivacy }: EditPlace,
): Promise<EditOpening> {
  const trigger = await loadTrigger(id);
  if (!trigger || trigger.status === 'pending') return { status: 'gone' };
  // The conversation a trigger runs in sees it whatever the channel's privacy, so nothing is looked up.
  const visible =
    origin.channelId === trigger.binding.channel_id ||
    (await triggerVisibleFrom(trigger, origin, resolvePrivacy));
  return visible ? { status: 'open', trigger } : { status: 'not_visible' };
}

/** Whether the notice of a change to a trigger is posted in that conversation. A DM-bound trigger posts none. */
export function noticeLandsIn(trigger: Trigger, channelId: string | undefined): boolean {
  return trigger.binding.type === 'channel' && trigger.binding.channel_id === channelId;
}

export type LiveTriggerEdit =
  | { status: 'changed'; trigger: Trigger; changes: string[] }
  | { status: 'unchanged' }
  /** The edit changes the trigger, and whoever made it may not change it. */
  | { status: 'refused' }
  /** The trigger is no longer what the window showed. */
  | { status: 'changed_since' }
  | { status: 'not_visible' }
  | { status: 'gone' };

/**
 * Saves an edit to an approved trigger from the window whose digest is `shown`, and gives the scheduler the
 * new record. Nothing is written unless the trigger is still visible from where the window was opened, the edit
 * changes it and `mayChange` allows it.
 */
export async function editLiveTrigger(
  id: string,
  shown: string,
  edit: TriggerEdit,
  mayChange: boolean,
  from: EditPlace,
): Promise<LiveTriggerEdit> {
  const opening = await editOpening(id, from);
  if (opening.status !== 'open') return opening;
  let changes: string[] = [];
  const update = await updateLiveTriggerUnless(id, (stored) => {
    if (routineDigest(stored) !== shown) return 'changed_since';
    changes = triggerEditChanges(stored, edit);
    if (changes.length === 0) return 'unchanged';
    if (!mayChange) return 'refused';
    applyTriggerEdit(stored, edit);
    return undefined;
  });
  if (update.outcome === 'gone') return { status: 'gone' };
  if (update.outcome === 'refused') return { status: update.reason };
  // The scheduler fires from its in-memory copy.
  if (update.trigger.status === 'enabled') indexTrigger(update.trigger);
  else deindexTrigger(update.trigger.id);
  return { status: 'changed', trigger: update.trigger, changes };
}
