// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The handlers of a tool call's approval, as glue: what each reads, which decision it calls with what, and how
 * it shows each outcome. A click is the human gate on a consequential action, so these cases also pin whose
 * identity is carried into it. The decisions are stubbed; their rules are pinned where they live.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModalView } from '@slack/web-api';

vi.mock('../client.js', () => ({
  createFailFastSlackClient: vi.fn(),
  getUserInfo: vi.fn(),
  isExternalUser: vi.fn(),
  isInternalMemoryUser: vi.fn(),
  postEphemeral: vi.fn(),
}));
vi.mock('../../../tasks/persistence.js', () => ({ loadMetadata: vi.fn() }));
vi.mock('../../../tasks/task.js', () => ({ Task: { get: vi.fn() } }));
vi.mock('../../../system/logger.js', () => ({
  logger: { system: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), server: vi.fn() },
}));

import { registerToolApprovalHandlers } from '../tool-approval-handlers.js';
import {
  createFailFastSlackClient,
  getUserInfo,
  isExternalUser,
  isInternalMemoryUser,
  postEphemeral,
} from '../client.js';
import { logger } from '../../../system/logger.js';
import { loadMetadata } from '../../../tasks/persistence.js';
import { Task } from '../../../tasks/task.js';
import { expectDefined } from '../../../test-support/assertions.js';
import type { TaskMetadata } from '../../../types/task.js';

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

const APPROVER = { id: 'U_CLICKER', name: 'Ada Lovelace' };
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

const TASK_ID = 'task-20260101-1823-abc123';
const INPUT = { body: 'Ship it on Monday', count: 2, force: false, note: null };
const REQUESTED_AT = new Date().toISOString();
const ORIGIN = { task_id: TASK_ID, digest: 'digest-1', requested_at: REQUESTED_AT, ...PLACE };

const task = {
  handleToolCallApproval: vi.fn(),
  handleToolCallDenial: vi.fn(),
  updateSlackMessageSafely: vi
    .fn<(channel: string, ts: string, text: string, blocks: unknown[]) => Promise<void>>()
    .mockResolvedValue(undefined),
};

/** What one person alone was told, and where. */
const told = () => vi.mocked(postEphemeral).mock.calls;
const toldTexts = () => told().map((call) => call[2]);
const opened = () => expectDefined(openView.mock.calls[0])[0];
const origin = () => JSON.parse(expectDefined(opened().view.private_metadata)) as unknown;
/** What the card was rewritten to. */
const card = () => task.updateSlackMessageSafely.mock.calls;

function pendingCall(
  slot: Partial<NonNullable<TaskMetadata['pending_tool_approval']>> = {},
): TaskMetadata {
  const metadata: Partial<TaskMetadata> = {
    pending_tool_approval: {
      digest: 'digest-1',
      server: 'notes',
      tool: 'send_note',
      summary: 'Send a note',
      heading: 'Send a note',
      requested_by: 'pm-agent',
      requested_at: REQUESTED_AT,
      input: INPUT,
      ...slot,
    },
  };
  return metadata as TaskMetadata;
}

async function click(actionId: 'approve_tool_call' | 'deny_tool_call'): Promise<void> {
  const ack = vi.fn().mockResolvedValue(undefined);
  await expectDefined(actions.get(actionId))({
    ack,
    action: { value: `${TASK_ID}|digest-1` },
    body: CARD,
  });
  expect(ack).toHaveBeenCalledTimes(1);
}

const entered = (fields: { body?: string; count?: string } = {}) => ({
  arg_0: { arg_0: { value: fields.body ?? INPUT.body } },
  arg_1: { arg_1: { value: fields.count ?? '2' } },
  arg_2: { arg_2: { selected_options: [] } },
});

async function submit(privateMetadata: unknown, values: Record<string, Record<string, Field>>) {
  const ack = vi.fn().mockResolvedValue(undefined);
  await expectDefined(views.get('approve_tool_call'))({
    ack,
    body: { user: { id: 'U_CLICKER' } },
    view: { private_metadata: JSON.stringify(privateMetadata), state: { values } },
  });
  expect(ack).toHaveBeenCalledTimes(1);
  return ack;
}

const anExternalUser = () => vi.mocked(isExternalUser).mockReturnValue(true);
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
  vi.mocked(isExternalUser).mockReturnValue(false);
  vi.mocked(isInternalMemoryUser).mockReturnValue(true);
  vi.mocked(Task.get).mockResolvedValue(task as never);
  vi.mocked(loadMetadata).mockResolvedValue(pendingCall());
  registerToolApprovalHandlers(boltApp as never);
});

