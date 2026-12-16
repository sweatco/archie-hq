// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { routineDigest } from '../../../system/routine-review.js';
import { triggerWhen, triggerWhere } from '../../../system/trigger-scheduler.js';
import { expectDefined } from '../../../test-support/assertions.js';
import type { Trigger } from '../../../types/trigger.js';
import {
  BLANK_INSTRUCTIONS_ERROR,
  EDIT_NOT_OPENED_TEXT,
  EDIT_NOT_SAVED_TEXT,
  EDIT_WINDOW_NOT_OPENED_TEXT,
  NOT_CHANGED_TEXT,
  STALE_TOOL_APPROVAL_TEXT,
  approvedTriggerCard,
  argumentErrors,
  editedText,
  enteredArguments,
  enteredTriggerEdit,
  nothingApprovedCard,
  proposalWindowOrigin,
  toolCallApprovedText,
  toolCallDeniedText,
  toolCallWindowOrigin,
  toolCallWindowView,
  triggerDenialText,
  triggerRefusalText,
  triggerWindowOrigin,
  triggerWindowView,
} from '../approval-views.js';

const PLACE = { channel: 'C0NOTES', ts: '1722250000.000100', thread_ts: '1722249000.000100' };

describe('the tool-call window', () => {
  const INPUT = {
    body: 'Ship it on Monday',
    count: 2,
    force: false,
    pinned: true,
    tags: ['a'],
    options: { dry: true },
    note: null,
  };
  const REQUESTED_AT = '2026-12-08T09:00:00.000Z';
  const view = toolCallWindowView(
    { taskId: 'task-1', digest: 'digest-1' },
    { heading: 'Send a note', input: INPUT, requestedAt: REQUESTED_AT },
    PLACE,
  );

  it('says what is approved and what approving does', () => {
    expect(view).toMatchObject({
      callback_id: 'approve_tool_call',
      title: { text: 'Approve tool call' },
      submit: { text: 'Approve' },
      close: { text: 'Cancel' },
    });
    expect(view.blocks.slice(0, 2)).toMatchObject([
      { type: 'section', text: { text: 'Send a note' } },
      {
        type: 'context',
        elements: [{ text: 'Runs once with these values. Change any of them before approving.' }],
      },
    ]);
  });

  it('renders one field per argument, by its kind', () => {
    expect(view.blocks.slice(2)).toMatchObject([
      {
        block_id: 'arg_0',
        optional: true,
        label: { text: 'body' },
        element: { type: 'plain_text_input', initial_value: 'Ship it on Monday', max_length: 3000 },
      },
      {
        block_id: 'arg_1',
        label: { text: 'count' },
        element: { type: 'number_input', is_decimal_allowed: true, initial_value: '2' },
      },
      { block_id: 'arg_2', label: { text: 'force' }, element: { type: 'checkboxes' } },
      {
        block_id: 'arg_3',
        label: { text: 'pinned' },
        element: { type: 'checkboxes', initial_options: [{ value: 'true' }] },
      },
      {
        block_id: 'arg_4',
        label: { text: 'tags' },
        hint: { text: 'JSON array' },
        element: { type: 'plain_text_input', initial_value: '[\n  "a"\n]' },
      },
      {
        block_id: 'arg_5',
        label: { text: 'options' },
        hint: { text: 'JSON object' },
        element: { type: 'plain_text_input', initial_value: '{\n  "dry": true\n}' },
      },
      { type: 'section', block_id: 'arg_6', text: { text: 'note (not editable): null' } },
    ]);
    expect(view.blocks[4]).not.toHaveProperty('element.initial_options');
  });

  it('gives an empty text no initial value and an unnamed argument a label', () => {
    const { blocks } = toolCallWindowView(
      { taskId: 'task-1', digest: 'digest-1' },
      { heading: 'Send a note', input: { '': '' }, requestedAt: REQUESTED_AT },
      PLACE,
    );
    expect(blocks[2]).toMatchObject({ label: { text: '""' } });
    expect(blocks[2]).not.toHaveProperty('element.initial_value');
  });

  it('starts a text stored with CR line breaks with LF only', () => {
    const { blocks } = toolCallWindowView(
      { taskId: 'task-1', digest: 'digest-1' },
      { heading: 'Send a note', input: { body: 'a\r\nb\rc' }, requestedAt: REQUESTED_AT },
      PLACE,
    );
    expect(blocks[2]).toMatchObject({ element: { initial_value: 'a\nb\nc' } });
  });

  it('remembers the call, its request and the card, and reads them back', () => {
    expect(toolCallWindowOrigin(expectDefined(view.private_metadata))).toEqual({
      task_id: 'task-1',
      digest: 'digest-1',
      requested_at: REQUESTED_AT,
      ...PLACE,
    });
  });

  it.each([[''], ['not json'], ['{"task_id":"task-1"}']])(
    'reads no call from the metadata %j',
    (privateMetadata) => {
      expect(toolCallWindowOrigin(privateMetadata)).toBeUndefined();
    },
  );

  it('reads back what was entered, by argument name', () => {
    const state = {
      arg_0: { arg_0: { value: null } },
      arg_1: { arg_1: { value: '3' } },
      arg_2: { arg_2: { selected_options: [{ value: 'true' }] } },
      arg_3: { arg_3: { selected_options: [] } },
      arg_4: { arg_4: { value: '["a","b"]' } },
      arg_5: { arg_5: { value: '{"dry":false}' } },
      arg_6: { arg_6: { value: 'never read' } },
    };
    expect([...enteredArguments(INPUT, state)]).toEqual([
      ['body', ''],
      ['count', '3'],
      ['force', true],
      ['pinned', false],
      ['tags', '["a","b"]'],
      ['options', '{"dry":false}'],
    ]);
  });

  it('leaves out an argument whose field the window lacks', () => {
    const entered = enteredArguments(INPUT, { arg_0: { arg_0: { value: 'Hi' } } });
    expect([...entered.keys()]).toEqual(['body']);
  });

  it('puts each error on the block of its argument', () => {
    const errors = new Map([
      ['tags', 'Must stay a JSON array.'],
      ['count', 'Enter a number.'],
    ]);
    expect(argumentErrors(INPUT, errors)).toEqual({
      arg_1: 'Enter a number.',
      arg_4: 'Must stay a JSON array.',
    });
  });

  it('keeps an argument named __proto__ apart from the rest', () => {
    const input = Object.fromEntries<unknown>([
      ['__proto__', 'x'],
      ['count', 1],
    ]);
    const state = { arg_0: { arg_0: { value: 'edited' } }, arg_1: { arg_1: { value: 'abc' } } };
    expect([...enteredArguments(input, state)]).toEqual([
      ['__proto__', 'edited'],
      ['count', 'abc'],
    ]);
    expect(argumentErrors(input, new Map([['count', 'Enter a number.']]))).toEqual({
      arg_1: 'Enter a number.',
    });
  });

  it('says on the card who approved the call, and whether with edits', () => {
    expect(toolCallApprovedText('U0DANA')).toBe('✅ *Tool call approved* by <@U0DANA>');
    expect(toolCallApprovedText('U0DANA', true)).toBe(
      '✅ *Tool call approved with edits* by <@U0DANA>',
    );
  });

  it('says on the card who denied the call, and on a stale one that nothing ran', () => {
    expect(toolCallDeniedText('U0DANA')).toBe('❌ *Tool call denied* by <@U0DANA>');
    expect(STALE_TOOL_APPROVAL_TEXT).toBe(
      '⚠️ This approval prompt is stale — the pending request changed, expired, or was already resolved. ' +
        'Nothing ran, and the task was not resumed — ping the thread if it is still needed.',
    );
  });
});

