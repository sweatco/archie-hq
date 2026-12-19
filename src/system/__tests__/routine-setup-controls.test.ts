// SPDX-License-Identifier: AGPL-3.0-or-later
/** The Setup controls, through the handlers Bolt would call. Slack, the routine store and the webhook operations are stubbed. */
import type { App } from '@slack/bolt';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Input } from '../../incoming/types.js';
import type { Trigger } from '../../types/trigger.js';

vi.mock('../logger.js', () => ({
  logger: { system: vi.fn(), error: vi.fn(), warn: vi.fn(), plain: vi.fn() },
}));

const slack = vi.hoisted(() => ({
  open: vi.fn(),
  push: vi.fn(),
  update: vi.fn(),
  failFast: vi.fn(),
  postEphemeral: vi.fn(),
  updateMessage: vi.fn(),
  members: new Set<string>(),
}));
vi.mock('../../connectors/slack/client.js', () => ({
  getSlackClient: () => ({ views: { update: slack.update } }),
  createFailFastSlackClient: (timeoutMs: number) => {
    slack.failFast(timeoutMs);
    return { views: { open: slack.open, push: slack.push } };
  },
  getUserInfo: (userId: string) => Promise.resolve({ id: userId }),
  isInternalMemoryUser: (user: { id: string }) => slack.members.has(user.id),
  postEphemeral: slack.postEphemeral,
  updateMessage: slack.updateMessage,
}));

const routines = vi.hoisted(() => new Map<string, unknown>());
vi.mock('../trigger-store.js', () => ({
  loadTrigger: (id: string) => Promise.resolve(routines.get(id) ?? null),
}));
vi.mock('../trigger-scheduler.js', () => ({
  triggerWhat: (trigger: { summary?: string }) => trigger.summary ?? '',
}));

const inbox = vi.hoisted(() => ({ inputs: new Map<string, unknown>(), open: true }));
vi.mock('../../incoming/access.js', () => ({
  inputServices: () =>
    inbox.open ? { store: { input: (id: string) => inbox.inputs.get(id) ?? null } } : null,
}));
vi.mock('../../incoming/inputs.js', () => ({
  revealKey: () => Promise.resolve({ status: 'revealed', secret: 'c2VjcmV0LWtleQ' }),
  connectionStatus: () => ({ lastReceivedAt: null, lastRefusedAt: null }),
}));

const webhooks = vi.hoisted(() => ({
  routineWebhooks: vi.fn(),
  isOnlyWebhook: vi.fn(),
  renameWebhooks: vi.fn(),
  changeWebhookConnection: vi.fn(),
  rotateWebhookKey: vi.fn(),
  setWebhookPaused: vi.fn(),
  addWebhook: vi.fn(),
  deleteWebhook: vi.fn(),
  retireRoutineCard: vi.fn(),
}));
vi.mock('../routine-webhooks.js', () => webhooks);

import { registerRoutineSetupHandlers } from '../routine-setup-controls.js';

type Handler = (args: Record<string, unknown>) => Promise<void>;
const actions = new Map<string, Handler>();
const views = new Map<string, Handler>();

const ROUTINE_ID = 'trg-20261218-1000-abcdef';
const CARD = { channel_id: 'C0REL', ts: '1795530322.348299' };
const THREAD = '1795530309.733459';
const INPUT: Input = {
  id: 'inp-A',
  state: 'enabled',
  auth: 'standard_webhooks',
  secretRefs: ['ref'],
  routines: [ROUTINE_ID],
  revision: 1,
  owner: 'U0DANA',
  purpose: 'Build finished',
};
const routine = (overrides: Partial<Trigger> = {}) =>
  ({
    id: ROUTINE_ID,
    summary: 'Release readiness',
    status: 'enabled',
    binding: { type: 'channel', channel_id: 'C0REL', channel_name: 'releases' },
    conditions: [{ type: 'incoming_event', input_id: INPUT.id }],
    action: { prompt: 'Say when the build is ready.' },
    review_card: CARD,
    ...overrides,
  }) as Trigger;

const METADATA = JSON.stringify({ routine: ROUTINE_ID, card: CARD });

function handler(map: Map<string, Handler>, id: string): Handler {
  const found = map.get(id);
  if (!found) throw new Error(`${id} was never registered`);
  return found;
}

function clickCard(actionId: string, value: string, userId = 'U0EVE') {
  return handler(
    actions,
    actionId,
  )({
    ack: vi.fn().mockResolvedValue(undefined),
    action: { action_id: actionId, value },
    body: {
      type: 'block_actions',
      user: { id: userId },
      trigger_id: 'trigger-1',
      channel: { id: CARD.channel_id },
      message: { ts: CARD.ts, thread_ts: THREAD, text: '✅ Approved — *Release readiness* is on.' },
    },
  });
}

