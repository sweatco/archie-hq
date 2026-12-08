/**
 * Editing a gated MCP call before approving it: which arguments can be edited,
 * how a submitted edit is parsed back, and how the change is described.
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

/** Block ids are positional so an argument name never reaches Slack's id space. */
export function argumentBlockId(index: number): string {
  return `arg_${index}`;
}

/** The submitted state of one modal field, as Slack reports it. */
export interface SubmittedField {
  value?: string | null;
  selected_options?: unknown[];
}

export type EditSubmission =
  | { status: 'valid'; input: Record<string, unknown> }
  | { status: 'invalid'; errors: Record<string, string> }
  /** The window does not have this call's fields, so it was built for another request. */
  | { status: 'mismatch' };

type ParsedField = { value: unknown } | { error: string };

function parseField(field: EditField, submitted: SubmittedField | undefined): ParsedField {
  switch (field.kind) {
    case 'fixed':
      return { value: field.value };
    case 'boolean':
      return { value: (submitted?.selected_options?.length ?? 0) > 0 };
    case 'text':
      return { value: submitted?.value ?? '' };
    case 'number': {
      const raw = submitted?.value?.trim() ?? '';
      const number = Number(raw);
      return raw && Number.isFinite(number) ? { value: number } : { error: 'Enter a number.' };
    }
    case 'json': {
      let parsed: unknown;
      try {
        parsed = JSON.parse(submitted?.value ?? '');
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
 * Parse a submitted edit against the stored input. The result has exactly the
 * stored arguments in their order: a submission changes values, never keys.
 */
export function parseEditSubmission(
  input: Record<string, unknown>,
  state: Record<string, Record<string, SubmittedField>>,
): EditSubmission {
  const errors: Record<string, string> = {};
  const entries: [string, unknown][] = [];
  for (const [index, field] of editFields(input).entries()) {
    const blockId = argumentBlockId(index);
    const submitted = state[blockId]?.[blockId];
    if (!submitted && field.kind !== 'fixed') return { status: 'mismatch' };
    const parsed = parseField(field, submitted);
    if ('error' in parsed) errors[blockId] = parsed.error;
    entries.push([field.key, 'error' in parsed ? field.value : parsed.value]);
  }
  if (Object.keys(errors).length > 0) return { status: 'invalid', errors };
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
