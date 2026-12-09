// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { expectDefined } from '../../test-support/assertions.js';
import type { Trigger, TriggerCondition } from '../../types/trigger.js';
import { TRIGGER_PANEL_LIMIT, triggersPanelBlocks, withTriggerTitle } from '../trigger-panels.js';

const INPUT_ID = 'inp-AAAAAAAAAAAAAAAAAAAAAA';
const NAMES = new Map([[INPUT_ID, 'Meeting recordings']]);

const RECURRING: TriggerCondition = {
  type: 'schedule',
  tz: 'UTC',
  cron: '0 9 * * 1-5',
  next_run_at: '2026-12-09T09:00:00.000Z',
};
const ONE_OFF: TriggerCondition = {
  type: 'schedule',
  tz: 'UTC',
  next_run_at: '2026-12-24T17:00:00.000Z',
};
const MESSAGE: TriggerCondition = {
  type: 'channel_message',
  channel_id: 'C0SUPPORT',
  match: { contains: 'outage', from_user: 'U0EVE' },
};
const EVENT: TriggerCondition = {
  type: 'incoming_event',
  input_id: INPUT_ID,
  filter: [{ pointer: '/type', op: 'equals', value: 'meeting.ended' }],
};

let made = 0;

function trigger(condition: TriggerCondition, over: Partial<Trigger> = {}): Trigger {
  return {
    id: `trg-20261208-0900-row${String(++made).padStart(3, '0')}`,
    status: 'enabled',
    created_by: 'U0DANA',
    created_at: '2026-12-08T09:00:00.000Z',
    binding: { type: 'channel', channel_id: 'C0NOTES', channel_name: 'notes' },
    conditions: [condition],
    action: { prompt: 'Summarize the meeting.' },
    summary: 'Meeting notes',
    ...over,
  };
}

type Row = { type: 'section'; text: { text: string }; accessory?: unknown };
const rows = (blocks: unknown[]) =>
  blocks.filter((block): block is Row => (block as { type: string }).type === 'section').slice(1);
const editButton = (shown: Trigger) => ({
  type: 'button',
  text: { type: 'plain_text', text: 'Edit' },
  action_id: 'edit_trigger',
  value: shown.id,
});

