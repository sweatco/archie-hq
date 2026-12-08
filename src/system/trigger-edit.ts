// SPDX-License-Identifier: AGPL-3.0-or-later
/** Editing a proposed trigger from its approval card: its summary and, when short enough, its instructions. */
import { MAX_FIELD_LENGTH, levenshtein } from '../agents/tool-call-edit.js';
import type { Trigger } from '../types/trigger.js';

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
