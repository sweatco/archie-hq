// SPDX-License-Identifier: AGPL-3.0-or-later
/** `show_triggers`: what it lists, against `list_triggers`, and what it answers when no panel can be posted. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MessageQueue } from '../message-queue.js';
import { expectDefined } from '../../test-support/assertions.js';
import { mcpToolHandler } from '../../test-support/mcp.js';
import type { Trigger, TriggerCondition } from '../../types/trigger.js';

vi.mock('../../connectors/github/client.js', () => ({
  getGitHubClient: vi.fn().mockReturnValue({}),
  fetchOrigin: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../connectors/github/repo-clone.js', () => ({
  gitExec: vi.fn().mockResolvedValue(''),
  setupSharedClone: vi.fn(),
  cloneExists: vi.fn().mockResolvedValue(false),
  isWorktree: vi.fn().mockResolvedValue(false),
  fetchOrigin: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../tasks/persistence.js', () => ({
  appendAgentFinding: vi.fn().mockResolvedValue(undefined),
  getReposPath: vi.fn().mockReturnValue('/sessions/task-1/repos'),
}));
vi.mock('../../system/logger.js', () => ({
  logger: {
    agentAction: vi.fn(),
    agentFinding: vi.fn(),
    agentToSlack: vi.fn(),
    system: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
  },
}));
vi.mock('../registry.js', () => ({
  getAgentIds: vi.fn().mockReturnValue([]),
  getVisiblePeerIdsForSender: vi.fn().mockReturnValue([]),
  getAgentDef: vi.fn().mockReturnValue(undefined),
}));

const { listTriggers } = vi.hoisted(() => ({ listTriggers: vi.fn() }));
vi.mock('../../system/trigger-store.js', async (importActual) => {
  const actual = await importActual<typeof import('../../system/trigger-store.js')>();
  return { ...actual, listTriggers };
});

vi.mock('../../connectors/slack/client.js', async (importActual) => {
  const actual = await importActual<typeof import('../../connectors/slack/client.js')>();
  return {
    ...actual,
    getChannelInfo: vi.fn().mockResolvedValue({ isIm: false, name: 'general' }),
    listWorkspaceChannels: vi.fn().mockResolvedValue([
      { id: 'C0GENERAL', isPrivate: false },
      { id: 'C0NOTES', isPrivate: false },
      { id: 'C0LEADS', isPrivate: true },
    ]),
    postSlackMessage: vi.fn(),
  };
});

vi.mock('../../connectors/slack/channel-canvas.js', () => ({
  ensureChannelCanvas: vi.fn(),
  buildOtherChannelContextSection: vi.fn().mockResolvedValue(''),
  collectCanvasFileAllowlist: vi.fn(),
}));
vi.mock('../../connectors/slack/channel-pins.js', () => ({ collectPinnedFileAllowlist: vi.fn() }));

import { setInputServices } from '../../incoming/access.js';
import { IncomingStore } from '../../incoming/store.js';
import { triggersPanelBlocks } from '../../system/trigger-panels.js';
import { createOrchestrationMcpServer } from '../tools.js';
import type { Agent } from '../agent.js';
import type { Task } from '../../tasks/task.js';

const INPUT_ID = 'inp-AAAAAAAAAAAAAAAAAAAAAA';
const NAMES = new Map([[INPUT_ID, 'Meeting recordings']]);

function trigger(name: string, condition: TriggerCondition, over: Partial<Trigger> = {}): Trigger {
  return {
    id: `trg-20261208-0900-${name}`,
    status: 'enabled',
    created_by: 'U0DANA',
    created_at: '2026-12-08T09:00:00.000Z',
    binding: { type: 'channel', channel_id: 'C0NOTES', channel_name: 'notes' },
    conditions: [condition],
    action: { prompt: 'Do the work.' },
    summary: name,
    ...over,
  };
}

const SCHEDULE: TriggerCondition = {
  type: 'schedule',
  tz: 'UTC',
  cron: '0 9 * * 1-5',
  next_run_at: '2026-12-09T09:00:00.000Z',
};
const RECURRING = trigger('recurring', SCHEDULE);
const ONE_OFF = trigger('oneoff', {
  type: 'schedule',
  tz: 'UTC',
  next_run_at: '2026-12-24T17:00:00.000Z',
});
const MESSAGE = trigger('message', {
  type: 'channel_message',
  channel_id: 'C0NOTES',
  match: { contains: 'outage' },
});
const EVENT = trigger('event', { type: 'incoming_event', input_id: INPUT_ID });
const PAUSED = trigger('paused', SCHEDULE, { status: 'paused' });
const PROPOSAL = trigger('proposal', SCHEDULE, { status: 'pending', proposed_in_task: 'task-1' });
const LISTED = [RECURRING, ONE_OFF, MESSAGE, EVENT, PAUSED, PROPOSAL];
const HIDDEN = [
  trigger('private', SCHEDULE, {
    binding: { type: 'channel', channel_id: 'C0LEADS', channel_name: 'leads' },
  }),
  trigger('elsewhere', SCHEDULE, { status: 'pending', proposed_in_task: 'task-2' }),
];

const postPanelToUser = vi.fn();

function task(): Task {
  const key = 'slack:C0GENERAL:1.0';
  return {
    taskId: 'task-1',
    isActive: true,
    metadata: {
      channels: { [key]: { type: 'slack', channel_id: 'C0GENERAL', thread_id: '1.0' } },
      default_channel: key,
    },
    touch: vi.fn(),
    debouncedSave: vi.fn(),
    postPanelToUser,
  } as unknown as Task;
}

async function call(name: string, args: Record<string, unknown> = {}): Promise<string> {
  const agent = {
    def: { id: 'pm-agent', key: 'pm', role: 'PM', expertise: '', pluginName: 'pm', isPm: true },
    queue: new MessageQueue(),
    session: { active: false },
  } as unknown as Agent;
  const handler = mcpToolHandler(createOrchestrationMcpServer(agent, task()), name);
  return expectDefined((await handler(args)).content[0]).text;
}

const posted = () => expectDefined(postPanelToUser.mock.calls[0]) as [string, unknown[]];

let root: string;
let store: IncomingStore;

beforeEach(() => {
  vi.clearAllMocks();
  root = mkdtempSync(join(tmpdir(), 'archie-show-triggers-'));
  store = new IncomingStore(join(root, 'state.sqlite'));
  store.insertInput(
    {
      id: INPUT_ID,
      state: 'enabled',
      auth: 'standard_webhooks',
      secretRefs: ['sec-1'],
      filter: [],
      routines: [EVENT.id],
      revision: 1,
      owner: 'U0DANA',
      purpose: 'Meeting recordings',
    },
    1000,
  );
  setInputServices({
    store,
    secrets: {
      create: () => Promise.reject(new Error('unused')),
      read: () => Promise.reject(new Error('unused')),
      remove: () => Promise.reject(new Error('unused')),
    },
  });
  listTriggers.mockResolvedValue([...LISTED, ...HIDDEN]);
  postPanelToUser.mockResolvedValue(true);
});

afterEach(() => {
  setInputServices(null);
  store.close();
  rmSync(root, { recursive: true, force: true });
});

it('posts a panel of exactly the triggers list_triggers lists, of every kind', async () => {
  const listed = await call('list_triggers');
  const answer = await call('show_triggers');

  expect([...listed.matchAll(/\[(trg-[^\]]+)\]/g)].map((match) => match[1])).toEqual(
    LISTED.map((shown) => shown.id),
  );
  expect(answer).toBe("Posted the panel with 6 triggers. Don't repeat its content.");
  const [text, blocks] = posted();
  expect(text).toBe('Automations visible here (6)');
  expect(blocks).toEqual(triggersPanelBlocks(LISTED, NAMES));
});

it('names the input of an event trigger by its id while incoming events are off', async () => {
  setInputServices(null);

  await call('show_triggers', { ids: [EVENT.id] });

  expect(posted()[1]).toEqual(triggersPanelBlocks([EVENT]));
});

it('names by its id an input that is not linked to the trigger', async () => {
  store.unlinkRoutine(INPUT_ID, EVENT.id);

  await call('show_triggers', { ids: [EVENT.id] });

  expect(posted()[1]).toEqual(triggersPanelBlocks([EVENT]));
});

it('shows only the triggers asked for, and none that the conversation may not see', async () => {
  const answer = await call('show_triggers', { ids: [PAUSED.id, RECURRING.id, HIDDEN[0]?.id] });

  expect(answer).toBe("Posted the panel with 2 triggers. Don't repeat its content.");
  const [text, blocks] = posted();
  expect(text).toBe('Automations visible here (2)');
  expect(blocks).toEqual(triggersPanelBlocks([RECURRING, PAUSED]));
});

it('shows every trigger when the list of ids is empty', async () => {
  await call('show_triggers', { ids: [] });

  expect(posted()[0]).toBe('Automations visible here (6)');
});

it('posts no panel when none of the triggers asked for is visible', async () => {
  const answer = await call('show_triggers', { ids: HIDDEN.map((hidden) => hidden.id) });

  expect(answer).toBe('None of those triggers is visible from here.');
  expect(postPanelToUser).not.toHaveBeenCalled();
});

it('answers as list_triggers does where nothing is visible', async () => {
  listTriggers.mockResolvedValue(HIDDEN);

  const answer = await call('show_triggers');

  expect(answer).toBe(await call('list_triggers'));
  expect(answer).toBe('There are no triggers set up that are visible from here.');
  expect(postPanelToUser).not.toHaveBeenCalled();
});

it('answers with the list of list_triggers where no panel can be posted', async () => {
  postPanelToUser.mockResolvedValue(false);

  const answer = await call('show_triggers');

  expect(answer).toBe(
    `No panel can be posted in this conversation, so here is the list.\n${await call('list_triggers')}`,
  );
});
