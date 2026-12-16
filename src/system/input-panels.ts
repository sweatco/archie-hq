// SPDX-License-Identifier: AGPL-3.0-or-later
/** What Slack shows of inputs: the panel that lists them, the Settings button, and the window it opens for an owner. */
import type { ActionsBlock, KnownBlock, ModalView, SectionBlock } from '@slack/web-api';
import { z } from 'zod';
import { senderKey } from '../incoming/authenticate.js';
import type { ConnectionStatus } from '../incoming/inputs.js';
import { keyedCallback } from '../incoming/receiver.js';
import { inputAuthSchema, type Input, type InputAuth } from '../incoming/types.js';
import { routineDestination, type InputListing } from './input-inventory.js';
import { plain } from './routine-review.js';
import { triggerWhat } from './trigger-scheduler.js';

export const INPUT_ACTIONS = {
  settings: 'input_settings',
  chooseConnection: 'input_choose_connection',
  showKey: 'input_show_key',
  checkConnection: 'input_check_connection',
  pause: 'input_pause',
  resume: 'input_resume',
  rotateKey: 'input_rotate_key',
  delete: 'input_delete',
} as const;

/** A message holds 50 blocks; each input takes two. */
export const PANEL_LIMIT = 20;

const plainText = (text: string) => ({ type: 'plain_text' as const, text });
const markdown = (text: string) => ({ type: 'mrkdwn' as const, text });

/** The button carries an id only; who may use it is decided when it is clicked. */
const settingsButton = (inputId: string, label = 'Settings') => ({
  type: 'button' as const,
  text: plainText(label),
  action_id: INPUT_ACTIONS.settings,
  value: inputId,
});

export type SettingsTarget = Pick<Input, 'id' | 'purpose'>;

// Slack limits a button's text to 75 characters.
const BUTTON_TEXT_MAX = 75;

function settingsLabel(input: SettingsTarget): string {
  const label = `Settings: ${input.purpose || input.id}`;
  return label.length > BUTTON_TEXT_MAX ? `${label.slice(0, BUTTON_TEXT_MAX - 1)}…` : label;
}

/** The line that replaces an approved routine's card, with a Settings button per input; several are told apart by their labels. */
export function inputControlBlocks(text: string, inputs: readonly SettingsTarget[]): unknown[] {
  // Slack refuses a block whose elements share an action_id, so each button gets its own.
  const rows = inputs.map((input) => ({
    type: 'actions',
    elements: [
      {
        ...settingsButton(input.id, inputs.length > 1 ? settingsLabel(input) : undefined),
        style: 'primary',
      },
    ],
  }));
  return [{ type: 'section', text: markdown(text) }, ...rows];
}

/** Slack renders this in the reader's own time zone and shows the fallback where it cannot. */
function slackTime(at: number): string {
  const fallback = new Date(at).toISOString().slice(0, 16).replace('T', ' ');
  return `<!date^${Math.floor(at / 1000)}^{date_short_pretty} at {time}|${fallback} UTC>`;
}

const inputTitle = (input: Input) => input.purpose || 'Input without a purpose';

const STATE_WORD: Record<Input['state'], string> = {
  enabled: 'Enabled',
  paused: '⏸️ Paused',
  deleted: 'Deleted',
};

function usesLines({ routines }: InputListing): string[] {
  if (routines.length === 0) return ['_Nothing takes its events yet_'];
  return routines.map(({ id, routine }) =>
    routine
      ? `• ${plain(triggerWhat(routine))} → ${
          // A DM's destination is a mention Archie built; a channel's name is whatever the proposer passed.
          routine.binding.type === 'channel'
            ? plain(routineDestination(routine))
            : routineDestination(routine)
        }${routine.status === 'enabled' ? '' : ` _(${routine.status})_`}`
      : `• A routine that no longer exists (\`${id}\`)`,
  );
}

function panelRow(listing: InputListing): unknown {
  const { input, latest } = listing;
  const facts = [
    STATE_WORD[input.state],
    input.owner ? `owned by <@${input.owner}>` : 'managed by the operator',
    latest ? `last delivery ${slackTime(latest.receivedAt)}` : 'no delivery yet',
  ];
  return {
    type: 'section',
    text: markdown([`*${inputTitle(input)}*`, facts.join(' · '), ...usesLines(listing)].join('\n')),
    // An input without an owner is the operator's alone, so Slack offers nothing to open.
    ...(input.owner ? { accessory: settingsButton(input.id) } : {}),
  };
}

export function inputsPanelBlocks(listings: InputListing[]): unknown[] {
  const shown = listings.slice(0, PANEL_LIMIT);
  const blocks: unknown[] = [
    {
      type: 'section',
      text: markdown(`*Incoming-event inputs visible here (${listings.length})*`),
    },
  ];
  for (const listing of shown) blocks.push({ type: 'divider' }, panelRow(listing));
  if (shown.length < listings.length)
    blocks.push({
      type: 'context',
      elements: [
        markdown(
          `Showing ${shown.length} of ${listings.length}. Ask for one input by name to see it alone.`,
        ),
      ],
    });
  return blocks;
}