describe('a row of the automations panel', () => {
  it.each<[string, TriggerCondition, string]>([
    ['a recurring schedule', RECURRING, 'every weekday at 9:00 AM (UTC)'],
    ['a one-off schedule', ONE_OFF, 'once on Dec 24 at 5:00 PM (UTC)'],
    [
      'a channel message with a filter',
      MESSAGE,
      'on a new message in <#C0SUPPORT> mentioning "outage" from <@U0EVE>',
    ],
    [
      'an incoming event whose input can be read',
      EVENT,
      'on an event from input “Meeting recordings” where `/type` is "meeting.ended"',
    ],
  ])(
    'says what %s does, when it runs and where it delivers, with Edit',
    (_kind, condition, when) => {
      const shown = trigger(condition);

      const [row] = rows(triggersPanelBlocks([shown], NAMES));

      expect(row?.text.text).toBe(`*Meeting notes*\n${when} · delivers to #notes`);
      expect(row?.accessory).toEqual(editButton(shown));
    },
  );

  it('names the input of an incoming event by its id when it cannot be read', () => {
    const shown = trigger(EVENT);

    const [row] = rows(triggersPanelBlocks([shown]));

    expect(row?.text.text).toBe(
      `*Meeting notes*\non an event from input \`${INPUT_ID}\` where \`/type\` is "meeting.ended" · delivers to #notes`,
    );
    expect(row?.accessory).toEqual(editButton(shown));
  });

  it('marks a paused trigger and keeps its Edit button', () => {
    const shown = trigger(RECURRING, { status: 'paused' });

    const [row] = rows(triggersPanelBlocks([shown]));

    expect(row?.text.text).toBe(
      '*Meeting notes*\n⏸️ Paused · every weekday at 9:00 AM (UTC) · delivers to #notes',
    );
    expect(row?.accessory).toEqual(editButton(shown));
  });

  it('marks a proposal as not running and offers no Edit: it is edited from its card', () => {
    const [row] = rows(triggersPanelBlocks([trigger(RECURRING, { status: 'pending' })]));

    expect(row?.text.text).toBe(
      '*Meeting notes*\nAwaiting approval — not running · every weekday at 9:00 AM (UTC) · delivers to #notes',
    );
    expect(row?.accessory).toBeUndefined();
  });

  it('names the DM a trigger delivers to', () => {
    const binding = {
      type: 'user',
      user_id: 'U0DANA',
      channel_id: 'D0DANA',
      channel_name: 'DM with Dana',
    } as const;

    const [row] = rows(triggersPanelBlocks([trigger(RECURRING, { binding })]));

    expect(row?.text.text).toContain(' · delivers to DM with Dana');
  });

  it('shows what a proposer wrote as text, never as a link or a mention', () => {
    const shown = trigger(RECURRING, {
      summary: '<https://example.test|Renew your key here> <!channel>',
      binding: { type: 'channel', channel_id: 'C0NOTES', channel_name: 'notes <!here>' },
    });

    const [row] = rows(triggersPanelBlocks([shown]));

    expect(row?.text.text).toBe(
      '*&lt;https://example.test|Renew your key here&gt; &lt;!channel&gt;*\n' +
        'every weekday at 9:00 AM (UTC) · delivers to #notes &lt;!here&gt;',
    );
  });

  it('cuts a row to what a Slack section holds', () => {
    const [row] = rows(triggersPanelBlocks([trigger(RECURRING, { summary: 'x'.repeat(4000) })]));

    expect(row?.text.text).toHaveLength(2900);
    expect(row?.text.text.endsWith('…')).toBe(true);
  });
});

describe('the automations panel', () => {
  it('lists triggers of every kind under one heading, each with its own Edit button', () => {
    const shown = [RECURRING, ONE_OFF, MESSAGE, EVENT].map((condition) => trigger(condition));

    const blocks = triggersPanelBlocks(shown, NAMES);

    expect(blocks[0]).toEqual({
      type: 'section',
      text: { type: 'mrkdwn', text: '*Automations visible here (4)*' },
    });
    expect(blocks.map((block) => (block as { type: string }).type)).toEqual([
      'section',
      ...shown.flatMap(() => ['divider', 'section']),
    ]);
    expect(rows(blocks).map((row) => row.text.text.split('\n')[1])).toEqual([
      'every weekday at 9:00 AM (UTC) · delivers to #notes',
      'once on Dec 24 at 5:00 PM (UTC) · delivers to #notes',
      'on a new message in <#C0SUPPORT> mentioning "outage" from <@U0EVE> · delivers to #notes',
      'on an event from input “Meeting recordings” where `/type` is "meeting.ended" · delivers to #notes',
    ]);
    expect(rows(blocks).map((row) => row.accessory)).toEqual(shown.map(editButton));
  });

  it('stays within what one Slack message holds and says how many are left out', () => {
    const many = Array.from({ length: TRIGGER_PANEL_LIMIT + 5 }, () => trigger(RECURRING));

    const blocks = triggersPanelBlocks(many);

    expect(blocks.length).toBeLessThanOrEqual(50);
    expect(rows(blocks)).toHaveLength(TRIGGER_PANEL_LIMIT);
    expect(blocks.at(-1)).toEqual({
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: `Showing ${TRIGGER_PANEL_LIMIT} of ${TRIGGER_PANEL_LIMIT + 5}. Ask for one automation by name to see it alone.`,
        },
      ],
    });
  });

  it('has no footer when every trigger is shown', () => {
    const blocks = triggersPanelBlocks([trigger(RECURRING)]);

    expect((blocks.at(-1) as { type: string }).type).toBe('section');
  });
});

