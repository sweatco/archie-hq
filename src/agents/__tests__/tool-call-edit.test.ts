import { describe, it, expect } from 'vitest';
import {
  describeEdits,
  editFields,
  editableInput,
  parseEditedInput,
  type EnteredValue,
} from '../tool-call-edit.js';

const entered = (values: Record<string, EnteredValue>) => new Map(Object.entries(values));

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

describe('parseEditedInput', () => {
  const INPUT = {
    body: 'Hello',
    count: 3,
    force: false,
    tags: ['a'],
    options: { dry: true },
    note: null,
  };

  it('parses every kind back and keeps fixed values and key order', () => {
    const result = parseEditedInput(
      INPUT,
      entered({
        options: '{"dry":false}',
        body: 'Hi',
        count: ' 4.5 ',
        force: true,
        tags: '["a","b"]',
        note: 'ignored',
      }),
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

  it('takes an empty text as an empty string', () => {
    expect(parseEditedInput({ body: 'Hello' }, entered({ body: '' }))).toEqual({
      status: 'valid',
      input: { body: '' },
    });
  });

  it('keeps a text stored with CR line breaks when it is entered as the field showed it', () => {
    const input = { body: 'a\r\nb\rc' };
    expect(parseEditedInput(input, entered({ body: 'a\nb\nc' }))).toEqual({
      status: 'valid',
      input,
    });
    expect(parseEditedInput(input, entered({ body: 'a\nb\nX' }))).toEqual({
      status: 'valid',
      input: { body: 'a\nb\nX' },
    });
  });

  it('answers errors by argument name', () => {
    const result = parseEditedInput(
      INPUT,
      entered({
        body: 'Hi',
        count: '',
        force: false,
        tags: '{"not":"array"}',
        options: 'not json',
      }),
    );
    expect(result).toEqual({
      status: 'invalid',
      errors: new Map([
        ['count', 'Enter a number.'],
        ['tags', 'Must stay a JSON array.'],
        ['options', 'Enter valid JSON.'],
      ]),
    });
  });

  it.each([
    ['is missing', { body: 'Hi' }],
    ['is text where a checkbox stood', { body: 'Hi', force: 'true' }],
    ['is a checkbox where text stood', { body: true, force: true }],
  ])('calls it a mismatch, not a default, when an editable argument %s', (_case, values) => {
    expect(parseEditedInput({ body: 'Hello', force: true }, entered(values))).toEqual({
      status: 'mismatch',
    });
  });

  it.each([['Infinity'], ['abc']])('rejects the number %s', (count) => {
    expect(parseEditedInput({ count: 1 }, entered({ count })).status).toBe('invalid');
  });

  it('rejects an array where an object stood', () => {
    expect(parseEditedInput({ options: {} }, entered({ options: '[]' }))).toEqual({
      status: 'invalid',
      errors: new Map([['options', 'Must stay a JSON object.']]),
    });
  });

  it('keeps a __proto__ argument as an own value, never a prototype', () => {
    const input = Object.fromEntries([
      ['__proto__', 'x'],
      ['b', 'y'],
    ]);
    const result = parseEditedInput(
      input,
      new Map([
        ['__proto__', 'edited'],
        ['b', 'y'],
      ]),
    );
    if (result.status !== 'valid') throw new Error('expected a valid input');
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
      { key: 'body', change: 'edited' },
      { key: 'count', change: '3 → 4' },
      { key: 'force', change: 'false → true' },
      { key: 'tags', change: 'edited' },
    ]);
  });
});