function describeReceipt(receipt: NonNullable<ConnectionStatus['lastReceipt']>): string {
  const what =
    receipt.outcome === 'ignored'
      ? `not acted on: ${receipt.ignoredReason === 'paused' ? 'input paused' : 'filtered out or no routine'}`
      : receipt.outcome === 'open'
        ? 'starting its routine'
        : receipt.started
          ? 'handed to its routine'
          : 'its routine did not run';
  return `Last received ${slackTime(receipt.receivedAt)} · ${what}`;
}

function describeDeliveries(status: ConnectionStatus): string {
  const lines: string[] = [];
  if (!status.keyReadable) lines.push('⚠️ Key unreadable on the server');
  lines.push(status.lastReceipt ? describeReceipt(status.lastReceipt) : 'No deliveries yet');
  if (status.lastRefusedAt !== null)
    lines.push(`Last refused ${slackTime(status.lastRefusedAt)} · bad signature or key`);
  return lines.join('\n');
}

/** The message a Settings window was opened from, so a deletion can change that message. */
const settingsOriginSchema = z.object({
  channel_id: z.string(),
  ts: z.string(),
  thread_ts: z.string().optional(),
});
export type SettingsOrigin = z.infer<typeof settingsOriginSchema>;

const settingsMetadataSchema = z.object({ from: settingsOriginSchema.optional() });

export function settingsOrigin(privateMetadata: string): SettingsOrigin | undefined {
  try {
    return settingsMetadataSchema.parse(JSON.parse(privateMetadata)).from;
  } catch {
    return undefined;
  }
}

/** Undefined for anything but one of the menu's own options. */
export function chosenAuth(optionValue: string): InputAuth | undefined {
  return inputAuthSchema.safeParse(optionValue).data;
}

export interface SettingsPanel {
  input: Input;
  from?: SettingsOrigin;
  callback: { url: string } | { path: string };
  status: ConnectionStatus;
  /** Present only after the owner asked to see it. */
  key?: string;
  /** Shown in place of the key when it could not be shown. */
  keyNotice?: string;
  /** Shown under what the sender needs, after a change the owner should act on. */
  note?: string;
}

const WINDOW_TITLE = plainText('Input settings');

const CONNECTION_LABEL: Record<InputAuth, string> = {
  standard_webhooks: 'Signed Webhook',
  bearer: 'URL & Header',
  url: 'URL',
};
const URL_WARNING = 'Anyone who has this URL can send events.';
const MASKED = '••••••••••••••••';

/** Choosing an option changes what the input accepts, so the menu asks first. */
function connectionMenu(input: Input): ActionsBlock {
  const option = (auth: InputAuth) => ({ text: plainText(CONNECTION_LABEL[auth]), value: auth });
  return {
    type: 'actions',
    // A menu has no value of its own, so its block names the input.
    block_id: input.id,
    elements: [
      {
        type: 'static_select',
        action_id: INPUT_ACTIONS.chooseConnection,
        options: inputAuthSchema.options.map(option),
        initial_option: option(input.auth),
        confirm: {
          title: plainText('Change how the sender connects?'),
          text: plainText(
            'Deliveries sent the current way are refused at once. The sender needs the new values before its next delivery.',
          ),
          confirm: plainText('Change'),
          deny: plainText('Cancel'),
        },
      },
    ],
  };
}

function senderValues(
  auth: InputAuth,
  address: string,
  key: string,
): { address?: string; label?: string; holdsKey: string; reveal: string; warning?: string } {
  switch (auth) {
    case 'url':
      return { holdsKey: keyedCallback(address, key), reveal: 'Show URL', warning: URL_WARNING };
    case 'bearer':
      return {
        address,
        label: '*Header*',
        holdsKey: `Authorization: Bearer ${key}`,
        reveal: 'Show key',
      };
    case 'standard_webhooks':
      return { address, label: '*Signing secret*', holdsKey: key, reveal: 'Show key' };
  }
}

/** What the sender needs, with the key masked until the owner asks for it. */
function connectionBlocks(panel: SettingsPanel): KnownBlock[] {
  const { input, callback } = panel;
  const sender = senderValues(
    input.auth,
    'url' in callback ? callback.url : callback.path,
    panel.key ? senderKey(input.auth, panel.key) : MASKED,
  );
  // Slack shows the backticks themselves when text follows the closing one, so a mask sits inside its code span.
  const code = (value: string) => `\`${value}\``;
  const shown = !panel.key && panel.keyNotice ? panel.keyNotice : code(sender.holdsKey);
  const keySection: SectionBlock = {
    type: 'section',
    text: markdown(sender.label ? `${sender.label}\n${shown}` : shown),
  };
  if (!panel.key)
    keySection.accessory = {
      type: 'button',
      text: plainText(sender.reveal),
      action_id: INPUT_ACTIONS.showKey,
      value: input.id,
    };
  const notes = [sender.warning, panel.note].filter((note) => note !== undefined);

  const blocks: KnownBlock[] = [];
  if (sender.address) blocks.push({ type: 'section', text: markdown(code(sender.address)) });
  blocks.push(keySection);
  if (notes.length > 0)
    blocks.push({ type: 'context', elements: notes.map((note) => markdown(note)) });
  return blocks;
}

