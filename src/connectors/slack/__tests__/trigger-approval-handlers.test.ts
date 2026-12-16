// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The handlers of a trigger's windows, as glue: what each reads, which decision it calls with what, and how
 * it shows each outcome. The decisions are stubbed outside one describe; their rules are pinned where they live.
 * The Approve and Deny buttons of a proposal's card are in trigger-card-resolution.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModalView } from '@slack/web-api';

vi.mock('../client.js', () => ({
  createFailFastSlackClient: vi.fn(),
  fetchChannelIsPrivate: vi.fn(),
  fetchMessage: vi.fn(),
  getUserInfo: vi.fn(),
  isInternalMemoryUser: vi.fn(),
  postEphemeral: vi.fn(),
  updateMessage: vi.fn(),
}));
vi.mock('../../../tasks/persistence.js', () => ({ findTaskByThread: vi.fn() }));
vi.mock('../../../tasks/task.js', () => ({ Task: { get: vi.fn() } }));
vi.mock('../../../system/trigger-store.js', () => ({ loadTrigger: vi.fn() }));
vi.mock('../../../system/trigger-scheduler.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../system/trigger-scheduler.js')>()),
  announceTriggerChange: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../system/trigger-edit.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../system/trigger-edit.js')>()),
  editLiveTrigger: vi.fn(),
}));
vi.mock('../trigger-edit-window.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../trigger-edit-window.js')>()),
  editOpening: vi.fn(),
}));
vi.mock('../../../system/logger.js', () => ({
  logger: { system: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), server: vi.fn() },
}));

import { registerTriggerApprovalHandlers } from '../trigger-approval-handlers.js';
import { NOT_CHANGED_TEXT } from '../approval-views.js';
import {
  createFailFastSlackClient,
  fetchChannelIsPrivate,
  fetchMessage,
  getUserInfo,
  isInternalMemoryUser,
  postEphemeral,
  updateMessage,
} from '../client.js';
import { logger } from '../../../system/logger.js';
import type { TriggerApproval } from '../../../system/routine-approval.js';
import { routineDigest } from '../../../system/routine-review.js';
import { editLiveTrigger } from '../../../system/trigger-edit.js';
import { triggersPanelBlocks } from '../../../system/trigger-panels.js';
import { announceTriggerChange } from '../../../system/trigger-scheduler.js';
import { loadTrigger } from '../../../system/trigger-store.js';
import { findTaskByThread } from '../../../tasks/persistence.js';
import { Task } from '../../../tasks/task.js';
import { expectDefined } from '../../../test-support/assertions.js';
import type { Trigger } from '../../../types/trigger.js';
import { editOpening } from '../trigger-edit-window.js';

type Field = { value?: string | null; selected_options?: unknown[] };
type ClickBody = {
  user: { id: string };
  channel: { id: string };
  message: { ts: string; thread_ts?: string };
  trigger_id: string;
};
type Click = { ack: () => Promise<void>; action: { value?: string }; body: ClickBody };
type Submission = {
  ack: (response?: unknown) => Promise<void>;
  body: { user: { id: string } };
  view: { private_metadata: string; state: { values: Record<string, Record<string, Field>> } };
};

const actions = new Map<string, (click: Click) => Promise<unknown>>();
const views = new Map<string, (submission: Submission) => Promise<unknown>>();
const boltApp = {
  action: (id: string, handler: (click: Click) => Promise<unknown>) => actions.set(id, handler),
  view: (id: string, handler: (submission: Submission) => Promise<unknown>) =>
    views.set(id, handler),
};

const openView = vi.fn<(args: { trigger_id: string; view: ModalView }) => Promise<unknown>>();

const THREAD_TS = '1722249000.000100';
const PLACE = { channel: 'C_THREAD', ts: '1722250000.000100', thread_ts: THREAD_TS };
/** A click on a card that sits in a thread. */
const CARD: ClickBody = {
  user: { id: 'U_CLICKER' },
  channel: { id: PLACE.channel },
  message: { ts: PLACE.ts, thread_ts: THREAD_TS },
  trigger_id: 'trigger-1',
};