function makeTrigger(over: Partial<Trigger> = {}): Trigger {
  return {
    id: 'trg-20261208-0900-notes1',
    status: 'enabled',
    created_by: 'U0DANA',
    created_at: '2026-12-08T09:00:00.000Z',
    binding: { type: 'channel', channel_id: 'C0NOTES', channel_name: 'notes' },
    conditions: [
      { type: 'schedule', tz: 'UTC', cron: '0 9 * * 1', next_run_at: '2026-12-14T09:00:00.000Z' },
    ],
    action: { prompt: 'Summarize the meeting.' },
    summary: 'Meeting notes',
    ...over,
  };
}

describe('the automation window', () => {
  const trigger = makeTrigger();

  it.each([
    [
      'approve',
      {
        callback_id: 'approve_trigger',
        title: { text: 'Approve automation' },
        submit: { text: 'Approve' },
        close: { text: 'Cancel' },
      },
      'To change when or where it runs, ask Archie in the thread.',
    ],
    [
      'edit',
      {
        callback_id: 'edit_trigger',
        title: { text: 'Edit automation' },
        submit: { text: 'Save' },
        close: { text: 'Cancel' },
      },
      'To change when or where it runs, ask Archie.',
    ],
  ] as const)('in %s mode says what submitting does', (mode, frame, hint) => {
    const view = triggerWindowView(mode, trigger, PLACE);
    expect(view).toMatchObject(frame);
    expect(view.blocks.at(-1)).toMatchObject({ type: 'context', elements: [{ text: hint }] });
  });

  it('opens with the summary and instructions to edit, and when and where it runs', () => {
    const { blocks } = triggerWindowView('edit', trigger, PLACE);
    expect(blocks.slice(0, 3)).toMatchObject([
      {
        type: 'input',
        block_id: 'what',
        optional: true,
        label: { text: 'What' },
        element: { action_id: 'what', initial_value: 'Meeting notes' },
      },
      {
        type: 'input',
        block_id: 'instructions',
        label: { text: 'Instructions' },
        element: {
          action_id: 'instructions',
          multiline: true,
          initial_value: 'Summarize the meeting.',
          max_length: 3000,
        },
      },
      {
        type: 'section',
        fields: [
          { text: `*When*\n${triggerWhen(trigger)}` },
          { text: `*Where*\n${triggerWhere(trigger)}` },
        ],
      },
    ]);
  });

  it('shows instructions too long to edit read-only', () => {
    const long = makeTrigger({ action: { prompt: 'x'.repeat(3001) } });
    const { blocks } = triggerWindowView('approve', long, PLACE);
    expect(blocks[1]).toMatchObject({
      type: 'section',
      text: {
        text: expect.stringMatching(/^Instructions \(too long to edit here\): x+…$/) as unknown,
      },
    });
    expect(blocks[1]).not.toHaveProperty('block_id');
  });

  it('sets no length limit of its own on the summary', () => {
    const summary = 'x'.repeat(180);
    const { blocks } = triggerWindowView('edit', makeTrigger({ summary }), PLACE);
    expect(blocks[0]).toMatchObject({ element: { initial_value: summary } });
    expect(blocks[0]).not.toHaveProperty('element.max_length');
  });

  it('starts the summary as one line and the instructions with LF only', () => {
    const stored = makeTrigger({
      summary: 'Daily\nsummary',
      action: { prompt: 'Summarize the day.\r\nKeep it short.' },
    });
    const { blocks } = triggerWindowView('edit', stored, PLACE);
    expect(blocks.slice(0, 2)).toMatchObject([
      { element: { initial_value: 'Daily summary' } },
      { element: { initial_value: 'Summarize the day.\nKeep it short.' } },
    ]);
  });

  it('leaves What empty for a trigger without a summary', () => {
    const { blocks } = triggerWindowView('approve', makeTrigger({ summary: undefined }), PLACE);
    expect(blocks[0]).not.toHaveProperty('element.initial_value');
  });

  it('remembers the trigger, what it showed and the card in approve mode, and reads them back', () => {
    const view = triggerWindowView('approve', trigger, { channel: 'C0NOTES' });
    expect(proposalWindowOrigin(expectDefined(view.private_metadata))).toEqual({
      trigger_id: trigger.id,
      digest: routineDigest(trigger),
      channel: 'C0NOTES',
    });
    expect(proposalWindowOrigin('{"digest":"d"}')).toBeUndefined();
    expect(proposalWindowOrigin(`{"trigger_id":"${trigger.id}"}`)).toBeUndefined();
  });

  it('remembers the trigger and the card in edit mode, not what it showed', () => {
    const view = triggerWindowView('edit', trigger, { channel: 'C0NOTES' });
    expect(JSON.parse(expectDefined(view.private_metadata))).toEqual({
      trigger_id: trigger.id,
      channel: 'C0NOTES',
    });
    expect(triggerWindowOrigin(expectDefined(view.private_metadata))).toEqual({
      trigger_id: trigger.id,
      channel: 'C0NOTES',
    });
    expect(triggerWindowOrigin('{"channel":"C0NOTES"}')).toBeUndefined();
  });

  it('reads back what was entered', () => {
    const state = {
      what: { what: { value: 'Meeting digest' } },
      instructions: { instructions: { value: 'Summarize it in three bullets.' } },
    };
    expect(enteredTriggerEdit(state)).toEqual({
      summary: 'Meeting digest',
      prompt: 'Summarize it in three bullets.',
    });
  });

  it('reads an emptied What as no summary, and no instructions where they were read-only', () => {
    expect(enteredTriggerEdit({ what: { what: { value: null } } })).toEqual({ summary: '' });
  });

  it('puts the error of blank instructions on their field', () => {
    expect(BLANK_INSTRUCTIONS_ERROR).toEqual({ instructions: 'Instructions cannot be empty.' });
  });
});