function actInWindow(action: Record<string, unknown>, userId = 'U0EVE') {
  return handler(
    actions,
    action.action_id as string,
  )({
    ack: vi.fn().mockResolvedValue(undefined),
    action,
    body: {
      type: 'block_actions',
      user: { id: userId },
      trigger_id: 'trigger-2',
      view: { id: 'V0SETUP', hash: 'h1', private_metadata: METADATA },
    },
  });
}

function submit(callbackId: string, metadata: string, values: unknown = {}, userId = 'U0EVE') {
  const ack = vi.fn().mockResolvedValue(undefined);
  const done = handler(
    views,
    callbackId,
  )({
    ack,
    body: { type: 'view_submission', user: { id: userId } },
    view: {
      id: 'V0STEP',
      root_view_id: 'V0SETUP',
      private_metadata: metadata,
      state: { values },
    },
  });
  return { ack, done };
}

const shownView = (call: unknown[] | undefined) => JSON.stringify(call?.[0]);

beforeEach(() => {
  vi.clearAllMocks();
  slack.open.mockResolvedValue({ ok: true });
  slack.push.mockResolvedValue({ ok: true });
  slack.update.mockResolvedValue({ ok: true });
  slack.postEphemeral.mockResolvedValue(undefined);
  slack.updateMessage.mockResolvedValue(undefined);
  slack.members = new Set(['U0DANA', 'U0EVE']);
  routines.clear();
  routines.set(ROUTINE_ID, routine());
  inbox.inputs = new Map([[INPUT.id, INPUT]]);
  inbox.open = true;
  webhooks.routineWebhooks.mockReturnValue([INPUT]);
  webhooks.isOnlyWebhook.mockReturnValue(false);
  actions.clear();
  views.clear();
  registerRoutineSetupHandlers({
    action: (id: string, handle: Handler) => actions.set(id, handle),
    view: (id: string, handle: Handler) => views.set(id, handle),
  } as unknown as Pick<App, 'action' | 'view'>);
});

describe('opening Setup', () => {
  it('opens the window with the keys for any member, in time for the click', async () => {
    await clickCard('routine_setup', ROUTINE_ID);

    expect(slack.failFast).toHaveBeenCalledWith(3000);
    expect(slack.open).toHaveBeenCalledTimes(1);
    const opened = slack.open.mock.calls[0]?.[0] as {
      trigger_id: string;
      view: { private_metadata: string };
    };
    expect(opened.trigger_id).toBe('trigger-1');
    expect(JSON.parse(opened.view.private_metadata)).toEqual({ routine: ROUTINE_ID, card: CARD });
    expect(shownView(slack.open.mock.calls[0])).toContain('whsec_');
  });

  it('tells a non-member under the card and opens nothing', async () => {
    slack.members.delete('U0EVE');

    await clickCard('routine_setup', ROUTINE_ID);

    expect(slack.open).not.toHaveBeenCalled();
    expect(slack.postEphemeral).toHaveBeenCalledWith(
      CARD.channel_id,
      'U0EVE',
      'Only a member of this workspace can use Setup.',
      THREAD,
    );
  });

  it('takes the button off the card of a routine that is gone', async () => {
    routines.clear();

    await clickCard('routine_setup', ROUTINE_ID);

    expect(slack.updateMessage).toHaveBeenCalledWith(
      CARD.channel_id,
      CARD.ts,
      '✅ Approved — *Release readiness* is on.',
      [],
    );
    expect(slack.postEphemeral).toHaveBeenCalledWith(
      CARD.channel_id,
      'U0EVE',
      'This automation no longer exists.',
      THREAD,
    );
  });

  it('opens Setup from a Settings button of an older card', async () => {
    await clickCard('input_settings', INPUT.id);
    expect(slack.open).toHaveBeenCalledTimes(1);

    await clickCard('input_settings', 'inp-gone');
    expect(slack.postEphemeral).toHaveBeenCalledWith(
      CARD.channel_id,
      'U0EVE',
      'This webhook no longer exists.',
      THREAD,
    );
  });
});

