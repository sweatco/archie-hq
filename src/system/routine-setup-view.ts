// SPDX-License-Identifier: AGPL-3.0-or-later
/** What Slack shows of an event automation's webhooks: the Setup button on its card, the Setup window and the windows that ask first. */
import type { ConfirmationDialog, KnownBlock, ModalView } from '@slack/web-api';
import { z } from 'zod';
import { senderKey } from '../incoming/authenticate.js';
import { keyedCallback } from '../incoming/receiver.js';
import { inputAuthSchema, type Input, type InputAuth } from '../incoming/types.js';
import type { SlackMessageRef, Trigger } from '../types/trigger.js';
import { plain, ROUTINE_WEBHOOKS_MAX } from './routine-review.js';
import type { RenameError } from './routine-webhooks.js';
import { triggerWhat } from './trigger-scheduler.js';

export const SETUP_ACTIONS = {
  open: 'routine_setup',
  refresh: 'routine_setup_refresh',
  connection: 'routine_setup_connection',
  menu: 'routine_setup_menu',
  add: 'routine_setup_add',
  name: 'name',
  legacySettings: 'input_settings',
} as const;

export const SETUP_CALLBACKS = {
  setup: 'routine_setup',
  confirm: 'routine_setup_confirm',
} as const;

const plainText = (text: string) => ({ type: 'plain_text' as const, text });
const markdown = (text: string) => ({ type: 'mrkdwn' as const, text });
const section = (text: string): KnownBlock => ({ type: 'section', text: markdown(text) });
const DIVIDER: KnownBlock = { type: 'divider' };

/** The card's line with the button that opens Setup. The button carries the routine id only; who may use it is decided when it is clicked. */
export function setupCardBlocks(text: string, routineId: string): unknown[] {
  return [
    section(text),
    {
      type: 'actions',
      elements: [
        {
          type: 'button',
          text: plainText('Setup'),
          action_id: SETUP_ACTIONS.open,
          value: routineId,
          style: 'primary',
        },
      ],
    },
  ];
}

export function deletedCardText(what: string, deletedBy?: string): string {
  return deletedBy
    ? `🗑️ *${plain(what)}* was deleted by <@${deletedBy}>.`
    : `🗑️ *${plain(what)}* was deleted.`;
}

export function deletedCardBlocks(what: string, deletedBy?: string): unknown[] {
  return [section(deletedCardText(what, deletedBy))];
}

export interface SetupWebhook {
  input: Input;
  callback: { url: string } | { path: string };
  /** Null when it cannot be read on the server. */
  key: string | null;
  lastReceivedAt: number | null;
  lastRefusedAt: number | null;
}

const messageRefSchema = z.object({ channel_id: z.string(), ts: z.string() });
const setupMetadataSchema = z.object({ routine: z.string(), card: messageRefSchema.optional() });
const confirmMetadataSchema = setupMetadataSchema.extend({
  input: z.string(),
  action: z.enum(['delete', 'rotate']),
});

/** The routine a window is about, and the card it was opened from. */
export interface SetupMetadata {
  routine: string;
  card?: SlackMessageRef;
}

export type ConfirmedAction = z.infer<typeof confirmMetadataSchema>['action'];

function parsedMetadata<T>(schema: z.ZodType<T>, privateMetadata: string): T | undefined {
  try {
    return schema.parse(JSON.parse(privateMetadata));
  } catch {
    return undefined;
  }
}

export function setupMetadata(privateMetadata: string): SetupMetadata | undefined {
  return parsedMetadata(setupMetadataSchema, privateMetadata);
}

export function confirmMetadata(
  privateMetadata: string,
): (SetupMetadata & { input: string; action: ConfirmedAction }) | undefined {
  return parsedMetadata(confirmMetadataSchema, privateMetadata);
}

/** Stable per input, so Slack keeps what a person typed in the field when the window is redrawn. */
export function nameBlockId(inputId: string): string {
  return `name:${inputId}`;
}

const statusBlockId = (inputId: string) => `status:${inputId}`;

const typedValuesSchema = z.record(
  z.string(),
  z.record(z.string(), z.object({ value: z.string().nullish() }).passthrough()),
);