const task = {
  handleTriggerApproval: vi.fn<(...args: unknown[]) => Promise<TriggerApproval>>(),
  updateSlackMessageSafely: vi
    .fn<(channel: string, ts: string, text: string, blocks: unknown[]) => Promise<void>>()
    .mockResolvedValue(undefined),
};

/** What one person alone was told, and where. */
const told = () => vi.mocked(postEphemeral).mock.calls;
const toldTexts = () => told().map((call) => call[2]);
const opened = () => expectDefined(openView.mock.calls[0])[0];
const origin = () => JSON.parse(expectDefined(opened().view.private_metadata)) as unknown;

async function submit(
  callbackId: string,
  privateMetadata: unknown,
  values: Record<string, Record<string, Field>>,
) {
  const ack = vi.fn().mockResolvedValue(undefined);
  await expectDefined(views.get(callbackId))({
    ack,
    body: { user: { id: 'U_CLICKER' } },
    view: { private_metadata: JSON.stringify(privateMetadata), state: { values } },
  });
  expect(ack).toHaveBeenCalledTimes(1);
  return ack;
}

const notAMember = () => vi.mocked(isInternalMemoryUser).mockReturnValue(false);
const unknownToSlack = () =>
  vi.mocked(getUserInfo).mockRejectedValue(new Error('users.info failed'));

beforeEach(() => {
  vi.clearAllMocks();
  actions.clear();
  views.clear();
  openView.mockResolvedValue({});
  vi.mocked(createFailFastSlackClient).mockReturnValue({ views: { open: openView } } as never);
  vi.mocked(getUserInfo).mockResolvedValue({ realName: 'Ada Lovelace' } as never);
  vi.mocked(isInternalMemoryUser).mockReturnValue(true);
  vi.mocked(Task.get).mockResolvedValue(task as never);
  vi.mocked(findTaskByThread).mockResolvedValue('task-1');
  registerTriggerApprovalHandlers(boltApp as never);
});

const TRIGGER_ID = 'trg-20260729-1056-6nd69p';

function makeTrigger(status: Trigger['status'], over: Partial<Trigger> = {}): Trigger {
  return {
    id: TRIGGER_ID,
    summary: 'the standup digest',
    status,
    created_by: 'U_REQ',
    created_at: '2026-07-29T10:56:00.000Z',
    binding: { type: 'channel', channel_id: 'C_STANDUP', channel_name: 'standup' },
    conditions: [
      {
        type: 'schedule',
        cron: '0 9 * * 1-5',
        tz: 'Europe/London',
        next_run_at: '2026-07-30T08:00:00.000Z',
      },
    ],
    action: { prompt: 'post the digest' },
    ...over,
  };
}

const ENTERED = {
  what: { what: { value: 'the weekly digest' } },
  instructions: { instructions: { value: 'post the weekly digest' } },
};
const EDIT = { summary: 'the weekly digest', prompt: 'post the weekly digest' };
const blank = (instructions: string) => ({
  ...ENTERED,
  instructions: { instructions: { value: instructions } },
});