describe('in the window', () => {
  it('pauses a webhook and redraws the same window', async () => {
    webhooks.setWebhookPaused.mockResolvedValue({ status: 'done' });

    await actInWindow({
      action_id: 'routine_setup_menu',
      selected_option: { value: 'pause:inp-A' },
    });

    expect(webhooks.setWebhookPaused).toHaveBeenCalledWith(ROUTINE_ID, INPUT.id, true, {
      kind: 'slack_user',
      userId: 'U0EVE',
    });
    expect(slack.update).toHaveBeenCalledWith(expect.objectContaining({ view_id: 'V0SETUP' }));
    expect(slack.update.mock.calls[0]?.[0]).not.toHaveProperty('hash');
  });

  it('resumes a webhook from the menu', async () => {
    webhooks.setWebhookPaused.mockResolvedValue({ status: 'done' });

    await actInWindow({
      action_id: 'routine_setup_menu',
      selected_option: { value: 'resume:inp-A' },
    });

    expect(webhooks.setWebhookPaused).toHaveBeenCalledWith(ROUTINE_ID, INPUT.id, false, {
      kind: 'slack_user',
      userId: 'U0EVE',
    });
    expect(slack.update).toHaveBeenCalledTimes(1);
  });

  it('redraws the window on Refresh', async () => {
    await actInWindow({ action_id: 'routine_setup_refresh' });

    expect(slack.update).toHaveBeenCalledWith(expect.objectContaining({ view_id: 'V0SETUP' }));
    expect(shownView(slack.update.mock.calls[0])).toContain('"callback_id":"routine_setup"');
  });

  it('redraws the window when the routine is already full', async () => {
    webhooks.addWebhook.mockResolvedValue({ status: 'full' });

    await actInWindow({ action_id: 'routine_setup_add' });

    expect(webhooks.addWebhook).toHaveBeenCalledTimes(1);
    expect(shownView(slack.update.mock.calls[0])).toContain('"callback_id":"routine_setup"');
  });

  it('changes the connection named by the select', async () => {
    webhooks.changeWebhookConnection.mockResolvedValue({ status: 'done' });

    await actInWindow({
      action_id: 'routine_setup_connection',
      block_id: 'status:inp-A',
      selected_option: { value: 'bearer' },
    });

    expect(webhooks.changeWebhookConnection).toHaveBeenCalledWith(ROUTINE_ID, INPUT.id, 'bearer', {
      kind: 'slack_user',
      userId: 'U0EVE',
    });
    expect(slack.update).toHaveBeenCalledTimes(1);
  });

  it('says so when the inbox is closed', async () => {
    webhooks.addWebhook.mockResolvedValue({ status: 'unavailable' });

    await actInWindow({ action_id: 'routine_setup_add' });

    expect(shownView(slack.update.mock.calls[0])).toContain(
      'Incoming events are not available right now.',
    );
  });

  it('says the automation is gone when a change finds it gone', async () => {
    webhooks.addWebhook.mockResolvedValue({ status: 'gone' });
    routines.clear();

    await actInWindow({ action_id: 'routine_setup_add' });

    expect(shownView(slack.update.mock.calls[0])).toContain('This automation no longer exists.');
  });

  it('asks before deleting, and says when it is the only webhook', async () => {
    webhooks.isOnlyWebhook.mockReturnValue(true);

    await actInWindow({
      action_id: 'routine_setup_menu',
      selected_option: { value: 'delete:inp-A' },
    });

    expect(webhooks.deleteWebhook).not.toHaveBeenCalled();
    expect(slack.push).toHaveBeenCalledWith(expect.objectContaining({ trigger_id: 'trigger-2' }));
    expect(shownView(slack.push.mock.calls[0])).toContain('Delete both');
  });

  it('asks before rotating a key', async () => {
    await actInWindow({
      action_id: 'routine_setup_menu',
      selected_option: { value: 'rotate:inp-A' },
    });

    expect(webhooks.rotateWebhookKey).not.toHaveBeenCalled();
    expect(slack.push).toHaveBeenCalledWith(expect.objectContaining({ trigger_id: 'trigger-2' }));
    expect(shownView(slack.push.mock.calls[0])).toContain('routine_setup_confirm');
    expect(shownView(slack.push.mock.calls[0])).toContain('Rotate key');
  });

  it('does nothing for a non-member but say so', async () => {
    slack.members.delete('U0EVE');

    await actInWindow({ action_id: 'routine_setup_add' });

    expect(webhooks.addWebhook).not.toHaveBeenCalled();
    expect(shownView(slack.update.mock.calls[0])).toContain(
      'Only a member of this workspace can use Setup.',
    );
  });

  it('reports a failed control in the window', async () => {
    webhooks.addWebhook.mockRejectedValue(new Error('disk full'));

    await actInWindow({ action_id: 'routine_setup_add' });

    expect(shownView(slack.update.mock.calls[0])).toContain(
      'That could not be done. Please try again.',
    );
  });
});