describe('the card of an approved automation', () => {
  const trigger = makeTrigger();
  const INPUT_ID = 'inp-AAAAAAAAAAAAAAAAAAAAAA';

  it('says who approved it, and with edits when there were any, with no button', () => {
    const card = (edited: boolean) => approvedTriggerCard({ trigger, userId: 'U0DANA', edited });
    expect(card(false)).toEqual({
      text: '✅ Approved by <@U0DANA> — *Meeting notes* is now on.',
      blocks: [],
    });
    expect(card(true)).toEqual({
      text: '✅ Approved with edits by <@U0DANA> — *Meeting notes* is now on.',
      blocks: [],
    });
  });

  it('offers the Settings button of a linked input and nothing else', () => {
    const inputs = { linked: [INPUT_ID], awaitingOperator: [], created: [] };
    const card = approvedTriggerCard({ trigger, userId: 'U0DANA', inputs });
    const [, actions] = card.blocks as [unknown, { elements: Array<{ action_id: string }> }];
    expect(actions.elements.map((button) => button.action_id)).toEqual(['input_settings']);
  });

  it('says who owns a new input and what waits for the operator', () => {
    const card = approvedTriggerCard({
      trigger,
      userId: 'U0DANA',
      inputs: { linked: [], awaitingOperator: [INPUT_ID], created: [INPUT_ID] },
    });
    expect(card.text).toBe(
      '✅ Approved by <@U0DANA> — *Meeting notes* is now on. <@U0DANA> owns its new input.' +
        ' It receives events once an operator links it to its input.',
    );
  });
});

