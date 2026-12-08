/**
 * The Slack approval buttons for edit mode, max mode, research budget and MCP
 * tool calls. A click is the human gate on a consequential action, so these
 * cases pin which Task resolution each button reaches, whose identity is
 * carried into it, and that a stale tool-call card says nothing ran.
 *
 * The handlers are registered inline in `mountSlackApp`, so the app is mounted
 * on a fake Bolt that keeps `app.action` registrations, as
 * `trigger-card-resolution.test.ts` does.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Application } from 'express';
import type { ModalView } from '@slack/web-api';

type Click = {
  ack: () => Promise<void>;
  action: { value?: string };
  body: {
    user?: { id: string };
    channel?: { id: string };
    message?: { ts: string; thread_ts?: string };
    trigger_id?: string;
  };
};

type Submission = {
  ack: (response?: unknown) => Promise<void>;
  body: { user: { id: string } };
  view: {
    private_metadata: string;
    state: {
      values: Record<
        string,
        Record<string, { value?: string | null; selected_options?: unknown[] }>
      >;
    };
  };
};

// events.ts loads Bolt through `createRequire`, which bypasses vitest's module
// registry, so `module` is mocked and its `createRequire` hands back a fake Bolt.
const bolt = vi.hoisted(() => {
  const actions = new Map<string, (click: Click) => Promise<unknown>>();
  const views = new Map<string, (submission: Submission) => Promise<unknown>>();
  class FakeApp {
    constructor(_options: unknown) {}
    event(_name: string, _handler: unknown) {}
    action(name: string | RegExp, handler: (click: Click) => Promise<unknown>) {
      actions.set(String(name), handler);
    }
    view(callbackId: string, handler: (submission: Submission) => Promise<unknown>) {
      views.set(callbackId, handler);
    }
  }
  class FakeReceiver {
    constructor(_options: unknown) {}
  }
  return {
    actions,
    views,
    exports: { App: FakeApp, ExpressReceiver: FakeReceiver, SocketModeReceiver: FakeReceiver },
  };
});

vi.mock('module', async (importOriginal) => {
  const actual = await importOriginal<typeof import('module')>();
  return {
    ...actual,
    createRequire: (url: string | URL) => {
      const real = actual.createRequire(url);
      const patched = (id: string): unknown => (id === '@slack/bolt' ? bolt.exports : real(id));
      return Object.assign(patched, real);
    },
  };
});

vi.mock('../client.js', () => ({
  initSlackClient: vi.fn(),
  getBotUserId: vi.fn().mockReturnValue('U_BOT'),
  getBotId: vi.fn().mockReturnValue('B_OURS'),
  setSlackDryRun: vi.fn(),
  getUserInfo: vi.fn(),
  isExternalUser: vi.fn(),
  isInternalMemoryUser: vi.fn(),
  getSlackClient: vi.fn(),
  postEphemeral: vi.fn(),
}));
vi.mock('../../../system/trigger-scheduler.js', () => ({
  getChannelMessageTriggers: vi.fn().mockReturnValue([]),
}));
vi.mock('../../../tasks/persistence.js', () => ({
  findTaskByThread: vi.fn(),
  loadMetadata: vi.fn(),
}));
vi.mock('../../../tasks/task.js', () => ({ Task: { get: vi.fn() } }));
vi.mock('../channel-canvas.js', () => ({ ensureChannelCanvas: vi.fn() }));
vi.mock('../channel-pins.js', () => ({ ensureChannelPins: vi.fn() }));
vi.mock('../title.js', () => ({ setAssistantThreadTitle: vi.fn() }));
vi.mock('../../../tasks/title-generator.js', () => ({
  generateTitleAndSync: () => Promise.resolve(),
}));
vi.mock('../../../system/shutdown.js', () => ({
  getIsShuttingDown: vi.fn().mockReturnValue(false),
}));
vi.mock('../../../system/workdir.js', () => ({
  SESSIONS_DIR: '/tmp/sessions',
  WORKDIR: '/tmp/workdir',
}));
vi.mock('../../../system/logger.js', () => ({
  logger: {
    system: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    plain: vi.fn(),
    server: vi.fn(),
  },
}));

import { mountSlackApp } from '../events.js';
import {
  getSlackClient,
  getUserInfo,
  isExternalUser,
  isInternalMemoryUser,
  postEphemeral,
} from '../client.js';
import { Task } from '../../../tasks/task.js';
import { loadMetadata } from '../../../tasks/persistence.js';
import type { TaskMetadata } from '../../../types/task.js';
import { logger } from '../../../system/logger.js';
import { expectDefined } from '../../../test-support/assertions.js';

const TASK_ID = 'task-20260101-1823-abc123';
const CARD = { channel: { id: 'C_THREAD' }, message: { ts: '1722250000.000100' } };

function makeTask() {
  return {
    updateSlackMessageSafely: vi
      .fn<(channel: string, ts: string, text: string, blocks: unknown[]) => Promise<void>>()
      .mockResolvedValue(undefined),
    handleEditModeApproval: vi.fn().mockResolvedValue(undefined),
    handleEditModeDenial: vi.fn().mockResolvedValue(undefined),
    handleMaxModeApproval: vi.fn().mockResolvedValue(undefined),
    handleMaxModeDenial: vi.fn().mockResolvedValue(undefined),
    handleResearchBudgetApproval: vi.fn().mockResolvedValue(undefined),
    handleResearchBudgetDenial: vi.fn().mockResolvedValue(undefined),
    handleToolCallApproval: vi.fn().mockResolvedValue('resolved'),
    handleToolCallDenial: vi.fn().mockResolvedValue('resolved'),
    handleToolCallEdit: vi.fn().mockResolvedValue('edited'),
  };
}

let task: ReturnType<typeof makeTask>;

async function click(actionId: string, value: string | undefined = TASK_ID): Promise<void> {
  const handler = expectDefined(bolt.actions.get(actionId));
  const ack = vi.fn().mockResolvedValue(undefined);
  await handler({ ack, action: { value }, body: { user: { id: 'U_CLICKER' }, ...CARD } });
  expect(ack).toHaveBeenCalledTimes(1);
}

function cardText(): string {
  expect(task.updateSlackMessageSafely).toHaveBeenCalledTimes(1);
  const [channel, ts, text, blocks] = expectDefined(task.updateSlackMessageSafely.mock.calls[0]);
  expect([channel, ts, blocks]).toEqual(['C_THREAD', '1722250000.000100', []]);
  return text;
}

beforeEach(async () => {
  vi.clearAllMocks();
  bolt.actions.clear();
  bolt.views.clear();
  task = makeTask();
  vi.mocked(Task.get).mockResolvedValue(task as never);
  vi.mocked(getUserInfo).mockResolvedValue({
    realName: 'Ada Lovelace',
    email: 'ada@example.test',
  } as never);
  vi.mocked(isExternalUser).mockReturnValue(false);
  vi.mocked(isInternalMemoryUser).mockReturnValue(true);
  vi.mocked(loadMetadata).mockResolvedValue(null);
  await mountSlackApp({} as Application, {
    slackBotToken: 'xoxb-test',
    slackAppToken: 'xapp-test',
  });
});

describe('edit mode buttons', () => {
  it('approves with the clicker as commit author and retires the buttons', async () => {
    await click('approve_edit_mode');

    expect(Task.get).toHaveBeenCalledWith(TASK_ID);
    expect(task.handleEditModeApproval).toHaveBeenCalledExactlyOnceWith({
      id: 'U_CLICKER',
      name: 'Ada Lovelace',
      email: 'ada@example.test',
    });
    expect(cardText()).toBe('✅ *Edit mode approved* by <@U_CLICKER>');
  });

  it('approves for an external clicker but keeps their identity out of git history', async () => {
    vi.mocked(isExternalUser).mockReturnValue(true);
    await click('approve_edit_mode');
    expect(task.handleEditModeApproval).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  it('still approves when the approver lookup fails', async () => {
    vi.mocked(getUserInfo).mockRejectedValue(new Error('users.info failed'));
    await click('approve_edit_mode');
    expect(task.handleEditModeApproval).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  it('denies without approving', async () => {
    await click('deny_edit_mode');
    expect(task.handleEditModeDenial).toHaveBeenCalledTimes(1);
    expect(task.handleEditModeApproval).not.toHaveBeenCalled();
    expect(cardText()).toBe('❌ *Edit mode denied* by <@U_CLICKER>');
  });

  it('ignores a click that carries no task id', async () => {
    await click('approve_edit_mode', '');
    expect(Task.get).not.toHaveBeenCalled();
  });

  it('logs a failed resolution instead of rejecting the Bolt handler', async () => {
    const failure = new Error('task is gone');
    vi.mocked(Task.get).mockRejectedValue(failure);
    await click('approve_edit_mode');
    expect(logger.error).toHaveBeenCalledWith(
      'Server',
      'Error handling edit mode approval',
      failure,
    );
  });
});

describe('max mode and research budget buttons', () => {
  it('approves max mode with the clicker name for the audit finding', async () => {
    await click('approve_max_mode');
    expect(task.handleMaxModeApproval).toHaveBeenCalledExactlyOnceWith('Ada Lovelace');
    expect(cardText()).toBe('✅ *Max mode approved* by <@U_CLICKER>');
  });

  it.each([
    ['deny_max_mode', 'handleMaxModeDenial', '❌ *Max mode denied* by <@U_CLICKER>'],
    [
      'approve_research_budget',
      'handleResearchBudgetApproval',
      '✅ *Research budget extended* by <@U_CLICKER> (+5 requests)',
    ],
    [
      'deny_research_budget',
      'handleResearchBudgetDenial',
      '❌ *Additional research denied* by <@U_CLICKER>',
    ],
  ] as const)('%s resolves through %s', async (actionId, handler, text) => {
    await click(actionId);
    expect(task[handler]).toHaveBeenCalledTimes(1);
    expect(cardText()).toBe(text);
  });
});

describe('tool call buttons', () => {
  const VALUE = `${TASK_ID}|digest-1`;

  it('approves the exact call named by the button digest', async () => {
    await click('approve_tool_call', VALUE);
    expect(Task.get).toHaveBeenCalledWith(TASK_ID);
    expect(task.handleToolCallApproval).toHaveBeenCalledExactlyOnceWith(
      { id: 'U_CLICKER', name: 'Ada Lovelace' },
      'digest-1',
    );
    expect(cardText()).toBe('✅ *Tool call approved* by <@U_CLICKER>');
  });

  it('omits an external clicker from the audit finding but still resolves', async () => {
    vi.mocked(isExternalUser).mockReturnValue(true);
    await click('approve_tool_call', VALUE);
    expect(task.handleToolCallApproval).toHaveBeenCalledExactlyOnceWith(undefined, 'digest-1');
  });

  it('denies the call named by the digest', async () => {
    await click('deny_tool_call', VALUE);
    expect(task.handleToolCallDenial).toHaveBeenCalledExactlyOnceWith('digest-1');
    expect(cardText()).toBe('❌ *Tool call denied* by <@U_CLICKER>');
  });

  it.each(['approve_tool_call', 'deny_tool_call'])(
    '%s on a stale card says nothing ran',
    async (actionId) => {
      task.handleToolCallApproval.mockResolvedValue('stale');
      task.handleToolCallDenial.mockResolvedValue('stale');
      await click(actionId, VALUE);
      expect(cardText()).toContain('This approval prompt is stale');
    },
  );
});

describe('tool call approval window', () => {
  const VALUE = `${TASK_ID}|digest-1`;
  const THREAD_TS = '1722240000.000100';
  const INPUT = {
    body: 'Ship it on Monday',
    count: 2,
    force: false,
    pinned: true,
    tags: ['a'],
    note: null,
  };
  const REQUESTED_AT = new Date().toISOString();
  const openView = vi
    .fn<(args: { trigger_id: string; view: ModalView }) => Promise<unknown>>()
    .mockResolvedValue({});

  function metadataWithSlot(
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

  beforeEach(() => {
    vi.mocked(getSlackClient).mockReturnValue({ views: { open: openView } } as never);
    vi.mocked(loadMetadata).mockResolvedValue(metadataWithSlot());
  });

  async function clickApprove(): Promise<void> {
    const handler = expectDefined(bolt.actions.get('approve_tool_call'));
    await handler({
      ack: vi.fn().mockResolvedValue(undefined),
      action: { value: VALUE },
      body: {
        user: { id: 'U_CLICKER' },
        trigger_id: 'trigger-1',
        channel: CARD.channel,
        message: { ...CARD.message, thread_ts: THREAD_TS },
      },
    });
  }

  async function submit(
    fields: { body?: string | null; count?: string; force?: boolean; tags?: string },
    { requestedAt = REQUESTED_AT, drop }: { requestedAt?: string; drop?: string } = {},
  ): Promise<ReturnType<typeof vi.fn>> {
    const handler = expectDefined(bolt.views.get('approve_tool_call'));
    const ack = vi.fn().mockResolvedValue(undefined);
    const values: Record<
      string,
      Record<string, { value?: string | null; selected_options?: unknown[] }>
    > = {
      arg_0: { arg_0: { value: fields.body ?? INPUT.body } },
      arg_1: { arg_1: { value: fields.count ?? '2' } },
      arg_2: { arg_2: { selected_options: fields.force ? [{ value: 'true' }] : [] } },
      arg_3: { arg_3: { selected_options: [{ value: 'true' }] } },
      arg_4: { arg_4: { value: fields.tags ?? '["a"]' } },
    };
    if (drop) delete values[drop];
    await handler({
      ack,
      body: { user: { id: 'U_CLICKER' } },
      view: {
        private_metadata: JSON.stringify({
          task_id: TASK_ID,
          digest: 'digest-1',
          requested_at: requestedAt,
          channel: 'C_THREAD',
          ts: '1722250000.000100',
          thread_ts: THREAD_TS,
        }),
        state: { values },
      },
    });
    expect(ack).toHaveBeenCalledTimes(1);
    return ack;
  }

  function expectToldSubmitter(text: string): void {
    expect(postEphemeral).toHaveBeenCalledExactlyOnceWith(
      'C_THREAD',
      'U_CLICKER',
      expect.stringContaining(text),
      THREAD_TS,
    );
  }

  it('opens the window on Approve, from disk alone, and approves nothing', async () => {
    await clickApprove();

    expect(loadMetadata).toHaveBeenCalledWith(TASK_ID);
    expect(Task.get).not.toHaveBeenCalled();
    const { trigger_id, view } = expectDefined(openView.mock.calls[0])[0];
    expect(trigger_id).toBe('trigger-1');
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
    expect(view.blocks.slice(2)).toMatchObject([
      {
        block_id: 'arg_0',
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
        element: { type: 'plain_text_input', initial_value: '[\n  "a"\n]' },
      },
      { type: 'section', block_id: 'arg_5', text: { text: 'note (not editable): null' } },
    ]);
    expect(view.blocks[4]).not.toHaveProperty('element.initial_options');
    expect(JSON.parse(expectDefined(view.private_metadata))).toEqual({
      task_id: TASK_ID,
      digest: 'digest-1',
      requested_at: REQUESTED_AT,
      channel: 'C_THREAD',
      ts: '1722250000.000100',
      thread_ts: THREAD_TS,
    });
    expect(task.updateSlackMessageSafely).not.toHaveBeenCalled();
  });

  it.each([
    ['has nothing to edit', metadataWithSlot({ input: undefined })],
    ['is no longer the pending one', metadataWithSlot({ digest: 'digest-2' })],
    ['has expired', metadataWithSlot({ requested_at: '2020-01-01T00:00:00.000Z' })],
    ['has no metadata on disk', null],
  ])('resolves on the click, without a window, when the call %s', async (_case, metadata) => {
    vi.mocked(loadMetadata).mockResolvedValue(metadata);

    await clickApprove();

    expect(openView).not.toHaveBeenCalled();
    expect(task.handleToolCallApproval).toHaveBeenCalledExactlyOnceWith(
      { id: 'U_CLICKER', name: 'Ada Lovelace' },
      'digest-1',
    );
    expect(task.updateSlackMessageSafely).toHaveBeenCalledTimes(1);
  });

  it('tells only the clicker when the window cannot open, and approves nothing', async () => {
    openView.mockRejectedValueOnce(new Error('expired_trigger_id'));

    await clickApprove();

    expect(Task.get).not.toHaveBeenCalled();
    expect(task.updateSlackMessageSafely).not.toHaveBeenCalled();
    expectToldSubmitter('could not open, so nothing was approved. Click Approve again');
  });

  it('approves the edited call on submission and says so on the card', async () => {
    await submit({ body: 'Ship it on Tuesday', count: '3', force: true });
    expect(Task.get).toHaveBeenCalledWith(TASK_ID);
    expect(task.handleToolCallEdit).toHaveBeenCalledExactlyOnceWith(
      { id: 'U_CLICKER', name: 'Ada Lovelace' },
      'digest-1',
      { body: 'Ship it on Tuesday', count: 3, force: true, pinned: true, tags: ['a'], note: null },
    );
    expect(task.handleToolCallApproval).not.toHaveBeenCalled();
    expect(cardText()).toBe('✅ *Tool call approved with edits* by <@U_CLICKER>');
  });

  it('answers field errors in the ack and grants nothing', async () => {
    const ack = await submit({ count: 'abc', tags: '{}' });
    expect(ack).toHaveBeenCalledWith({
      response_action: 'errors',
      errors: { arg_1: 'Enter a number.', arg_4: 'Must stay a JSON array.' },
    });
    expect(Task.get).not.toHaveBeenCalled();
  });

  it.each([
    ['a member', () => {}],
    [
      'a user not confirmed as a member',
      () => vi.mocked(isInternalMemoryUser).mockReturnValue(false),
    ],
  ])('approves the call as requested when %s changed nothing', async (_case, arrange) => {
    arrange();
    await submit({});
    expect(task.handleToolCallApproval).toHaveBeenCalledExactlyOnceWith(
      { id: 'U_CLICKER', name: 'Ada Lovelace' },
      'digest-1',
    );
    expect(task.handleToolCallEdit).not.toHaveBeenCalled();
    expect(cardText()).toBe('✅ *Tool call approved* by <@U_CLICKER>');
  });

  it.each([
    [
      'a changed submission',
      { body: 'Ship it on Tuesday' },
      () => task.handleToolCallEdit.mockResolvedValue('stale'),
    ],
    ['an unchanged submission', {}, () => task.handleToolCallApproval.mockResolvedValue('stale')],
  ])(
    'tells only the submitter when %s is stale, leaving the card alone',
    async (_case, fields, arrange) => {
      arrange();
      await submit(fields);
      expect(task.updateSlackMessageSafely).not.toHaveBeenCalled();
      expectToldSubmitter('Nothing was approved');
    },
  );

  it('acks and tells the submitter when the slot is already gone, without loading the task', async () => {
    vi.mocked(loadMetadata).mockResolvedValue(metadataWithSlot({ digest: 'digest-2' }));
    const ack = await submit({ body: 'Ship it on Tuesday' });
    expect(ack).toHaveBeenCalledWith();
    expect(Task.get).not.toHaveBeenCalled();
    expect(task.updateSlackMessageSafely).not.toHaveBeenCalled();
    expectToldSubmitter('Nothing was approved');
  });

  it.each([
    ['the window was opened for an earlier request', { requestedAt: '2020-01-01T00:00:00.000Z' }],
    ['an editable field is missing from the submission', { drop: 'arg_3' }],
  ])('treats a submission as stale when %s', async (_case, binding) => {
    const ack = await submit({ body: 'Ship it on Tuesday' }, binding);
    expect(ack).toHaveBeenCalledWith();
    expect(Task.get).not.toHaveBeenCalled();
    expectToldSubmitter('Nothing was approved');
  });

  it.each([
    [
      'a user not confirmed as a member',
      () => vi.mocked(isInternalMemoryUser).mockReturnValue(false),
    ],
    [
      'a user Slack cannot look up',
      () => vi.mocked(getUserInfo).mockRejectedValue(new Error('users.info failed')),
    ],
  ])('grants nothing to %s who changed a value', async (_case, arrange) => {
    arrange();
    await submit({ body: 'Ship it on Tuesday' });
    expect(Task.get).not.toHaveBeenCalled();
    expect(task.updateSlackMessageSafely).not.toHaveBeenCalled();
    expectToldSubmitter(
      'Only a member of this workspace can change the values, so nothing was approved. ' +
        'Click Approve again and leave them as they are.',
    );
  });
});

describe('mountSlackApp configuration', () => {
  it('refuses an app token that is not an app-level token', async () => {
    await expect(
      mountSlackApp({} as Application, { slackBotToken: 'xoxb-test', slackAppToken: 'xoxb-wrong' }),
    ).rejects.toThrow('SLACK_APP_TOKEN must start with "xapp-"');
  });

  it('requires a signing secret in HTTP mode', async () => {
    await expect(mountSlackApp({} as Application, { slackBotToken: 'xoxb-test' })).rejects.toThrow(
      'SLACK_SIGNING_SECRET is required',
    );
  });
});