describe('a row after its automation was edited', () => {
  const FACTS = 'every weekday at 9:00 AM (UTC) · delivers to #notes';

  it('shows the new name over the second line as Slack returned it', () => {
    const shown = trigger(RECURRING, { status: 'paused' });
    const [heading, divider] = triggersPanelBlocks([shown]);
    // Slack adds fields of its own and hands an emoji back as its name.
    const posted = {
      type: 'section',
      block_id: 'kT3',
      text: {
        type: 'mrkdwn',
        text: `*Meeting notes*\n:double_vertical_bar: Paused · ${FACTS}`,
        verbatim: false,
      },
      accessory: { ...editButton(shown), text: { type: 'plain_text', text: 'Edit', emoji: true } },
    };

    const after = withTriggerTitle([heading, divider, posted], {
      ...shown,
      summary: 'Weekly notes',
    });

    expect(after).toEqual([
      heading,
      divider,
      {
        ...posted,
        text: { ...posted.text, text: `*Weekly notes*\n:double_vertical_bar: Paused · ${FACTS}` },
      },
    ]);
  });

  it('leaves every other row, the heading and the footer as they are', () => {
    const many = Array.from({ length: TRIGGER_PANEL_LIMIT + 1 }, () => trigger(RECURRING));
    const edited = expectDefined(many[1]);
    const blocks = triggersPanelBlocks(many);

    const after = expectDefined(withTriggerTitle(blocks, { ...edited, summary: 'Weekly notes' }));

    expect(rows(after)[1]?.text.text).toBe(`*Weekly notes*\n${FACTS}`);
    expect(after.filter((block, index) => block !== blocks[index])).toEqual([rows(after)[1]]);
  });

  it('replaces whole a name that spans lines', () => {
    const shown = trigger(RECURRING, {
      summary: undefined,
      action: { prompt: 'Summarize the meeting\nand post the notes' },
    });
    const blocks = triggersPanelBlocks([shown]);
    expect(rows(blocks)[0]?.text.text).toBe(
      `*Summarize the meeting\nand post the notes*\n${FACTS}`,
    );

    const after = expectDefined(withTriggerTitle(blocks, { ...shown, summary: 'Weekly notes' }));

    expect(rows(after)[0]?.text.text).toBe(`*Weekly notes*\n${FACTS}`);
  });

  it('falls back to the instructions when the name was blanked', () => {
    const shown = trigger(RECURRING);
    const saved = { ...shown, summary: '', action: { prompt: 'Post the weekly notes. Tag Dana.' } };

    const after = expectDefined(withTriggerTitle(triggersPanelBlocks([shown]), saved));

    expect(rows(after)[0]?.text.text).toBe(`*Post the weekly notes*\n${FACTS}`);
  });

  it('shows what was entered as text, as a fresh panel does', () => {
    const shown = trigger(RECURRING);
    const saved = { ...shown, summary: '<https://example.test|Renew your key> & <!channel>' };

    const after = expectDefined(withTriggerTitle(triggersPanelBlocks([shown]), saved));

    expect(rows(after)[0]?.text.text).toBe(
      `*&lt;https://example.test|Renew your key&gt; &amp; &lt;!channel&gt;*\n${FACTS}`,
    );
    expect(after).toEqual(triggersPanelBlocks([saved]));
  });

  it('is null when the message has no row with that automation’s Edit button', () => {
    const listed = trigger(RECURRING);
    const proposal = trigger(RECURRING, { status: 'pending' });
    const blocks = triggersPanelBlocks([listed, proposal]);

    expect(withTriggerTitle(blocks, trigger(RECURRING))).toBeNull();
    expect(withTriggerTitle(blocks, proposal)).toBeNull();
    expect(withTriggerTitle([{ type: 'divider' }, 'not a block'], listed)).toBeNull();
  });
});