describe('the card of an Approve click that approved nothing', () => {
  const trigger = makeTrigger();
  const INPUT_ID = 'inp-AAAAAAAAAAAAAAAAAAAAAA';

  it('says a routine is already on, with no button', () => {
    expect(nothingApprovedCard({ reason: 'already_on', trigger }, 'U0DANA')).toEqual({
      text: '✅ *Meeting notes* is already on — this was an earlier prompt for the same automation, so nothing changed.',
      blocks: [],
    });
  });

  it('keeps the Settings button of the input a routine that is already on controls', () => {
    const card = nothingApprovedCard({ reason: 'already_on', trigger }, 'U0DANA', INPUT_ID);
    const [line, actions] = card.blocks as [
      { text: { text: string } },
      { elements: Array<{ action_id: string; value: string }> },
    ];
    expect(line.text.text).toBe(card.text);
    expect(actions.elements.map((button) => [button.action_id, button.value])).toEqual([
      ['input_settings', INPUT_ID],
    ]);
  });

  it.each([
    [
      'the routine paused',
      { reason: 'already_paused', trigger },
      'ℹ️ *Meeting notes* was already approved and is currently paused — this was an earlier prompt for it, so nothing changed. Ask me to resume it if you want it running.',
    ],
    [
      'the proposal gone',
      { reason: 'gone' },
      'ℹ️ This proposal is no longer around — it was withdrawn or replaced, so nothing was set up.',
    ],
    [
      'an old card',
      { reason: 'old_card' },
      'ℹ️ This card is out of date, so nothing was set up. Ask me to post the review again.',
    ],
    [
      'a stale card',
      { reason: 'stale_card' },
      'ℹ️ This card is out of date: the proposal changed after it was posted. Use the newest card in this thread.',
    ],
  ] as const)('retires the card of a click that found %s', (_case, found, text) => {
    expect(nothingApprovedCard(found, 'U0DANA', INPUT_ID)).toEqual({ text, blocks: [] });
  });

  it('keeps the buttons of a proposal that is still pending, under what went wrong', () => {
    const pending = makeTrigger({ status: 'pending' });

    const card = nothingApprovedCard({ reason: 'still_pending', trigger: pending }, 'U0DANA');

    expect(card.text).toBe(
      "⚠️ Approved by <@U0DANA>, but the automation couldn't be enabled — Archie could not confirm it can deliver to its conversation. Click Approve again, or ask me to propose it again.",
    );
    const [notice] = card.blocks as [{ text: { text: string } }];
    expect(notice.text.text).toBe(card.text);
    const actions = card.blocks.at(-1) as { elements: Array<{ action_id: string }> };
    expect(actions.elements.map((button) => button.action_id)).toEqual([
      'approve_trigger',
      'deny_trigger',
    ]);
  });
});