describe('Approve clicked', () => {
  const NOT_EDITABLE = pendingCall({ input: undefined });

  beforeEach(() => {
    task.handleToolCallApproval.mockResolvedValue('resolved');
  });

  it('opens the window of a call that can be edited, from disk alone, and approves nothing', async () => {
    await click('approve_tool_call');

    expect(loadMetadata).toHaveBeenCalledWith(TASK_ID);
    expect(Task.get).not.toHaveBeenCalled();
    expect(createFailFastSlackClient).toHaveBeenCalledExactlyOnceWith(3000);
    expect(opened().trigger_id).toBe('trigger-1');
    expect(opened().view.callback_id).toBe('approve_tool_call');
    expect(origin()).toEqual(ORIGIN);
    expect(card()).toEqual([]);
    expect(postEphemeral).not.toHaveBeenCalled();
  });

  it.each([
    ['has nothing to edit', NOT_EDITABLE],
    ['is no longer the pending one', pendingCall({ digest: 'digest-2' })],
    ['has expired', pendingCall({ requested_at: '2020-01-01T00:00:00.000Z' })],
    ['has no metadata on disk', null],
  ])(
    'approves the exact call the button names, without a window, when it %s',
    async (_case, metadata) => {
      vi.mocked(loadMetadata).mockResolvedValue(metadata);

      await click('approve_tool_call');

      expect(openView).not.toHaveBeenCalled();
      expect(Task.get).toHaveBeenCalledWith(TASK_ID);
      expect(task.handleToolCallApproval).toHaveBeenCalledExactlyOnceWith(APPROVER, 'digest-1');
      expect(card()).toEqual([
        ['C_THREAD', PLACE.ts, '✅ *Tool call approved* by <@U_CLICKER>', []],
      ]);
    },
  );

  it('omits an external clicker from the audit finding but still resolves', async () => {
    vi.mocked(loadMetadata).mockResolvedValue(NOT_EDITABLE);
    anExternalUser();

    await click('approve_tool_call');

    expect(task.handleToolCallApproval).toHaveBeenCalledExactlyOnceWith(undefined, 'digest-1');
  });

  it('tells only the clicker when the window cannot open, and approves nothing', async () => {
    openView.mockRejectedValueOnce(new Error('expired_trigger_id'));

    await click('approve_tool_call');

    expect(Task.get).not.toHaveBeenCalled();
    expect(told()).toEqual([
      [
        'C_THREAD',
        'U_CLICKER',
        '⚠️ The approval window could not open, so nothing was approved. Click Approve again.',
        THREAD_TS,
      ],
    ]);
  });
});

describe('Deny clicked', () => {
  it('denies the call named by the digest, whether or not it can be edited', async () => {
    task.handleToolCallDenial.mockResolvedValue('resolved');

    await click('deny_tool_call');

    expect(openView).not.toHaveBeenCalled();
    expect(task.handleToolCallDenial).toHaveBeenCalledExactlyOnceWith('digest-1');
    expect(card()).toEqual([['C_THREAD', PLACE.ts, '❌ *Tool call denied* by <@U_CLICKER>', []]]);
  });
});

it.each(['approve_tool_call', 'deny_tool_call'] as const)(
  '%s on a stale card says nothing ran',
  async (actionId) => {
    vi.mocked(loadMetadata).mockResolvedValue(null);
    task.handleToolCallApproval.mockResolvedValue('stale');
    task.handleToolCallDenial.mockResolvedValue('stale');

    await click(actionId);

    expect(card()).toEqual([
      ['C_THREAD', PLACE.ts, expect.stringContaining('This approval prompt is stale'), []],
    ]);
  },
);