const routinesLeft = (count: number) => (count > 0 ? ' Its routine receives nothing more.' : '');

/**
 * The window an owner manages an input in. Slack shows a modal only to the person who opened it,
 * which is what makes it the one place a key may appear.
 */
export function settingsView(panel: SettingsPanel): ModalView {
  const { input, status } = panel;
  const title = `*${inputTitle(input)}*${input.state === 'enabled' ? '' : ` · ${STATE_WORD[input.state]}`}`;
  return {
    type: 'modal',
    title: WINDOW_TITLE,
    close: plainText('Close'),
    private_metadata: JSON.stringify({ from: panel.from }),
    blocks: [
      { type: 'section', text: markdown(title) },
      connectionMenu(input),
      ...connectionBlocks(panel),
      {
        type: 'section',
        text: markdown(describeDeliveries(status)),
        accessory: {
          type: 'button',
          text: plainText('Check again'),
          action_id: INPUT_ACTIONS.checkConnection,
          value: input.id,
        },
      },
      {
        type: 'actions',
        elements: [
          input.state === 'paused'
            ? {
                type: 'button',
                text: plainText('Resume'),
                action_id: INPUT_ACTIONS.resume,
                value: input.id,
              }
            : {
                type: 'button',
                text: plainText('Pause'),
                action_id: INPUT_ACTIONS.pause,
                value: input.id,
              },
          {
            type: 'button',
            text: plainText('Rotate key'),
            action_id: INPUT_ACTIONS.rotateKey,
            value: input.id,
            confirm: {
              title: plainText('Rotate the key?'),
              text: plainText(
                'The current key stops working at once. The sender needs the new one before its next delivery.',
              ),
              confirm: plainText('Rotate'),
              deny: plainText('Cancel'),
            },
          },
          {
            type: 'button',
            text: plainText('Delete'),
            action_id: INPUT_ACTIONS.delete,
            value: input.id,
            style: 'danger',
            confirm: {
              title: plainText('Delete this input?'),
              text: plainText(
                `“${inputTitle(input)}” stops accepting deliveries.${routinesLeft(
                  input.routines.length,
                )} This cannot be undone.`,
              ),
              confirm: plainText('Delete'),
              deny: plainText('Cancel'),
              style: 'danger',
            },
          },
        ],
      },
    ],
  };
}

export function settingsNoticeView(notice: string): ModalView {
  return {
    type: 'modal',
    title: WINDOW_TITLE,
    close: plainText('Close'),
    blocks: [{ type: 'section', text: markdown(notice) }],
  };
}

export function deletedNotice(input: Input): string {
  return `🗑️ *${inputTitle(input)}* was deleted.`;
}

const settingsButtonSchema = z
  .object({ action_id: z.literal(INPUT_ACTIONS.settings), value: z.string() })
  .passthrough();
const panelRowSchema = z
  .object({
    type: z.literal('section'),
    text: z.object({ text: z.string() }).passthrough(),
    accessory: settingsButtonSchema,
  })
  .passthrough();
const buttonRowSchema = z
  .object({ type: z.literal('actions'), elements: z.array(z.unknown()) })
  .passthrough();

/** Null when the message offers nothing for that input. */
export function withInputDeleted(blocks: unknown[], inputId: string): unknown[] | null {
  const opensSettings = (element: unknown) => {
    const button = settingsButtonSchema.safeParse(element);
    return button.success && button.data.value === inputId;
  };
  let changed = false;
  const kept = blocks.flatMap((block): unknown[] => {
    const row = panelRowSchema.safeParse(block);
    if (row.success && row.data.accessory.value === inputId) {
      changed = true;
      const [title = ''] = row.data.text.text.split('\n');
      return [{ type: 'section', text: markdown(`🗑️ ~${title.replaceAll('*', '')}~ · deleted`) }];
    }
    const buttons = buttonRowSchema.safeParse(block);
    if (buttons.success && buttons.data.elements.some(opensSettings)) {
      changed = true;
      const elements = buttons.data.elements.filter((element) => !opensSettings(element));
      return elements.length > 0 ? [{ ...buttons.data, elements }] : [];
    }
    return [block];
  });
  return changed ? kept : null;
}

/** Null when the message has no row for that input. */
export function withInputState(blocks: unknown[], input: Input): unknown[] | null {
  let changed = false;
  const next = blocks.map((block) => {
    const row = panelRowSchema.safeParse(block);
    if (!row.success || row.data.accessory.value !== input.id) return block;
    changed = true;
    const [title = '', facts = '', ...uses] = row.data.text.text.split('\n');
    // Slack hands an emoji back as its name, so the state is found by its place in the line.
    const [, ...rest] = facts.split(' · ');
    const text = [title, [STATE_WORD[input.state], ...rest].join(' · '), ...uses].join('\n');
    return { ...row.data, text: { ...row.data.text, text } };
  });
  return changed ? next : null;
}