describe('Save', () => {
  it('marks a refused name beside its field and keeps the window open', async () => {
    webhooks.renameWebhooks.mockResolvedValue({
      status: 'refused',
      errors: new Map([[INPUT.id, 'duplicate']]),
    });

    const { ack, done } = submit('routine_setup', METADATA, {
      'name:inp-A': { name: { type: 'plain_text_input', value: 'Tests passed' } },
    });
    await done;

    expect(webhooks.renameWebhooks).toHaveBeenCalledWith(
      ROUTINE_ID,
      new Map([[INPUT.id, 'Tests passed']]),
      { kind: 'slack_user', userId: 'U0EVE' },
    );
    expect(ack).toHaveBeenCalledWith({
      response_action: 'errors',
      errors: { 'name:inp-A': 'Another webhook of this automation has this name.' },
    });
  });

  it('closes the window once the names are saved', async () => {
    webhooks.renameWebhooks.mockResolvedValue({ status: 'done' });

    const { ack, done } = submit('routine_setup', METADATA);
    await done;

    expect(ack).toHaveBeenCalledWith(undefined);
  });

  it.each([
    ['gone', 'This automation no longer exists.'],
    ['unavailable', 'Incoming events are not available right now.'],
  ])('says so in the window when the rename finds it %s', async (status, text) => {
    webhooks.renameWebhooks.mockResolvedValue({ status });

    const { ack, done } = submit('routine_setup', METADATA);
    await done;

    expect(ack).toHaveBeenCalledWith(expect.objectContaining({ response_action: 'update' }));
    expect(shownView(ack.mock.calls[0])).toContain(text);
  });

  it('saves nothing for a non-member and says so', async () => {
    slack.members.delete('U0EVE');

    const { ack, done } = submit('routine_setup', METADATA);
    await done;

    expect(webhooks.renameWebhooks).not.toHaveBeenCalled();
    expect(shownView(ack.mock.calls[0])).toContain(
      'Only a member of this workspace can use Setup.',
    );
  });
});

describe('the step that asks first', () => {
  const step = (action: 'delete' | 'rotate', card = CARD) =>
    JSON.stringify({ routine: ROUTINE_ID, card, input: INPUT.id, action });

  it('rotates the key and redraws Setup under the step', async () => {
    webhooks.rotateWebhookKey.mockResolvedValue({ status: 'done' });

    const { ack, done } = submit('routine_setup_confirm', step('rotate'));
    await done;

    expect(ack).toHaveBeenCalledWith(undefined);
    expect(webhooks.rotateWebhookKey).toHaveBeenCalledWith(ROUTINE_ID, INPUT.id, {
      kind: 'slack_user',
      userId: 'U0EVE',
    });
    expect(slack.update).toHaveBeenCalledWith(expect.objectContaining({ view_id: 'V0SETUP' }));
  });

  it('deletes one of several webhooks and redraws Setup', async () => {
    webhooks.deleteWebhook.mockResolvedValue({ status: 'done' });

    const { ack, done } = submit('routine_setup_confirm', step('delete'));
    await done;

    expect(ack).toHaveBeenCalledWith(undefined);
    expect(slack.update).toHaveBeenCalledWith(expect.objectContaining({ view_id: 'V0SETUP' }));
  });

  it('closes every window when the only webhook goes, and leaves the routine card to its deletion', async () => {
    webhooks.isOnlyWebhook.mockReturnValue(true);
    webhooks.deleteWebhook.mockResolvedValue({ status: 'routine_deleted', routine: routine() });

    const { ack, done } = submit('routine_setup_confirm', step('delete'));
    await done;

    expect(ack).toHaveBeenCalledWith({ response_action: 'clear' });
    expect(webhooks.deleteWebhook).toHaveBeenCalledTimes(1);
    expect(slack.update).not.toHaveBeenCalled();
    expect(webhooks.retireRoutineCard).not.toHaveBeenCalled();
  });

  it('also rewrites an older card that Setup was opened from', async () => {
    const older = { channel_id: 'C0REL', ts: '1795000000.000001' };
    webhooks.isOnlyWebhook.mockReturnValue(true);
    webhooks.deleteWebhook.mockResolvedValue({ status: 'routine_deleted', routine: routine() });

    const { done } = submit('routine_setup_confirm', step('delete', older));
    await done;

    expect(webhooks.retireRoutineCard).toHaveBeenCalledWith(
      expect.objectContaining({ id: ROUTINE_ID, review_card: older }),
      'U0EVE',
    );
  });
});