describe('the window submitted', () => {
  const submitCall = (fields?: Parameters<typeof entered>[0], metadata: unknown = ORIGIN) =>
    submit(metadata, entered(fields));

  beforeEach(() => {
    task.handleToolCallApproval.mockResolvedValue('edited');
  });

  it('hands the decision the entered values, the request and whether they may be changed', async () => {
    const ack = await submitCall({ body: 'Ship it on Tuesday', count: '3' });

    expect(ack).toHaveBeenCalledWith();
    expect(Task.get).toHaveBeenCalledWith(TASK_ID);
    expect(task.handleToolCallApproval).toHaveBeenCalledExactlyOnceWith(APPROVER, 'digest-1', {
      input: { body: 'Ship it on Tuesday', count: 3, force: false, note: null },
      requestedAt: REQUESTED_AT,
      mayChange: true,
    });
  });

  it("omits an external submitter's identity, as the button does", async () => {
    anExternalUser();
    await submitCall();

    expect(task.handleToolCallApproval).toHaveBeenCalledExactlyOnceWith(
      undefined,
      'digest-1',
      expect.objectContaining({ mayChange: true }),
    );
  });

  it.each([
    ['a user not confirmed as a member', notAMember, APPROVER],
    ['a user Slack cannot look up', unknownToSlack, { id: 'U_CLICKER', name: 'U_CLICKER' }],
  ])('says %s may not change values', async (_case, arrange, approver) => {
    arrange();
    await submitCall();

    expect(task.handleToolCallApproval).toHaveBeenCalledExactlyOnceWith(
      approver,
      'digest-1',
      expect.objectContaining({ mayChange: false }),
    );
  });

  it.each([
    ['edited', '✅ *Tool call approved with edits* by <@U_CLICKER>'],
    ['resolved', '✅ *Tool call approved* by <@U_CLICKER>'],
  ])('retires the card when the call was %s', async (outcome, text) => {
    task.handleToolCallApproval.mockResolvedValue(outcome);
    await submitCall();

    expect(card()).toEqual([['C_THREAD', PLACE.ts, text, []]]);
    expect(postEphemeral).not.toHaveBeenCalled();
  });

  it.each([
    [
      'stale',
      '⚠️ Nothing was approved — the approval request changed, expired, or was already resolved.',
    ],
    [
      'refused',
      'Only a member of this workspace can change the values, so nothing was approved. ' +
        'Click Approve again and leave them as they are.',
    ],
  ])(
    'tells only the submitter when the approval was %s, leaving the card alone',
    async (outcome, text) => {
      task.handleToolCallApproval.mockResolvedValue(outcome);
      await submitCall();

      expect(card()).toEqual([]);
      expect(told()).toEqual([['C_THREAD', 'U_CLICKER', text, THREAD_TS]]);
    },
  );

  it('answers field errors in the ack, on their blocks, and approves nothing', async () => {
    const ack = await submitCall({ count: 'abc' });

    expect(ack).toHaveBeenCalledWith({
      response_action: 'errors',
      errors: { arg_1: 'Enter a number.' },
    });
    expect(Task.get).not.toHaveBeenCalled();
  });

  it.each([
    [
      'the call is no longer the pending one',
      () => vi.mocked(loadMetadata).mockResolvedValue(pendingCall({ digest: 'digest-2' })),
      ORIGIN,
    ],
    [
      'the window was opened for an earlier request',
      () => {},
      { ...ORIGIN, requested_at: '2020-01-01T00:00:00.000Z' },
    ],
    [
      'the task cannot be read',
      () => vi.mocked(loadMetadata).mockRejectedValue(new Error('disk')),
      ORIGIN,
    ],
  ])(
    'acks and tells the submitter, without loading the task, when %s',
    async (_case, arrange, metadata) => {
      arrange();
      const ack = await submitCall({ body: 'Ship it on Tuesday' }, metadata);

      expect(ack).toHaveBeenCalledWith();
      expect(Task.get).not.toHaveBeenCalled();
      expect(toldTexts()).toEqual([expect.stringContaining('Nothing was approved')]);
    },
  );

  it('does the same when the window lacks a field of the call', async () => {
    const ack = await submit(ORIGIN, { arg_0: { arg_0: { value: 'Hi' } } });

    expect(ack).toHaveBeenCalledWith();
    expect(Task.get).not.toHaveBeenCalled();
    expect(toldTexts()).toEqual([expect.stringContaining('Nothing was approved')]);
  });

  it('ignores a window that does not name its call', async () => {
    const ack = await submitCall({}, { digest: 'digest-1' });

    expect(ack).toHaveBeenCalledWith();
    expect(loadMetadata).not.toHaveBeenCalled();
    expect(postEphemeral).not.toHaveBeenCalled();
  });

  it('logs a failed approval instead of rejecting the Bolt handler', async () => {
    const failure = new Error('task is gone');
    vi.mocked(Task.get).mockRejectedValueOnce(failure);

    await submitCall();

    expect(logger.error).toHaveBeenCalledWith(
      'Server',
      'Error handling a tool-call approval submission',
      failure,
    );
  });
});