/** The names typed in the Setup window, by input id. A cleared field is an empty name. */
export function typedNames(values: unknown): Map<string, string> {
  const names = new Map<string, string>();
  const parsed = typedValuesSchema.safeParse(values);
  if (!parsed.success) return names;
  for (const [blockId, fields] of Object.entries(parsed.data)) {
    const field = fields[SETUP_ACTIONS.name];
    if (blockId.startsWith('name:') && field)
      names.set(blockId.slice('name:'.length), field.value ?? '');
  }
  return names;
}

const MENU_ACTIONS = ['rotate', 'pause', 'resume', 'delete'] as const;

/** Undefined for anything but one of the menu's own options. */
export function menuChoice(
  value: string,
): { action: (typeof MENU_ACTIONS)[number]; inputId: string } | undefined {
  const separator = value.indexOf(':');
  const action = MENU_ACTIONS.find((known) => known === value.slice(0, separator));
  const inputId = value.slice(separator + 1);
  return separator > 0 && action && inputId ? { action, inputId } : undefined;
}

/** The input and the connection chosen in its select. Undefined for anything else. */
export function connectionChoice(
  blockId: string,
  value: string,
): { inputId: string; auth: InputAuth } | undefined {
  const auth = inputAuthSchema.safeParse(value).data;
  const inputId = blockId.startsWith('status:') ? blockId.slice('status:'.length) : '';
  return auth && inputId ? { inputId, auth } : undefined;
}

export const RENAME_ERROR_TEXT: Record<RenameError, string> = {
  duplicate: 'Another webhook of this automation has this name.',
  invalid: 'Use 1 to 80 characters of plain text, without <, >, & or backticks.',
};

/** Slack renders this in the reader's own time zone and shows the fallback where it cannot. */
function slackTime(at: number): string {
  const fallback = new Date(at).toISOString().slice(0, 16).replace('T', ' ');
  return `<!date^${Math.floor(at / 1000)}^{date_short_pretty} at {time}|${fallback} UTC>`;
}

const CONNECTION_LABEL: Record<InputAuth, string> = {
  standard_webhooks: 'Signed Webhook',
  bearer: 'URL & Header',
  url: 'URL',
};

const CHANGE_CONNECTION: ConfirmationDialog = {
  title: plainText('Change connection'),
  text: plainText(
    'Are you sure you want to change the connection? The current key stops working. This cannot be undone.',
  ),
  confirm: plainText('Change'),
  deny: plainText('Keep'),
};

function statusText(webhook: SetupWebhook): string {
  if (webhook.input.state === 'paused') return ':double_vertical_bar: Paused';
  return webhook.lastReceivedAt === null
    ? 'On · no deliveries yet'
    : `On · last received ${slackTime(webhook.lastReceivedAt)}`;
}

function senderText({ input, callback, key, lastRefusedAt }: SetupWebhook): string {
  const address = 'url' in callback ? callback.url : callback.path;
  let text: string;
  if (key === null) {
    text = `*URL*\n\`${address}\`\n:warning: The key cannot be read on the server. Rotate the key.`;
  } else {
    const shown = senderKey(input.auth, key);
    switch (input.auth) {
      case 'standard_webhooks':
        text = `*URL*\n\`${address}\`\n*Signing secret*\n\`${shown}\``;
        break;
      case 'bearer':
        text = `*URL*\n\`${address}\`\n*Header*\n\`Authorization: Bearer ${shown}\``;
        break;
      case 'url':
        text = `*URL*\n\`${keyedCallback(address, shown)}\`\n:warning: Anyone who has this URL can send events.`;
        break;
    }
  }
  if (lastRefusedAt !== null)
    text += `\n:warning: Last refused ${slackTime(lastRefusedAt)} · wrong key`;
  return text;
}

