import { describe, it, expect } from 'vitest';
import {
  argumentBlockId,
  describeEdits,
  editFields,
  editableInput,
  parseEditSubmission,
  type SubmittedField,
} from '../tool-call-edit.js';

function state(fields: SubmittedField[]): Record<string, Record<string, SubmittedField>> {
  return Object.fromEntries(
    fields.map((field, index) => [argumentBlockId(index), { [argumentBlockId(index)]: field }]),
  );
}

describe('editFields', () => {
  it('derives one field per argument, in key order, by value', () => {
    const input = {
      body: 'Hello',
      count: 3,
      ratio: -1.5,
      force: false,
      tags: ['a'],
      options: { dry: true },
      note: null,
      big: 1e21,
      long: 'x'.repeat(3001),
    };
    expect(editFields(input).map((f) => [f.key, f.kind])).toEqual([
      ['body', 'text'],
      ['count', 'number'],
      ['ratio', 'number'],
      ['force', 'boolean'],
      ['tags', 'json'],
      ['options', 'json'],
      ['note', 'fixed'],
      ['big', 'fixed'],
      ['long', 'fixed'],
    ]);
  });

  it('keeps JSON over the field cap read-only', () => {
    const [field] = editFields({ items: Array.from({ length: 1000 }, (_, i) => i) });
    expect(field.kind).toBe('fixed');
  });
});

describe('editableInput', () => {
  it('offers Edit for a plain object with an editable argument', () => {
    const input = { id: 'wf-1' };
    expect(editableInput(input)).toBe(input);
  });

  it.each([
    ['a non-object', 'text'],
    ['an array', ['a']],
    ['no arguments', {}],
    ['only fixed arguments', { note: null }],
    [
      'more than 25 arguments',
      Object.fromEntries(Array.from({ length: 26 }, (_, i) => [`a${i}`, i])),
    ],
    ['an input over 20000 characters', { a: 'x'.repeat(2000), b: 'y'.repeat(18100) }],
  ])('withholds it for %s', (_case, input) => {
    expect(editableInput(input)).toBeUndefined();
  });

  it('accepts exactly 25 arguments', () => {
    const input = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`a${i}`, i]));
    expect(editableInput(input)).toBe(input);
  });
});

describe('parseEditSubmission', () => {
  const INPUT = {
    body: 'Hello',
    count: 3,
    force: false,
    tags: ['a'],
    options: { dry: true },
    note: null,
  };

  it('parses every kind back and keeps fixed values and key order', () => {
    const result = parseEditSubmission(
      INPUT,
      state([
        { value: 'Hi' },
        { value: '4.5' },
        { selected_options: [{ value: 'true' }] },
        { value: '["a","b"]' },
        { value: '{"dry":false}' },
      ]),
    );
    expect(result).toEqual({
      status: 'valid',
      input: {
        body: 'Hi',
        count: 4.5,
        force: true,
        tags: ['a', 'b'],
        options: { dry: false },
        note: null,
      },
    });
    expect(result.status === 'valid' && Object.keys(result.input)).toEqual(Object.keys(INPUT));
  });

  it('reads an empty text box as an empty string', () => {
    expect(parseEditSubmission({ body: 'Hello' }, state([{ value: null }]))).toEqual({
      status: 'valid',
      input: { body: '' },
    });
  });

  it('answers field errors by positional block id', () => {
    const result = parseEditSubmission(
      INPUT,
      state([
        { value: 'Hi' },
        { value: '' },
        { selected_options: [] },
        { value: '{"not":"array"}' },
        { value: 'not json' },
      ]),
    );
    expect(result).toEqual({
      status: 'invalid',
      errors: {
        arg_1: 'Enter a number.',
        arg_3: 'Must stay a JSON array.',
        arg_4: 'Enter valid JSON.',
      },
    });
  });

  it('calls a submission missing an editable field a mismatch, not a default', () => {
    expect(parseEditSubmission({ body: 'Hello', force: true }, state([{ value: 'Hi' }]))).toEqual({
      status: 'mismatch',
    });
  });

  it.each([['Infinity'], ['abc']])('rejects the number %s', (value) => {
    expect(parseEditSubmission({ count: 1 }, state([{ value }])).status).toBe('invalid');
  });

  it('rejects an array where an object stood', () => {
    expect(parseEditSubmission({ options: {} }, state([{ value: '[]' }]))).toEqual({
      status: 'invalid',
      errors: { arg_0: 'Must stay a JSON object.' },
    });
  });

  it('keeps a __proto__ argument as an own value, never a prototype', () => {
    const input = Object.fromEntries([
      ['__proto__', 'x'],
      ['b', 'y'],
    ]);
    const result = parseEditSubmission(input, state([{ value: 'edited' }, { value: 'y' }]));
    if (result.status !== 'valid') throw new Error('expected a valid submission');
    expect(Object.getPrototypeOf(result.input)).toBe(Object.prototype);
    expect(Object.keys(result.input)).toEqual(['__proto__', 'b']);
    expect(JSON.stringify(result.input)).toBe('{"__proto__":"edited","b":"y"}');
  });
});

describe('describeEdits', () => {
  it('describes each changed argument by its kind and skips unchanged ones', () => {
    const original = { body: 'Ship it on Monday', count: 3, force: false, tags: ['a'], id: 'x' };
    const edited = { body: 'Ship it on Tuesday', count: 4, force: true, tags: ['b'], id: 'x' };
    expect(describeEdits(original, edited)).toEqual([
      { key: 'body', change: 'changed 4 of 17 characters, now 18' },
      { key: 'count', change: '3 → 4' },
      { key: 'force', change: 'false → true' },
      { key: 'tags', change: 'edited' },
    ]);
  });
});
