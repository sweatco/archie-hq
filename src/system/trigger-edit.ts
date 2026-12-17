// SPDX-License-Identifier: AGPL-3.0-or-later
/** Editing a trigger from its window, before approval or while it runs: its summary and, when short enough, its instructions. */
import { shownText } from '../agents/tool-call-edit.js';
import type { Trigger } from '../types/trigger.js';
import { deindexTrigger, indexTrigger } from './trigger-scheduler.js';
import { loadTrigger, updateLiveTrigger } from './trigger-store.js';

/** An empty summary leaves the trigger without one; no prompt means the instructions were not editable. */
export interface TriggerEdit {
  summary: string;
  prompt?: string;
}

/** The summary as the window's single-line field shows it: line breaks, and the whitespace around them, as one space. */
export function shownSummary(trigger: Trigger): string {
  const lines = (trigger.summary ?? '').split(/[\r\n]+/);
  return lines
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' ');
}

/** The summary the window showed beside the one the edit enters, unless they are the same. */
function editedSummary(
  trigger: Trigger,
  edit: TriggerEdit,
): { before: string; after: string } | undefined {
  const before = shownSummary(trigger);
  const after = edit.summary.trim();
  return before === after ? undefined : { before, after };
}

/** The edit's instructions, unless they are what the window showed. Blank instructions are no edit. */
function editedPrompt(trigger: Trigger, edit: TriggerEdit): string | undefined {
  if (edit.prompt === undefined || !edit.prompt.trim()) return undefined;
  const unchanged = shownText(edit.prompt) === shownText(trigger.action.prompt);
  return unchanged ? undefined : edit.prompt;
}

/** One entry per field the edit changes, for the audit finding. Empty when nothing changed. */
export function triggerEditChanges(trigger: Trigger, edit: TriggerEdit): string[] {
  const changes: string[] = [];
  const summary = editedSummary(trigger, edit);
  if (summary) changes.push(`summary: "${summary.before}" → "${summary.after}"`);
  if (editedPrompt(trigger, edit) !== undefined) changes.push('instructions: edited');
  return changes;
}

/** A field entered as the window showed it keeps its stored value byte for byte. */
export function applyTriggerEdit(trigger: Trigger, edit: TriggerEdit): void {
  const summary = editedSummary(trigger, edit);
  if (summary) trigger.summary = summary.after || undefined;
  const prompt = editedPrompt(trigger, edit);
  if (prompt !== undefined) trigger.action.prompt = prompt;
}

/** A window may not blank the instructions it lets its approver edit. */
export function blanksInstructions(edit: TriggerEdit): boolean {
  return edit.prompt !== undefined && !edit.prompt.trim();
}

export type LiveTriggerEdit =
  | { status: 'changed'; trigger: Trigger; changes: string[] }
  | { status: 'unchanged' }
  /** The edit changes the trigger, and whoever made it may not change it. */
  | { status: 'refused' }
  /** No record, or still a proposal. */
  | { status: 'gone' };

/**
 * Saves an edit to an approved trigger and gives the scheduler the new record. Nothing is written unless the
 * edit changes the trigger and `mayChange` allows it. The last save wins: the summary and instructions are
 * written over whatever the record holds by then.
 */
export async function editLiveTrigger(
  id: string,
  edit: TriggerEdit,
  mayChange: boolean,
): Promise<LiveTriggerEdit> {
  const trigger = await loadTrigger(id);
  if (!trigger || trigger.status === 'pending') return { status: 'gone' };
  const changes = triggerEditChanges(trigger, edit);
  if (changes.length === 0) return { status: 'unchanged' };
  if (!mayChange) return { status: 'refused' };
  const saved = await updateLiveTrigger(id, (stored) => applyTriggerEdit(stored, edit));
  if (!saved) return { status: 'gone' };
  // The scheduler fires from its in-memory copy.
  if (saved.status === 'enabled') indexTrigger(saved);
  else deindexTrigger(saved.id);
  return { status: 'changed', trigger: saved, changes };
}