function webhookBlocks(webhook: SetupWebhook): KnownBlock[] {
  const { input } = webhook;
  const option = (auth: InputAuth) => ({ text: plainText(CONNECTION_LABEL[auth]), value: auth });
  const menuOption = (text: string, value: string) => ({ text: plainText(text), value });
  return [
    {
      type: 'input',
      block_id: nameBlockId(input.id),
      // Slack requires a label on every field; a space is the least it accepts.
      label: plainText(' '),
      element: {
        type: 'plain_text_input',
        action_id: SETUP_ACTIONS.name,
        placeholder: plainText('Name'),
        max_length: 80,
        ...(input.purpose ? { initial_value: input.purpose } : {}),
      },
    },
    {
      type: 'section',
      block_id: statusBlockId(input.id),
      text: markdown(statusText(webhook)),
      accessory: {
        type: 'static_select',
        action_id: SETUP_ACTIONS.connection,
        options: inputAuthSchema.options.map(option),
        initial_option: option(input.auth),
        // Before the first delivery there is no sender to break, so the select does not ask.
        ...(webhook.lastReceivedAt !== null ? { confirm: CHANGE_CONNECTION } : {}),
      },
    },
    {
      type: 'section',
      block_id: `sender:${input.id}`,
      text: markdown(senderText(webhook)),
      accessory: {
        type: 'overflow',
        action_id: SETUP_ACTIONS.menu,
        options: [
          menuOption('Rotate key', `rotate:${input.id}`),
          input.state === 'paused'
            ? menuOption('Resume', `resume:${input.id}`)
            : menuOption('Pause', `pause:${input.id}`),
          menuOption('Delete', `delete:${input.id}`),
        ],
      },
    },
    DIVIDER,
  ];
}

function headline(count: number): string {
  if (count === 0) return 'No webhooks.';
  if (count === 1) return '1 webhook. Give its sender the URL and key.';
  return `${count} webhooks. Give each sender its URL and key.`;
}

/** The window anyone in the workspace manages an automation's webhooks in. Slack shows a modal only to the person who opened it, which is what lets keys appear in it. */
export function setupView(model: {
  routine: Trigger;
  webhooks: SetupWebhook[];
  card?: SlackMessageRef;
}): ModalView {
  const { routine, webhooks, card } = model;
  const metadata: SetupMetadata = { routine: routine.id, ...(card ? { card } : {}) };
  const blocks: KnownBlock[] = [
    {
      type: 'section',
      text: markdown(`*${plain(triggerWhat(routine))}*\n${headline(webhooks.length)}`),
      accessory: { type: 'button', text: plainText('Refresh'), action_id: SETUP_ACTIONS.refresh },
    },
    DIVIDER,
    ...webhooks.flatMap(webhookBlocks),
  ];
  if (webhooks.length < ROUTINE_WEBHOOKS_MAX)
    blocks.push({
      type: 'actions',
      elements: [{ type: 'button', text: plainText('Add webhook'), action_id: SETUP_ACTIONS.add }],
    });
  else
    blocks.push({
      type: 'context',
      elements: [
        markdown(
          `${ROUTINE_WEBHOOKS_MAX} of ${ROUTINE_WEBHOOKS_MAX} webhooks. Delete one to add another.`,
        ),
      ],
    });
  return {
    type: 'modal',
    callback_id: SETUP_CALLBACKS.setup,
    title: plainText('Setup'),
    close: plainText('Close'),
    submit: plainText('Save'),
    private_metadata: JSON.stringify(metadata),
    blocks,
  };
}

export function setupNoticeView(text: string): ModalView {
  return {
    type: 'modal',
    title: plainText('Setup'),
    close: plainText('Close'),
    blocks: [section(text)],
  };
}

const webhookName = (input: Input) => `*${plain(input.purpose || input.id)}*`;

function confirmWording(
  action: ConfirmedAction,
  name: string,
  only: boolean,
): { title: string; text: string; submit: string } {
  if (action === 'rotate')
    return {
      title: 'Rotate key',
      text: `Are you sure you want to rotate the key of ${name}? The current key stops working. This cannot be undone.`,
      submit: 'Rotate',
    };
  return only
    ? {
        title: 'Delete webhook',
        text: `Are you sure you want to delete ${name}? It is the only webhook, so the automation is deleted too. This cannot be undone.`,
        submit: 'Delete both',
      }
    : {
        title: 'Delete webhook',
        text: `Are you sure you want to delete ${name}? This cannot be undone.`,
        submit: 'Delete',
      };
}

/** The step pushed over Setup before a change that cannot be undone. */
export function confirmView(model: {
  routine: Trigger;
  input: Input;
  action: ConfirmedAction;
  only: boolean;
  card?: SlackMessageRef;
}): ModalView {
  const { routine, input, action, only, card } = model;
  const wording = confirmWording(action, webhookName(input), only);
  return {
    type: 'modal',
    callback_id: SETUP_CALLBACKS.confirm,
    title: plainText(wording.title),
    close: plainText('Keep'),
    submit: plainText(wording.submit),
    private_metadata: JSON.stringify({
      routine: routine.id,
      ...(card ? { card } : {}),
      input: input.id,
      action,
    }),
    blocks: [section(wording.text)],
  };
}