describe('a proposed automation', () => {
  const pending = makeTrigger('pending');
  const ORIGIN = { trigger_id: TRIGGER_ID, digest: routineDigest(pending), ...PLACE };
  const APPROVED: TriggerApproval = {
    status: 'approved',
    trigger: { ...pending, status: 'enabled', summary: 'the weekly digest' },
    linked: [],
    awaitingOperator: [],
    created: [],
    edited: true,
  };

  beforeEach(() => {
    task.handleTriggerApproval.mockResolvedValue(APPROVED);
  });

  describe('its window submitted', () => {
    const submitApproval = (values = ENTERED) => submit('approve_trigger', ORIGIN, values);
    const card = () => expectDefined(task.updateSlackMessageSafely.mock.calls[0]);

    it('hands the decision the edit, what the card showed and whether it may be changed', async () => {
      await submitApproval();

      expect(findTaskByThread).toHaveBeenCalledWith(THREAD_TS);
      expect(task.handleTriggerApproval).toHaveBeenCalledExactlyOnceWith(
        { kind: 'slack_user', userId: 'U_CLICKER' },
        TRIGGER_ID,
        { shown: ORIGIN.digest, edit: EDIT, mayChange: true },
      );
    });

    it.each([
      ['a user not confirmed as a member', notAMember],
      ['a user Slack cannot look up', unknownToSlack],
    ])('says %s may not change it', async (_case, arrange) => {
      arrange();
      await submitApproval();

      expect(expectDefined(task.handleTriggerApproval.mock.calls[0])[2]).toMatchObject({
        mayChange: false,
      });
    });

    it.each([
      [true, '✅ Approved with edits by <@U_CLICKER> — *the weekly digest* is now on.'],
      [false, '✅ Approved by <@U_CLICKER> — *the weekly digest* is now on.'],
    ])('rewrites the card of an approval (edited: %s)', async (edited, text) => {
      task.handleTriggerApproval.mockResolvedValue({ ...APPROVED, edited });
      await submitApproval();

      expect(task.updateSlackMessageSafely.mock.calls).toEqual([['C_THREAD', PLACE.ts, text, []]]);
      expect(postEphemeral).not.toHaveBeenCalled();
    });

    it('leaves no button on the card, even in the conversation the automation runs in', async () => {
      const trigger = makeTrigger('enabled', {
        binding: { type: 'channel', channel_id: 'C_THREAD', channel_name: 'thread-home' },
      });
      task.handleTriggerApproval.mockResolvedValue({ ...APPROVED, trigger });
      await submitApproval();

      expect(card()[3]).toEqual([]);
    });

    it.each<[string, TriggerApproval, RegExp]>([
      [
        'its approver may not change it',
        { status: 'refused', reason: 'may_not_change' },
        /^Only a member of this workspace can change the values, so nothing was approved\. Click Approve again and leave them as they are\.$/,
      ],
      [
        'it can no longer deliver',
        { status: 'refused', reason: 'destination' },
        /can no longer deliver/,
      ],
      [
        'its card is out of date',
        { status: 'refused', reason: 'stale_card' },
        /This card is out of date/,
      ],
      [
        'it is no longer pending',
        { status: 'not_pending' },
        /^⚠️ Nothing was approved — this proposal was already approved, declined or replaced\.$/,
      ],
    ])(
      'tells only the submitter when nothing was approved because %s',
      async (_case, approval, text) => {
        task.handleTriggerApproval.mockResolvedValue(approval);
        await submitApproval();

        expect(task.updateSlackMessageSafely).not.toHaveBeenCalled();
        expect(told()).toEqual([['C_THREAD', 'U_CLICKER', expect.stringMatching(text), THREAD_TS]]);
      },
    );

    it('tells only the submitter when no task owns the card', async () => {
      vi.mocked(findTaskByThread).mockResolvedValue(null);
      await submitApproval();

      expect(Task.get).not.toHaveBeenCalled();
      expect(toldTexts()).toEqual([expect.stringContaining('Nothing was approved')]);
    });

    it.each([[''], ['  \n ']])('answers blank instructions %j in the ack', async (instructions) => {
      const ack = await submitApproval(blank(instructions));

      expect(ack).toHaveBeenCalledWith({
        response_action: 'errors',
        errors: { instructions: 'Instructions cannot be empty.' },
      });
      expect(task.handleTriggerApproval).not.toHaveBeenCalled();
    });

    it('reports the approval, not a failure, when the card cannot be rewritten', async () => {
      task.updateSlackMessageSafely.mockRejectedValueOnce(new Error('message_not_found'));
      await submitApproval();

      expect(toldTexts()).toEqual([expect.stringMatching(/Approved with edits .* is now on/)]);
    });

    it('says the approval could not be processed when it fails', async () => {
      task.handleTriggerApproval.mockRejectedValueOnce(new Error('disk is full'));
      await submitApproval();

      expect(task.updateSlackMessageSafely).not.toHaveBeenCalled();
      expect(toldTexts()).toEqual(['The approval could not be processed. Please try again.']);
    });

    it('ignores a window that does not name its trigger', async () => {
      const ack = await submit('approve_trigger', { digest: ORIGIN.digest }, ENTERED);

      expect(ack).toHaveBeenCalledWith();
      expect(findTaskByThread).not.toHaveBeenCalled();
    });
  });
});

