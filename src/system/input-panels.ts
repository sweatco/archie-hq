// SPDX-License-Identifier: AGPL-3.0-or-later
/** What Slack shows of inputs: the panel that lists them, the Settings button, and the window it opens for an owner. */
import type { KnownBlock, ModalView, SectionBlock } from '@slack/web-api';
import { z } from 'zod';
import { keyForms } from '../incoming/authenticate.js';
import type { ConnectionStatus } from '../incoming/inputs.js';
import { deliveryAuthSchema, type DeliveryAuth, type Input } from '../incoming/types.js';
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
const settingsButton = (inputId: string) => ({
  type: 'button' as const,
  text: plainText('Settings'),
  action_id: INPUT_ACTIONS.settings,
  value: inputId,
});

/** The line that replaces an approved routine's card, with its input's Settings button. */
export function inputControlBlocks(text: string, inputId: string): unknown[] {
  return [
    { type: 'section', text: markdown(text) },
    { type: 'actions', elements: [{ ...settingsButton(inputId), style: 'primary' }] },
  ];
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
  lines.push(status.lastReceipt ? describeReceipt(status.lastReceipt) : 'None received yet');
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

const settingsMetadataSchema = z.object({
  from: settingsOriginSchema.optional(),
  connection: deliveryAuthSchema.optional(),
});

function settingsMetadata(privateMetadata: string): z.infer<typeof settingsMetadataSchema> {
  try {
    return settingsMetadataSchema.parse(JSON.parse(privateMetadata));
  } catch {
    return {};
  }
}

export function settingsOrigin(privateMetadata: string): SettingsOrigin | undefined {
  return settingsMetadata(privateMetadata).from;
}

/** The way of connecting a Settings window is showing. */
export function shownConnection(privateMetadata: string): DeliveryAuth | undefined {
  return settingsMetadata(privateMetadata).connection;
}

/** Undefined for anything but one of the menu's own options. */
export function chosenConnection(optionValue: string): DeliveryAuth | undefined {
  return deliveryAuthSchema.safeParse(optionValue).data;
}

export interface SettingsPanel {
  input: Input;
  from?: SettingsOrigin;
  callback: { url: string } | { path: string };
  status: ConnectionStatus;
  /** The way of connecting whose values are shown. Left out, the window shows the one the last delivery used. */
  connection?: DeliveryAuth;
  /** Present only after the owner asked to see it. */
  key?: string;
  /** Shown in place of the key when it could not be shown. */
  keyNotice?: string;
}

const WINDOW_TITLE = plainText('Input settings');

const CONNECTION_LABEL: Record<DeliveryAuth, string> = {
  url: 'A URL only',
  bearer: 'A URL and a header',
  signature: 'A signed webhook',
};
const CONNECTION_HINT: Record<DeliveryAuth, string> = {
  url: 'Paste it into the sender’s webhook URL field. Anyone who has this URL can send events.',
  bearer:
    'The sender adds the header to each delivery. An `Idempotency-Key` header makes retries safe.',
  signature:
    'For a sender that follows Standard Webhooks: it signs each delivery and sends `webhook-id`, `webhook-timestamp` and `webhook-signature`.',
};
const MASKED = '••••••••••••••••';

/** The menu changes what the window shows. An input accepts its key in every one of these ways. */
function connectionMenu(
  input: Input,
  shown: DeliveryAuth,
  inUse: DeliveryAuth | null,
): SectionBlock {
  const option = (connection: DeliveryAuth) => ({
    text: plainText(`${CONNECTION_LABEL[connection]}${connection === inUse ? ' · in use' : ''}`),
    value: connection,
  });
  return {
    type: 'section',
    // A menu has no value of its own, so its block names the input.
    block_id: input.id,
    text: markdown('*How does the sender connect?*'),
    accessory: {
      type: 'static_select',
      action_id: INPUT_ACTIONS.chooseConnection,
      options: deliveryAuthSchema.options.map(option),
      initial_option: option(shown),
    },
  };
}

/** What the sender needs for one way of connecting, with the key masked until the owner asks for it. */
function connectionBlocks(panel: SettingsPanel, shown: DeliveryAuth): KnownBlock[] {
  const { input, callback } = panel;
  const address = 'url' in callback ? callback.url : callback.path;
  const forms = panel.key ? keyForms(panel.key) : null;
  const masked = (value: string) => panel.keyNotice ?? value;
  const section = (text: string, reveal?: string): SectionBlock => ({
    type: 'section',
    text: markdown(text),
    ...(reveal
      ? {
          accessory: {
            type: 'button',
            text: plainText(reveal),
            action_id: INPUT_ACTIONS.showKey,
            value: input.id,
          },
        }
      : {}),
  });
  const hint: KnownBlock = { type: 'context', elements: [markdown(CONNECTION_HINT[shown])] };

  if (shown === 'url')
    return [
      forms
        ? section(`*URL*\n\`${address}/${forms.token}\``)
        : section(`*URL*\n${masked(`\`${address}/\`${MASKED}`)}`, 'Show URL'),
      hint,
    ];
  const url = section(`*URL*\n\`${address}\``);
  if (shown === 'bearer')
    return [
      url,
      forms
        ? section(`*Header*\n\`Authorization: Bearer ${forms.token}\``)
        : section(`*Header*\n${masked(`\`Authorization: Bearer\` ${MASKED}`)}`, 'Show key'),
      hint,
    ];
  return [
    url,
    forms
      ? section(`*Signing secret*\n\`${forms.signingSecret}\``)
      : section(`*Signing secret*\n${masked(MASKED)}`, 'Show key'),
    hint,
  ];
}

const routinesLeft = (count: number) => (count > 0 ? ' Its routine receives nothing more.' : '');

/**
 * The window an owner manages an input in. Slack shows a modal only to the person who opened it,
 * which is what makes it the one place a key may appear.
 */
export function settingsView(panel: SettingsPanel): ModalView {
  const { input, status } = panel;
  const inUse = status.lastReceipt?.auth ?? null;
  const shown = panel.connection ?? inUse ?? 'url';
  const title = `*${inputTitle(input)}*${input.state === 'enabled' ? '' : ` · ${STATE_WORD[input.state]}`}`;
  return {
    type: 'modal',
    title: WINDOW_TITLE,
    close: plainText('Close'),
    private_metadata: JSON.stringify({ from: panel.from, connection: shown }),
    blocks: [
      { type: 'section', text: markdown(title) },
      connectionMenu(input, shown, inUse),
      ...connectionBlocks(panel, shown),
      {
        type: 'section',
        text: markdown(`*Deliveries*\n${describeDeliveries(status)}`),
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
