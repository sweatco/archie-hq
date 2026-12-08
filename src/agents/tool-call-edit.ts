/**
 * Editing a gated MCP call before approving it: which arguments can be edited,
 * how the entered values are parsed back, and how the change is described.
 * See docs/architecture/tool-approvals.md#editing-before-approving.
 */

import { isDeepStrictEqual } from 'util';

/** Slack's cap on a `plain_text_input`. */
export const MAX_FIELD_LENGTH = 3000;
const MAX_ARGUMENTS = 25;
const MAX_INPUT_LENGTH = 20000;
const PLAIN_DECIMAL = /^-?\d+(\.\d+)?$/;

type JsonContainer = unknown[] | Record<string, unknown>;

export type EditField =
  | { kind: 'text'; key: string; value: string }
  | { kind: 'number'; key: string; value: number }
  | { kind: 'boolean'; key: string; value: boolean }
  | { kind: 'json'; key: string; value: JsonContainer; json: string }
  | { kind: 'fixed'; key: string; value: unknown };

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function editField(key: string, value: unknown): EditField {
  if (typeof value === 'string' && value.length <= MAX_FIELD_LENGTH) {
    return { kind: 'text', key, value };
  }
  if (typeof value === 'number' && PLAIN_DECIMAL.test(String(value))) {
    return { kind: 'number', key, value };
  }
  if (typeof value === 'boolean') return { kind: 'boolean', key, value };
  if (Array.isArray(value) || isPlainObject(value)) {
    const json = JSON.stringify(value, null, 2);
    if (json.length <= MAX_FIELD_LENGTH) return { kind: 'json', key, value, json };
  }
  return { kind: 'fixed', key, value };
}

/** One field per top-level argument, in the call's own key order. */
export function editFields(input: Record<string, unknown>): EditField[] {
  return Object.entries(input).map(([key, value]) => editField(key, value));
}

/** The call's input when the approver may edit it; otherwise undefined. */
export function editableInput(toolInput: unknown): Record<string, unknown> | undefined {
  if (!isPlainObject(toolInput)) return undefined;
  const count = Object.keys(toolInput).length;
  if (count === 0 || count > MAX_ARGUMENTS) return undefined;
  if (JSON.stringify(toolInput).length > MAX_INPUT_LENGTH) return undefined;
  if (editFields(toolInput).every((field) => field.kind === 'fixed')) return undefined;
  return toolInput;
}

/** What the approver entered for one argument: a checkbox for a boolean, text for every other kind. */
export type EnteredValue = string | boolean;

export type EditedInput =
  | { status: 'valid'; input: Record<string, unknown> }
  /** One message per argument name. */
  | { status: 'invalid'; errors: Map<string, string> }
  /** An editable argument has no entered value of its kind, so the values were entered for another request. */
  | { status: 'mismatch' };

type ParsedField = { value: unknown } | { error: string };
type TextEntryField = Extract<EditField, { kind: 'text' | 'number' | 'json' }>;

function parseText(field: TextEntryField, text: string): ParsedField {
  switch (field.kind) {
    case 'text':
      return { value: text };
    case 'number': {
      const raw = text.trim();
      const number = Number(raw);
      return raw && Number.isFinite(number) ? { value: number } : { error: 'Enter a number.' };
    }
    case 'json': {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return { error: 'Enter valid JSON.' };
      }
      if (Array.isArray(field.value)) {
        return Array.isArray(parsed) ? { value: parsed } : { error: 'Must stay a JSON array.' };
      }
      return isPlainObject(parsed) ? { value: parsed } : { error: 'Must stay a JSON object.' };
    }
  }
}

/**
 * Parse the values entered for a call, keyed by argument name, against its stored input. The result has
 * exactly the stored arguments in their order: an edit changes values, never keys.
 */
export function parseEditedInput(
  input: Record<string, unknown>,
  entered: ReadonlyMap<string, EnteredValue>,
): EditedInput {
  const errors = new Map<string, string>();
  const entries: [string, unknown][] = [];
  for (const field of editFields(input)) {
    if (field.kind === 'fixed') {
      entries.push([field.key, field.value]);
      continue;
    }
    const value = entered.get(field.key);
    let parsed: ParsedField;
    if (field.kind === 'boolean') {
      if (typeof value !== 'boolean') return { status: 'mismatch' };
      parsed = { value };
    } else {
      if (typeof value !== 'string') return { status: 'mismatch' };
      parsed = parseText(field, value);
    }
    if ('error' in parsed) errors.set(field.key, parsed.error);
    entries.push([field.key, 'error' in parsed ? field.value : parsed.value]);
  }
  if (errors.size > 0) return { status: 'invalid', errors };
  return { status: 'valid', input: Object.fromEntries(entries) };
}

/** One line per argument whose value the edit changed, for the audit finding. */
export function describeEdits(
  original: Record<string, unknown>,
  edited: Record<string, unknown>,
): { key: string; change: string }[] {
  const changes: { key: string; change: string }[] = [];
  for (const field of editFields(original)) {
    const next = edited[field.key];
    if (isDeepStrictEqual(field.value, next)) continue;
    if (field.kind === 'text' && typeof next === 'string') {
      const distance = levenshtein(field.value, next);
      changes.push({
        key: field.key,
        change: `changed ${distance} of ${field.value.length} characters, now ${next.length}`,
      });
    } else if (field.kind === 'number' || field.kind === 'boolean') {
      changes.push({ key: field.key, change: `${String(field.value)} → ${String(next)}` });
    } else {
      changes.push({ key: field.key, change: 'edited' });
    }
  }
  return changes;
}

export function levenshtein(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const substitution = previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1);
      current[j] = Math.min(current[j - 1] + 1, previous[j] + 1, substitution);
    }
    previous = current;
  }
  return previous[b.length];
}