describe('a running automation', () => {
  const running = makeTrigger('enabled');
  /** A panel in the channel the automation runs in. */
  const PANEL: ClickBody = {
    user: { id: 'U_CLICKER' },
    channel: { id: 'C_STANDUP' },
    message: { ts: PLACE.ts },
    trigger_id: 'trigger-1',
  };
  const ORIGIN = { trigger_id: TRIGGER_ID, channel: 'C_STANDUP', ts: PLACE.ts };
  const resolvePrivacy: unknown = expect.any(Function);
  const FROM_STANDUP = { origin: { kind: 'channel', channelId: 'C_STANDUP' }, resolvePrivacy };
  const FROM_DM = {
    origin: { kind: 'dm', userId: 'U_CLICKER', channelId: 'D_CLICKER' },
    resolvePrivacy,
  };
  const SAVED: Trigger = { ...running, summary: EDIT.summary, action: { prompt: EDIT.prompt } };
  const CHANGES = ['summary: "the standup digest" → "the weekly digest"'];
  /** The message the Edit was clicked in, as it was posted. */
  const POSTED = { text: 'Automations visible here (1)', blocks: triggersPanelBlocks([running]) };

  beforeEach(() => {
    vi.mocked(fetchMessage).mockResolvedValue(POSTED);
    vi.mocked(updateMessage).mockResolvedValue(undefined);
    vi.mocked(editOpening).mockResolvedValue({ status: 'open', trigger: running });
    vi.mocked(editLiveTrigger).mockResolvedValue({
      status: 'changed',
      trigger: SAVED,
      changes: CHANGES,
    });
  });

  describe('Edit clicked', () => {
    async function clickEdit(body = PANEL): Promise<void> {
      const ack = vi.fn().mockResolvedValue(undefined);
      await expectDefined(actions.get('edit_trigger'))({
        ack,
        action: { value: TRIGGER_ID },
        body,
      });
      expect(ack).toHaveBeenCalledTimes(1);
    }

    it.each([
      ['a channel', PANEL, FROM_STANDUP],
      ['a DM, as the DM of whoever clicked', { ...PANEL, channel: { id: 'D_CLICKER' } }, FROM_DM],
    ])('asks whether the window opens from %s', async (_case, body, from) => {
      await clickEdit(body);

      expect(editOpening).toHaveBeenCalledExactlyOnceWith(TRIGGER_ID, from);
    });

    it('opens the window, changing nothing', async () => {
      await clickEdit();

      expect(opened().trigger_id).toBe('trigger-1');
      expect(opened().view.callback_id).toBe('edit_trigger');
      expect(origin()).toEqual(ORIGIN);
      expect(editLiveTrigger).not.toHaveBeenCalled();
      expect(postEphemeral).not.toHaveBeenCalled();
    });

    it('remembers the thread of a panel that sits in one', async () => {
      await clickEdit(CARD);

      expect(origin()).toMatchObject({ channel: 'C_THREAD', thread_ts: THREAD_TS });
    });

    it.each([
      ['gone', 'ℹ️ This automation no longer exists, so there is nothing to change.'],
      ['not_visible', "This automation can't be edited from this conversation."],
    ] as const)(
      'opens no window and tells only the clicker when the automation is %s',
      async (status, text) => {
        vi.mocked(editOpening).mockResolvedValue({ status });

        await clickEdit(CARD);

        expect(openView).not.toHaveBeenCalled();
        expect(told()).toEqual([['C_THREAD', 'U_CLICKER', text, THREAD_TS]]);
      },
    );

    it('tells only the clicker when the window cannot open, and changes nothing', async () => {
      openView.mockRejectedValueOnce(new Error('expired_trigger_id'));

      await clickEdit();

      expect(editLiveTrigger).not.toHaveBeenCalled();
      expect(toldTexts()).toEqual([
        '⚠️ The window could not open, so nothing was changed. Click Edit again.',
      ]);
    });

    describe('decided for real, over what the handler asks Slack', () => {
      beforeEach(async () => {
        const actual = await vi.importActual<typeof import('../trigger-edit-window.js')>(
          '../trigger-edit-window.js',
        );
        vi.mocked(editOpening).mockImplementation(actual.editOpening);
        vi.mocked(loadTrigger).mockResolvedValue(running);
        vi.mocked(fetchChannelIsPrivate).mockResolvedValue(false);
      });

      it('asks nothing in the conversation the automation runs in', async () => {
        await clickEdit();

        expect(fetchChannelIsPrivate).not.toHaveBeenCalled();
        expect(openView).toHaveBeenCalledTimes(1);
      });

      it('opens from another conversation after asking about the one channel it runs in, a public one', async () => {
        await clickEdit(CARD);

        expect(fetchChannelIsPrivate).toHaveBeenCalledExactlyOnceWith('C_STANDUP');
        expect(openView).toHaveBeenCalledTimes(1);
        expect(postEphemeral).not.toHaveBeenCalled();
      });

      it('does not open from another conversation when that lookup fails, and tells only the clicker', async () => {
        vi.mocked(fetchChannelIsPrivate).mockRejectedValueOnce(new Error('ratelimited'));

        await clickEdit(CARD);

        expect(fetchChannelIsPrivate).toHaveBeenCalledExactlyOnceWith('C_STANDUP');
        expect(openView).not.toHaveBeenCalled();
        expect(toldTexts()).toEqual(["This automation can't be edited from this conversation."]);
      });
    });
  });

  describe('its window submitted', () => {
    const submitEdit = (values = ENTERED, metadata: unknown = ORIGIN) =>
      submit('edit_trigger', metadata, values);

    it.each([
      ['a channel', ORIGIN, FROM_STANDUP],
      ['a DM', { ...ORIGIN, channel: 'D_CLICKER' }, FROM_DM],
    ])(
      'asks whether the window still opens from %s, then hands the decision the edit and whether it may be changed',
      async (_case, metadata, from) => {
        const ack = await submitEdit(ENTERED, metadata);

        expect(ack).toHaveBeenCalledWith();
        expect(editOpening).toHaveBeenCalledExactlyOnceWith(TRIGGER_ID, from);
        expect(editLiveTrigger).toHaveBeenCalledExactlyOnceWith(TRIGGER_ID, EDIT, true);
      },
    );

    it.each([
      ['a user not confirmed as a member', notAMember],
      ['a user Slack cannot look up', unknownToSlack],
    ])('says %s may not change it', async (_case, arrange) => {
      arrange();
      await submitEdit();

      expect(expectDefined(vi.mocked(editLiveTrigger).mock.calls[0])[2]).toBe(false);
    });

    it('announces a saved edit with who made it, and records what changed', async () => {
      await submitEdit();

      expect(announceTriggerChange).toHaveBeenCalledExactlyOnceWith(SAVED, 'edited', 'U_CLICKER');
      expect(logger.server).toHaveBeenCalledWith(
        `Trigger ${TRIGGER_ID} edited by U_CLICKER (${CHANGES.join('; ')})`,
      );
      expect(postEphemeral).not.toHaveBeenCalled();
    });

    it('tells the submitter when the notice is posted in another conversation', async () => {
      await submitEdit(ENTERED, { ...ORIGIN, ...PLACE });

      expect(announceTriggerChange).toHaveBeenCalledExactlyOnceWith(SAVED, 'edited', 'U_CLICKER');
      expect(told()).toEqual([
        ['C_THREAD', 'U_CLICKER', '✏️ Automation updated — *the weekly digest*', THREAD_TS],
      ]);
    });

    it('tells the submitter of a DM automation, whose edit posts no notice', async () => {
      const saved: Trigger = {
        ...SAVED,
        binding: {
          type: 'user',
          user_id: 'U_CLICKER',
          channel_id: 'D_CLICKER',
          channel_name: 'DM with Dana',
        },
      };
      vi.mocked(editLiveTrigger).mockResolvedValue({
        status: 'changed',
        trigger: saved,
        changes: CHANGES,
      });

      await submitEdit(ENTERED, { ...ORIGIN, channel: 'D_CLICKER' });

      expect(told()).toEqual([
        ['D_CLICKER', 'U_CLICKER', '✏️ Automation updated — *the weekly digest*', undefined],
      ]);
    });

    it('shows the new name on the row of the panel the Edit was clicked in', async () => {
      await submitEdit(ENTERED, { ...ORIGIN, ...PLACE });

      expect(fetchMessage).toHaveBeenCalledExactlyOnceWith('C_THREAD', PLACE.ts, THREAD_TS);
      expect(updateMessage).toHaveBeenCalledExactlyOnceWith(
        'C_THREAD',
        PLACE.ts,
        POSTED.text,
        triggersPanelBlocks([SAVED]),
      );
    });

    it.each([
      ['is gone', null],
      ['no longer lists the automation', { ...POSTED, blocks: [] }],
    ])('rewrites nothing when that message %s', async (_case, message) => {
      vi.mocked(fetchMessage).mockResolvedValue(message);

      await submitEdit();

      expect(updateMessage).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it.each([
      ['read', () => vi.mocked(fetchMessage).mockRejectedValueOnce(new Error('ratelimited'))],
      ['rewritten', () => vi.mocked(updateMessage).mockRejectedValueOnce(new Error('ratelimited'))],
    ])(
      'only logs a panel that cannot be %s: the notice and the confirmation still go out',
      async (_case, arrange) => {
        arrange();

        await submitEdit(ENTERED, { ...ORIGIN, ...PLACE });

        expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
          'Slack',
          'Could not update the panel an Edit window was opened from',
          new Error('ratelimited'),
        );
        expect(logger.error).not.toHaveBeenCalled();
        expect(announceTriggerChange).toHaveBeenCalledExactlyOnceWith(SAVED, 'edited', 'U_CLICKER');
        expect(toldTexts()).toEqual(['✏️ Automation updated — *the weekly digest*']);
      },
    );

    it.each(['unchanged', 'refused', 'gone'] as const)(
      'tells only the submitter why nothing was saved, and leaves the panel as it is, when the outcome is %s',
      async (status) => {
        vi.mocked(editLiveTrigger).mockResolvedValue({ status });

        await submitEdit();

        expect(toldTexts()).toEqual([NOT_CHANGED_TEXT[status]]);
        expect(announceTriggerChange).not.toHaveBeenCalled();
        expect(fetchMessage).not.toHaveBeenCalled();
        expect(updateMessage).not.toHaveBeenCalled();
      },
    );

    it.each(['not_visible', 'gone'] as const)(
      'saves nothing and tells only the submitter when the window would no longer open: %s',
      async (status) => {
        vi.mocked(editOpening).mockResolvedValue({ status });

        await submitEdit();

        expect(editLiveTrigger).not.toHaveBeenCalled();
        expect(toldTexts()).toEqual([NOT_CHANGED_TEXT[status]]);
        expect(announceTriggerChange).not.toHaveBeenCalled();
        expect(updateMessage).not.toHaveBeenCalled();
      },
    );

    it.each([[''], ['  \n ']])('answers blank instructions %j in the ack', async (instructions) => {
      const ack = await submitEdit(blank(instructions));

      expect(ack).toHaveBeenCalledExactlyOnceWith({
        response_action: 'errors',
        errors: { instructions: 'Instructions cannot be empty.' },
      });
      expect(editLiveTrigger).not.toHaveBeenCalled();
    });

    it('tells the submitter when the edit could not be saved', async () => {
      vi.mocked(editLiveTrigger).mockRejectedValueOnce(new Error('disk is full'));

      await submitEdit();

      expect(toldTexts()).toEqual(['⚠️ The change could not be saved. Click Edit again.']);
      expect(announceTriggerChange).not.toHaveBeenCalled();
    });

    it('ignores a window that does not name its trigger', async () => {
      await submitEdit(ENTERED, { channel: 'C_STANDUP' });

      expect(editLiveTrigger).not.toHaveBeenCalled();
      expect(postEphemeral).not.toHaveBeenCalled();
    });
  });
});
