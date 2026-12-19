// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { senderKey } from '../../incoming/authenticate.js';
import type { Input, InputAuth } from '../../incoming/types.js';
import type { Trigger } from '../../types/trigger.js';
import {
  confirmMetadata,
  confirmView,
  connectionChoice,
  deletedCardBlocks,
  deletedCardText,
  menuChoice,
  setupCardBlocks,
  setupMetadata,
  setupView,
  typedNames,
  type SetupWebhook,
} from '../routine-setup-view.js';

const ROUTINE = {
  id: 'trg-20261218-1000-abcdef',
  summary: 'Release readiness',
  status: 'enabled',
  created_by: 'U0DANA',
  created_at: '2026-12-18T10:00:00.000Z',
  binding: { type: 'channel', channel_id: 'C0REL', channel_name: 'releases' },
  conditions: [{ type: 'incoming_event', input_id: 'inp-A' }],
  action: { prompt: 'Say when the build is ready.' },
} as Trigger;
const CARD = { channel_id: 'C0REL', ts: '1795530322.348299' };
const SECRET = 'c2FtcGxlLWtleS1mb3ItYS1kcmFmdA';
const RECEIVED = Date.UTC(2026, 11, 18, 14, 2);

function webhook(overrides: Partial<SetupWebhook> & { auth?: InputAuth; paused?: boolean } = {}) {
  const { auth = 'standard_webhooks', paused = false, ...rest } = overrides;
  const input: Input = {
    id: 'inp-A',
    state: paused ? 'paused' : 'enabled',
    auth,
    secretRefs: ['ref'],
    routines: [ROUTINE.id],
    revision: 1,
    owner: 'U0DANA',
    purpose: 'Build finished',
  };
  return {
    input,
    callback: { url: 'https://archie.example.test/webhooks/incoming/inp-A' },
    key: SECRET,
    lastReceivedAt: null,
    lastRefusedAt: null,
    ...rest,
  };
}

type Block = { type: string; block_id?: string; text?: { text: string }; [key: string]: unknown };
const blocksOf = (webhooks: SetupWebhook[]) =>
  setupView({ routine: ROUTINE, webhooks, card: CARD }).blocks as Block[];
const byId = (blocks: Block[], id: string) => blocks.find((block) => block.block_id === id);

describe('setupView', () => {
  it('lists each webhook with its name, state and what its sender needs', () => {
    const view = setupView({ routine: ROUTINE, webhooks: [webhook()], card: CARD });

    expect(view).toMatchObject({
      callback_id: 'routine_setup',
      title: { text: 'Setup' },
      close: { text: 'Close' },
      submit: { text: 'Save' },
    });
    expect(setupMetadata(view.private_metadata ?? '')).toEqual({ routine: ROUTINE.id, card: CARD });
    const blocks = view.blocks as Block[];
    expect(blocks[0]?.text?.text).toBe(
      '*Release readiness*\n1 webhook. Give its sender the URL and key.',
    );
    expect(byId(blocks, 'name:inp-A')).toMatchObject({
      type: 'input',
      element: { action_id: 'name', initial_value: 'Build finished', max_length: 80 },
    });
    expect(byId(blocks, 'status:inp-A')?.text?.text).toBe('On · no deliveries yet');
    expect(byId(blocks, 'sender:inp-A')?.text?.text).toBe(
      '*URL*\n`https://archie.example.test/webhooks/incoming/inp-A`\n*Signing secret*\n' +
        `\`${senderKey('standard_webhooks', SECRET)}\``,
    );
    expect(blocks.at(-1)).toMatchObject({
      type: 'actions',
      elements: [{ action_id: 'routine_setup_add' }],
    });
  });

  it('asks before changing the connection only once a delivery arrived', () => {
    const fresh = byId(blocksOf([webhook()]), 'status:inp-A');
    expect(fresh?.accessory).not.toHaveProperty('confirm');

    const used = byId(blocksOf([webhook({ lastReceivedAt: RECEIVED })]), 'status:inp-A');
    expect(used?.text?.text).toBe(
      'On · last received <!date^1797602520^{date_short_pretty} at {time}|2026-12-18 14:02 UTC>',
    );
    expect(used?.accessory).toMatchObject({
      action_id: 'routine_setup_connection',
      initial_option: { value: 'standard_webhooks' },
      confirm: { title: { text: 'Change connection' }, confirm: { text: 'Change' } },
    });
  });

  it('shows a header for a bearer sender, the keyed URL for a URL sender, and a refused delivery', () => {
    const key = senderKey('bearer', SECRET);
    expect(byId(blocksOf([webhook({ auth: 'bearer' })]), 'sender:inp-A')?.text?.text).toContain(
      `*Header*\n\`Authorization: Bearer ${key}\``,
    );
    const url = byId(blocksOf([webhook({ auth: 'url', lastRefusedAt: RECEIVED })]), 'sender:inp-A');
    expect(url?.text?.text).toBe(
      `*URL*\n\`https://archie.example.test/webhooks/incoming/inp-A/${key}\`\n` +
        ':warning: Anyone who has this URL can send events.\n' +
        ':warning: Last refused <!date^1797602520^{date_short_pretty} at {time}|2026-12-18 14:02 UTC> · wrong key',
    );
  });

  it('says when the key cannot be read, and offers Resume for a paused webhook', () => {
    const blocks = blocksOf([webhook({ key: null, paused: true })]);
    expect(byId(blocks, 'status:inp-A')?.text?.text).toBe(':double_vertical_bar: Paused');
    const sender = byId(blocks, 'sender:inp-A');
    expect(sender?.text?.text).toBe(
      '*URL*\n`https://archie.example.test/webhooks/incoming/inp-A`\n' +
        ':warning: The key cannot be read on the server. Rotate the key.',
    );
    expect(sender?.accessory).toMatchObject({
      action_id: 'routine_setup_menu',
      options: [
        { text: { text: 'Rotate key' }, value: 'rotate:inp-A' },
        { text: { text: 'Resume' }, value: 'resume:inp-A' },
        { text: { text: 'Delete' }, value: 'delete:inp-A' },
      ],
    });
  });

  it('offers no Add webhook at the limit', () => {
    const five = Array.from({ length: 5 }, (_, index) =>
      webhook({ input: { ...webhook().input, id: `inp-${index}` } }),
    );
    const blocks = blocksOf(five);
    expect(blocks[0]?.text?.text).toBe(
      '*Release readiness*\n5 webhooks. Give each sender its URL and key.',
    );
    expect(blocks.at(-1)).toEqual({
      type: 'context',
      elements: [{ type: 'mrkdwn', text: '5 of 5 webhooks. Delete one to add another.' }],
    });
  });

  it('escapes the summary and names written by people', () => {
    const routine = { ...ROUTINE, summary: 'Builds <here> & there' };
    const view = setupView({ routine, webhooks: [] });
    expect((view.blocks[0] as Block).text?.text).toBe(
      '*Builds &lt;here&gt; &amp; there*\nNo webhooks.',
    );
    expect(deletedCardText('A & B', 'U0DANA')).toBe('🗑️ *A &amp; B* was deleted by <@U0DANA>.');
  });
});

