// SPDX-License-Identifier: AGPL-3.0-or-later
/** What Slack shows of a list of triggers: the panel, and the Edit button of an approved one. */
import { z } from 'zod';
import type { Trigger } from '../types/trigger.js';
import { plain } from './routine-review.js';
import { triggerWhat, triggerWhen, triggerWhere } from './trigger-scheduler.js';

/** The Edit button's action id and the callback id of the window it opens. */
export const EDIT_TRIGGER = 'edit_trigger';

/** A message holds 50 blocks; each trigger takes two. */
export const TRIGGER_PANEL_LIMIT = 20;

// Slack limits a section's text to 3,000 characters.
const ROW_TEXT_MAX = 2900;

const markdown = (text: string) => ({ type: 'mrkdwn' as const, text });

/** The button carries an id only; whether its window opens is decided when it is clicked. */
const editButton = (triggerId: string) => ({
  type: 'button' as const,
  text: { type: 'plain_text' as const, text: 'Edit' },
  action_id: EDIT_TRIGGER,
  value: triggerId,
});

const STATE_WORD: Record<Trigger['status'], string | undefined> = {
  enabled: undefined,
  paused: '⏸️ Paused',
  pending: 'Awaiting approval — not running',
};

function rowText(trigger: Trigger, facts: string): string {
  const text = `*${plain(triggerWhat(trigger))}*\n${facts}`;
  return text.length > ROW_TEXT_MAX ? `${text.slice(0, ROW_TEXT_MAX - 1)}…` : text;
}

function panelRow(trigger: Trigger, inputNames: ReadonlyMap<string, string>): unknown {
  const facts = [
    STATE_WORD[trigger.status],
    triggerWhen(trigger, inputNames),
    `delivers to ${plain(triggerWhere(trigger))}`,
  ].filter((fact) => fact !== undefined);
  return {
    type: 'section',
    text: markdown(rowText(trigger, facts.join(' · '))),
    // A proposal is approved, and edited, from its card.
    ...(trigger.status === 'pending' ? {} : { accessory: editButton(trigger.id) }),
  };
}

/** `inputNames` names the inputs that event triggers listen to; one without an entry is shown by its id. */
export function triggersPanelBlocks(
  triggers: Trigger[],
  inputNames: ReadonlyMap<string, string> = new Map(),
): unknown[] {
  const shown = triggers.slice(0, TRIGGER_PANEL_LIMIT);
  const blocks: unknown[] = [
    { type: 'section', text: markdown(`*Automations visible here (${triggers.length})*`) },
  ];
  for (const trigger of shown) blocks.push({ type: 'divider' }, panelRow(trigger, inputNames));
  if (shown.length < triggers.length)
    blocks.push({
      type: 'context',
      elements: [
        markdown(
          `Showing ${shown.length} of ${triggers.length}. Ask for one automation by name to see it alone.`,
        ),
      ],
    });
  return blocks;
}

const editButtonSchema = z
  .object({ action_id: z.literal(EDIT_TRIGGER), value: z.string() })
  .passthrough();
const panelRowSchema = z
  .object({
    type: z.literal('section'),
    text: z.object({ text: z.string() }).passthrough(),
    accessory: editButtonSchema,
  })
  .passthrough();

/** The blocks with that trigger's row saying what it does now, over its facts as posted. Null when the message has no row for it. */
export function withTriggerTitle(blocks: unknown[], trigger: Trigger): unknown[] | null {
  let changed = false;
  const next = blocks.map((block) => {
    const row = panelRowSchema.safeParse(block);
    if (!row.success || row.data.accessory.value !== trigger.id) return block;
    changed = true;
    // The facts are the last line: a title that fell back to the instructions can span several.
    const facts = row.data.text.text.split('\n').slice(1).at(-1) ?? '';
    return { ...row.data, text: { ...row.data.text, text: rowText(trigger, facts) } };
  });
  return changed ? next : null;
}