describe('what the person whose approval was refused is told', () => {
  it.each([
    [
      'they may not change the proposal',
      'may_not_change',
      'Only a member of this workspace can change the values, so nothing was approved. Click Approve again and leave them as they are.',
    ],
    [
      'the routine can no longer deliver',
      'destination',
      'This routine can no longer deliver to its conversation, so it was not enabled.',
    ],
  ] as const)('says that %s', (_case, reason, text) => {
    expect(triggerRefusalText({ status: 'refused', reason })).toBe(text);
  });
});

describe('the card of a Decline click', () => {
  it.each([
    [
      'withdrew the proposal',
      { outcome: 'withdrawn' },
      '❌ Declined by <@U0DANA> — no automation was set up.',
    ],
    [
      'found it running',
      { outcome: 'already_live', status: 'enabled' },
      'ℹ️ This proposal was already approved and is running, so nothing was declined. Ask me to pause or remove it instead.',
    ],
    [
      'found it paused',
      { outcome: 'already_live', status: 'paused' },
      'ℹ️ This proposal was already approved and is currently paused, so nothing was declined. Ask me to remove it if you want it gone.',
    ],
    [
      'found it gone',
      { outcome: 'not_found' },
      'ℹ️ This proposal is no longer around — nothing to decline.',
    ],
  ] as const)('says that declining %s', (_case, denial, text) => {
    expect(triggerDenialText(denial, 'U0DANA')).toBe(text);
  });
});

describe('what editing a running automation tells its author', () => {
  it('says why the window did not open, without naming where the automation runs', () => {
    expect(EDIT_NOT_OPENED_TEXT).toEqual({
      gone: 'ℹ️ This automation no longer exists, so there is nothing to change.',
      not_visible: "This automation can't be edited from this conversation.",
    });
    expect(EDIT_WINDOW_NOT_OPENED_TEXT).toBe(
      '⚠️ The window could not open, so nothing was changed. Click Edit again.',
    );
  });

  it('says why nothing was saved', () => {
    expect(NOT_CHANGED_TEXT).toEqual({
      unchanged: 'Nothing was changed.',
      refused: 'Only a member of this workspace can change an automation, so nothing was changed.',
      not_visible: "This automation can't be edited from this conversation.",
      gone: 'ℹ️ Nothing was changed — this automation no longer exists.',
    });
    expect(EDIT_NOT_SAVED_TEXT).toBe('⚠️ The change could not be saved. Click Edit again.');
  });

  it('confirms an edit to whoever made it', () => {
    expect(editedText(makeTrigger())).toBe('✏️ Automation updated — *Meeting notes*');
  });
});