describe('confirmView', () => {
  const input = webhook().input;

  it('words each question as drawn', () => {
    const rotate = confirmView({ routine: ROUTINE, input, action: 'rotate', only: false });
    expect(rotate).toMatchObject({
      callback_id: 'routine_setup_confirm',
      title: { text: 'Rotate key' },
      close: { text: 'Keep' },
      submit: { text: 'Rotate' },
      blocks: [
        {
          text: {
            text: 'Are you sure you want to rotate the key of *Build finished*? The current key stops working. This cannot be undone.',
          },
        },
      ],
    });
    const only = confirmView({ routine: ROUTINE, input, action: 'delete', only: true, card: CARD });
    expect(only).toMatchObject({
      title: { text: 'Delete webhook' },
      submit: { text: 'Delete both' },
      blocks: [
        {
          text: {
            text: 'Are you sure you want to delete *Build finished*? It is the only webhook, so the automation is deleted too. This cannot be undone.',
          },
        },
      ],
    });
    expect(confirmMetadata(only.private_metadata ?? '')).toEqual({
      routine: ROUTINE.id,
      card: CARD,
      input: 'inp-A',
      action: 'delete',
    });
    expect(
      confirmView({ routine: ROUTINE, input, action: 'delete', only: false }).submit,
    ).toMatchObject({ text: 'Delete' });
  });
});

describe('parsing what Slack sends back', () => {
  it('reads typed names by input, a cleared field as empty', () => {
    const names = typedNames({
      'name:inp-A': { name: { type: 'plain_text_input', value: 'Tests passed' } },
      'name:inp-B': { name: { type: 'plain_text_input', value: null } },
      'status:inp-A': { routine_setup_connection: { type: 'static_select' } },
    });
    expect([...names]).toEqual([
      ['inp-A', 'Tests passed'],
      ['inp-B', ''],
    ]);
  });

  it('reads only its own menu options and connections', () => {
    expect(menuChoice('delete:inp-A')).toEqual({ action: 'delete', inputId: 'inp-A' });
    expect(menuChoice('explode:inp-A')).toBeUndefined();
    expect(menuChoice('pause:')).toBeUndefined();
    expect(connectionChoice('status:inp-A', 'bearer')).toEqual({
      inputId: 'inp-A',
      auth: 'bearer',
    });
    expect(connectionChoice('status:inp-A', 'carrier_pigeon')).toBeUndefined();
    expect(setupMetadata('not json')).toBeUndefined();
  });
});

describe('cards', () => {
  it('puts a Setup button under the line, and none on a deleted card', () => {
    expect(setupCardBlocks('✅ On.', ROUTINE.id)).toEqual([
      { type: 'section', text: { type: 'mrkdwn', text: '✅ On.' } },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            text: { type: 'plain_text', text: 'Setup' },
            action_id: 'routine_setup',
            value: ROUTINE.id,
            style: 'primary',
          },
        ],
      },
    ]);
    expect(deletedCardBlocks('Release readiness')).toEqual([
      { type: 'section', text: { type: 'mrkdwn', text: '🗑️ *Release readiness* was deleted.' } },
    ]);
  });
});
