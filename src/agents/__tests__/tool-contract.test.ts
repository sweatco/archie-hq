import { MessageQueue } from '../message-queue.js';
import { registeredMcpTools } from '../../test-support/mcp.js';
/**
 * MCP server contract tests.
 *
 * Verifies that every tool registered in an MCP server has a matching entry
 * in spawn.ts's allowedTools list (with the correct mcp__<server>__ prefix),
 * and vice versa. Catches mismatches between tool definitions and permissions.
 */

import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import {
  createRepoToolsMcpServer,
  createCommsMcpServer,
  createOrchestrationMcpServer,
  createSchedulingMcpServer,
} from '../tools.js';
import type { Agent } from '../agent.js';
import type { Task } from '../../tasks/task.js';
import type { AgentDef } from '../../types/agent.js';

// ---- Mocks (same as pr-tools.test.ts) ----

vi.mock('../../connectors/github/client.js', () => ({
  getGitHubClient: vi.fn().mockReturnValue({}),
  fetchOrigin: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../connectors/github/repo-clone.js', () => ({
  gitExec: vi.fn().mockResolvedValue(''),
  setupSharedClone: vi
    .fn()
    .mockResolvedValue({ clone_path: '/wt', branch: 'feat/x', base_branch: 'main' }),
  cloneExists: vi.fn().mockResolvedValue(false),
  isWorktree: vi.fn().mockResolvedValue(false),
  fetchOrigin: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../tasks/persistence.js', () => ({
  appendAgentFinding: vi.fn().mockResolvedValue(undefined),
  getReposPath: vi.fn().mockReturnValue('/sessions/task-123/repos'),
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
  isAutoMergeRepo: vi.fn().mockReturnValue(false),
}));

vi.mock('../../connectors/slack/client.js', () => ({
  findSlackUsers: vi.fn().mockResolvedValue([]),
  findSlackChannels: vi.fn().mockResolvedValue([]),
}));

// ---- Helpers ----

function makeAgent(overrides: Partial<AgentDef> = {}): Agent {
  return {
    def: {
      id: 'backend-agent',
      key: 'backend',
      role: 'Backend',
      expertise: 'Node',
      pluginName: 'engineering',
      visibility: 'global',
      ...overrides,
    },
    queue: new MessageQueue(),
    session: { active: false },
  } as Agent;
}

function makeTask(): Task {
  return {
    taskId: 'task-123',
    pmDef: { id: 'pm-agent', key: 'pm', role: 'PM', expertise: '', isPm: true, pluginName: 'pm' },
    metadata: {
      repositories: [
        {
          github: 'org/backend',
          clone_path: '/wt/backend',
          current_branch: 'feat/x',
          branch_states: {
            'feat/x': { base_branch: 'main' },
          },
        },
      ],
      edit_allowed: true,
      status: 'active',
      channels: {},
      agent_sessions: {},
    },
    touch: vi.fn(),
    debouncedSave: vi.fn(),
    suspendStatus: vi.fn(),
    postToUser: vi.fn(),
    postInteractiveToUser: vi.fn(),
    stop: vi.fn(),
    complete: vi.fn(),
    updateAgentState: vi.fn(),
    checkResearchBudget: vi.fn(),
    incrementResearchCount: vi.fn(),
    onResearchBudgetExceeded: vi.fn(),
  } as unknown as Task;
}

function getRegisteredTools(
  server: ReturnType<typeof createRepoToolsMcpServer>,
): Record<string, { description?: string }> {
  return registeredMcpTools(server);
}

function getRegisteredToolNames(server: ReturnType<typeof createRepoToolsMcpServer>): string[] {
  return Object.keys(getRegisteredTools(server));
}

// ---- Expected tool lists (must stay in sync with spawn.ts) ----

const PM_COMMS_TOOLS = [
  'mcp__comms-tools__post_to_user',
  'mcp__comms-tools__post_files_to_user',
  'mcp__comms-tools__find_slack_user',
  'mcp__comms-tools__find_slack_channel',
  'mcp__comms-tools__list_channels',
  'mcp__comms-tools__read_channel_history',
  'mcp__comms-tools__read_thread',
  'mcp__comms-tools__post_to_channel',
  'mcp__comms-tools__mute_channel',
  'mcp__comms-tools__react_to_message',
  'mcp__comms-tools__unreact_from_message',
  'mcp__comms-tools__get_message_reactions',
  'mcp__comms-tools__fetch_slack_reference',
];

const PM_ORCHESTRATION_TOOLS = [
  'mcp__orchestration-tools__report_completion',
  'mcp__orchestration-tools__request_edit_mode',
  'mcp__orchestration-tools__request_max_mode',
  'mcp__orchestration-tools__get_task_usage',
  'mcp__orchestration-tools__list_available_repos',
  'mcp__orchestration-tools__mount_repo',
  'mcp__orchestration-tools__propose_trigger',
  'mcp__orchestration-tools__list_triggers',
  'mcp__orchestration-tools__get_trigger',
  'mcp__orchestration-tools__list_inputs',
  'mcp__orchestration-tools__show_inputs',
  'mcp__orchestration-tools__get_input_history',
  'mcp__orchestration-tools__update_trigger',
  'mcp__orchestration-tools__delete_trigger',
];

const PM_SCHEDULING_TOOLS = [
  'mcp__scheduling-tools__parse_datetime',
  'mcp__scheduling-tools__set_reminder',
  'mcp__scheduling-tools__cancel_reminder',
];

const SPAWN_REPO_TOOLS = [
  // Git workflow
  'mcp__repo-tools__fetch',
  'mcp__repo-tools__switch_branch',
  'mcp__repo-tools__create_branch',
  'mcp__repo-tools__list_branches',
  // PR read
  'mcp__repo-tools__list_prs',
  'mcp__repo-tools__get_pr',
  'mcp__repo-tools__get_pr_status',
  'mcp__repo-tools__get_pr_checks',
  'mcp__repo-tools__get_check_run',
  'mcp__repo-tools__get_pr_reviews',
  'mcp__repo-tools__get_pr_comments',
  'mcp__repo-tools__get_review_threads',
  // Security / code scanning
  'mcp__repo-tools__list_code_scanning_alerts',
  'mcp__repo-tools__get_code_scanning_alert',
  // PR write
  'mcp__repo-tools__push_branch',
  'mcp__repo-tools__create_pull_request',
  'mcp__repo-tools__update_pr',
  'mcp__repo-tools__add_pr_comment',
  'mcp__repo-tools__add_review_comment',
  'mcp__repo-tools__reply_to_review_comment',
  'mcp__repo-tools__resolve_review_thread',
  'mcp__repo-tools__request_re_review',
  'mcp__repo-tools__merge_pull_request',
  'mcp__repo-tools__close_pull_request',
];

// ---- Tests ----

describe('repo-tools MCP server contract', () => {
  it('registers exactly the tools referenced in spawn.ts', () => {
    const server = createRepoToolsMcpServer(makeAgent(), makeTask());
    const registered = getRegisteredToolNames(server).map((n) => `mcp__repo-tools__${n}`);

    expect(registered.sort()).toEqual(SPAWN_REPO_TOOLS.sort());
  });
});

describe('PM MCP server contracts', () => {
  const pmAgent = () => makeAgent({ isPm: true, id: 'pm-agent' });

  it('comms-tools registers exactly its tools', () => {
    const server = createCommsMcpServer(pmAgent(), makeTask());
    const registered = getRegisteredToolNames(server).map((n) => `mcp__comms-tools__${n}`);
    expect(registered.sort()).toEqual(PM_COMMS_TOOLS.sort());
  });

  it('orchestration-tools registers exactly its tools', () => {
    const server = createOrchestrationMcpServer(pmAgent(), makeTask());
    const registered = getRegisteredToolNames(server).map((n) => `mcp__orchestration-tools__${n}`);
    expect(registered.sort()).toEqual(PM_ORCHESTRATION_TOOLS.sort());
  });

  // Max mode upgrades the agent that holds the problem, not the hands it delegates
  // to. The description used to promise "a premium model such as Fable" for coding
  // agents, which is the one model a worker must never be spawned on.
  it("request_max_mode describes the upgrade as the PM's own, never a worker model", () => {
    const server = createOrchestrationMcpServer(pmAgent(), makeTask());
    const description = getRegisteredTools(server)['request_max_mode']?.description ?? '';
    expect(description).toContain('YOUR OWN model');
    expect(description).not.toMatch(/fable/i);
  });

  it('scheduling-tools registers exactly its tools', () => {
    const server = createSchedulingMcpServer(pmAgent(), makeTask());
    const registered = getRegisteredToolNames(server).map((n) => `mcp__scheduling-tools__${n}`);
    expect(registered.sort()).toEqual(PM_SCHEDULING_TOOLS.sort());
  });
});

// A home answers its conversation and coordinates; it does not work. Its tool set is the contract for that: a tool listed here is one a home can call with no thread to post a card into, no repository and no approval. Adding one means checking it needs none of the three.
describe('home MCP server contracts', () => {
  const pmAgent = () => makeAgent({ isPm: true, id: 'pm-agent' });
  const makeHome = (): Task => {
    const task = makeTask();
    return {
      ...task,
      metadata: {
        ...task.metadata,
        repositories: [],
        edit_allowed: false,
        default_channel: null,
        home_channel: { channel_id: 'D0HOME001', channel_name: 'igor' },
        home: { seen_ts: [] },
      },
    } as unknown as Task;
  };

  it('comms-tools keeps the reply, the read side and reactions', () => {
    const registered = getRegisteredToolNames(createCommsMcpServer(pmAgent(), makeHome()));
    expect(registered.sort()).toEqual(
      [
        'post_to_user',
        'find_slack_user',
        'find_slack_channel',
        'list_channels',
        'read_channel_history',
        'read_thread',
        'react_to_message',
        'unreact_from_message',
        'get_message_reactions',
        'fetch_slack_reference',
      ].sort(),
    );
  });

  it('orchestration-tools keeps completion, the two handoffs, the notes, usage and the read side of triggers', () => {
    const registered = getRegisteredToolNames(createOrchestrationMcpServer(pmAgent(), makeHome()));
    expect(registered.sort()).toEqual(
      [
        'report_completion',
        'start_work',
        'forward_to_work',
        'save_notes',
        'get_task_usage',
        'list_triggers',
        'get_trigger',
      ].sort(),
    );
  });

  // The home is the only task that can start another or pass a message to one. A work task that could would be a chain nobody asked for.
  it('start_work and forward_to_work are not given to a work task', () => {
    const registered = getRegisteredToolNames(createOrchestrationMcpServer(pmAgent(), makeTask()));
    expect(registered).not.toContain('start_work');
    expect(registered).not.toContain('forward_to_work');
  });

  describe('start_work', () => {
    const REQUEST = '1764763200.000100';
    const ARGS = {
      request: `msg:${REQUEST}`,
      title: 'Compare vendors',
      brief: 'Compare them.',
      reply: 'On it.',
    };
    const homeThatAnswers = (startWork: Task['startWork'], open: string[] = [REQUEST]): Task => {
      const home = makeHome();
      return {
        ...home,
        metadata: { ...home.metadata, home: { seen_ts: open, open_ts: open } },
        startWork,
      } as unknown as Task;
    };
    const call = async (home: Task, args: unknown = ARGS) => {
      const tools = registeredMcpTools(createOrchestrationMcpServer(pmAgent(), home));
      const result = await tools['start_work']?.callback(args);
      return { text: result?.content[0]?.text ?? '', isError: result?.isError === true };
    };

    it('takes the request, a title, a brief and a reply, and passes them to the task', async () => {
      const startWork = vi.fn<Task['startWork']>().mockResolvedValue({
        outcome: 'started',
        taskId: 'task-20261203-1200-work',
      });
      const home = homeThatAnswers(startWork);
      const tools = registeredMcpTools(createOrchestrationMcpServer(pmAgent(), home));

      expect(tools['start_work']?.inputKeys).toEqual(['request', 'title', 'brief', 'reply']);
      await tools['start_work']?.callback(ARGS);
      expect(startWork).toHaveBeenCalledExactlyOnceWith(ARGS);
    });

    it('takes no reply that is only whitespace', () => {
      const tools = registeredMcpTools(createOrchestrationMcpServer(pmAgent(), makeHome()));

      expect(tools['start_work']?.accepts({ ...ARGS, reply: '   ' })).toBe(false);
      expect(tools['start_work']?.accepts(ARGS)).toBe(true);
    });

    // Placement: a request is answered in the stream or handed over, never both. The result is where the home is told so at the moment it matters.
    it.each(['started', 'already_started'] as const)(
      'tells the home not to answer in the stream once work is %s',
      async (outcome) => {
        const startWork = vi
          .fn<Task['startWork']>()
          .mockResolvedValue({ outcome, taskId: 'task-20261203-1200-work' });

        const result = await call(homeThatAnswers(startWork));

        expect(result.isError).toBe(false);
        expect(result.text).toContain('task-20261203-1200-work');
        expect(result.text).toContain('do not answer this request in the stream');
        expect(result.text).toContain('report_completion()');
      },
    );

    it('says so when another task already owns the thread', async () => {
      const startWork = vi
        .fn<Task['startWork']>()
        .mockResolvedValue({ outcome: 'thread_taken', taskId: 'task-20261203-1100-other' });

      const result = await call(homeThatAnswers(startWork));

      expect(result.isError).toBe(false);
      expect(result.text).toContain('task-20261203-1100-other');
      expect(result.text).toContain('nothing new was started');
    });

    it.each([
      ['unknown_request', 'not a message you were woken with'],
      ['request_closed', 'reached you in an earlier turn'],
    ] as const)(
      'explains a refusal for %s and lists what can be started',
      async (reason, wording) => {
        const startWork = vi
          .fn<Task['startWork']>()
          .mockResolvedValue({ outcome: 'refused', reason });

        const result = await call(homeThatAnswers(startWork));

        expect(result.isError).toBe(true);
        expect(result.text).toContain(wording);
        expect(result.text).toContain(`Messages you can start work for now: msg:${REQUEST}.`);
      },
    );

    it('says there is nothing to start work for when no request is open', async () => {
      const startWork = vi
        .fn<Task['startWork']>()
        .mockResolvedValue({ outcome: 'refused', reason: 'request_closed' });

      const result = await call(homeThatAnswers(startWork, []));

      expect(result.text).toContain('Messages you can start work for now: none.');
    });

    it.each([
      ['not_a_person', 'written by a person from this workspace'],
      ['request_unreadable', 'Slack did not return that message'],
      ['not_a_home', "Only a conversation's home can start work"],
    ] as const)('explains a refusal for %s', async (reason, wording) => {
      const startWork = vi
        .fn<Task['startWork']>()
        .mockResolvedValue({ outcome: 'refused', reason });

      const result = await call(homeThatAnswers(startWork));

      expect(result.isError).toBe(true);
      expect(result.text).toContain(wording);
      expect(result.text).not.toContain('Messages you can start work for now');
    });

    // The failure may have come after the task was written, so the home is not told to try again: a second call would find that task and report work as started while nothing runs.
    it('reports a failure as work that did not start', async () => {
      const startWork = vi.fn<Task['startWork']>().mockRejectedValue(new Error('slack is down'));

      const result = await call(homeThatAnswers(startWork));

      expect(result.isError).toBe(true);
      expect(result.text).toContain('slack is down');
      expect(result.text).toContain('Assume nothing is running for this request');
    });
  });

  describe('forward_to_work', () => {
    const FOLLOW_UP = '1764763260.000200';
    const WORK = '1764763200.000100';
    const URL = 'https://example.slack.com/archives/D0HOME001/p1764763200000100';
    const ARGS = { request: `msg:${FOLLOW_UP}`, work: WORK, note: 'He means the phone build.' };
    const homeThatForwards = (
      forwardToWork: Task['forwardToWork'],
      open: string[] = [FOLLOW_UP],
    ): Task => {
      const home = makeHome();
      return {
        ...home,
        metadata: { ...home.metadata, home: { seen_ts: open, open_ts: open } },
        forwardToWork,
      } as unknown as Task;
    };
    const call = async (home: Task, args: unknown = ARGS) => {
      const tools = registeredMcpTools(createOrchestrationMcpServer(pmAgent(), home));
      const result = await tools['forward_to_work']?.callback(args);
      return { text: result?.content[0]?.text ?? '', isError: result?.isError === true };
    };

    it('takes the request, the work and a note, and passes them to the task', async () => {
      const forwardToWork = vi.fn<Task['forwardToWork']>().mockResolvedValue({
        outcome: 'forwarded',
        taskId: 'task-20261203-1200-work',
      });
      const home = homeThatForwards(forwardToWork);
      const tools = registeredMcpTools(createOrchestrationMcpServer(pmAgent(), home));

      expect(tools['forward_to_work']?.inputKeys).toEqual(['request', 'work', 'note']);
      await tools['forward_to_work']?.callback(ARGS);
      expect(forwardToWork).toHaveBeenCalledExactlyOnceWith(ARGS);
    });

    // The person wrote in the stream and the answer will come in a thread. The result is where the home is told to say which one, and not to answer in the work's place.
    it.each([
      ['forwarded', 'It has the message as the person wrote it'],
      ['already_forwarded', 'nothing was sent again'],
    ] as const)(
      'tells the home to say where the message went once it is %s',
      async (outcome, wording) => {
        const forwardToWork = vi
          .fn<Task['forwardToWork']>()
          .mockResolvedValue({ outcome, taskId: 'task-20261203-1200-work', url: URL });

        const result = await call(homeThatForwards(forwardToWork));

        expect(result.isError).toBe(false);
        expect(result.text).toContain(wording);
        expect(result.text).toContain(URL);
        expect(result.text).toContain(
          'Tell the person in one line that their message went to that thread',
        );
        expect(result.text).toContain('do not answer the message yourself');
      },
    );

    it.each([
      ['unknown_request', 'not a message you were woken with'],
      ['request_closed', 'reached you in an earlier turn'],
    ] as const)(
      'explains a refusal for %s and lists what can be passed on',
      async (reason, wording) => {
        const forwardToWork = vi
          .fn<Task['forwardToWork']>()
          .mockResolvedValue({ outcome: 'refused', reason });

        const result = await call(homeThatForwards(forwardToWork));

        expect(result.isError).toBe(true);
        expect(result.text).toContain(wording);
        expect(result.text).toContain(`Messages you can pass on now: msg:${FOLLOW_UP}.`);
      },
    );

    it('says there is nothing to pass on when no request is open', async () => {
      const forwardToWork = vi
        .fn<Task['forwardToWork']>()
        .mockResolvedValue({ outcome: 'refused', reason: 'request_closed' });

      const result = await call(homeThatForwards(forwardToWork, []));

      expect(result.text).toContain('Messages you can pass on now: none.');
    });

    it.each([
      ['not_a_person', 'written by a person from this workspace'],
      ['request_unreadable', 'Slack did not return that message'],
      ['not_a_home', "Only a conversation's home can pass a message on"],
      ['unknown_work', 'No work answers to that'],
      ['not_here', 'not in this conversation'],
      ['muted', 'asked to step out of its thread'],
      ['not_ready', 'has not started yet'],
    ] as const)('explains a refusal for %s', async (reason, wording) => {
      const forwardToWork = vi
        .fn<Task['forwardToWork']>()
        .mockResolvedValue({ outcome: 'refused', reason });

      const result = await call(homeThatForwards(forwardToWork));

      expect(result.isError).toBe(true);
      expect(result.text).toContain(wording);
      expect(result.text).toContain('Nothing was passed on');
      expect(result.text).not.toContain('Messages you can pass on now');
    });

    // The failure may have come before or after the work task had the message. The person is the one who can make sure: a reply in the thread reaches the task either way.
    it('reports a failure as a message that did not arrive', async () => {
      const forwardToWork = vi
        .fn<Task['forwardToWork']>()
        .mockRejectedValue(new Error('slack is down'));

      const result = await call(homeThatForwards(forwardToWork));

      expect(result.isError).toBe(true);
      expect(result.text).toContain('slack is down');
      expect(result.text).toContain('Assume the work does not have it');
    });
  });

  // The notes are the home's own account of its conversation, shown to every task in it. A work task that could write them would be writing what its siblings are told.
  describe('save_notes', () => {
    const homeThatSaves = (saveNotes: Task['saveNotes']): Task =>
      ({ ...makeHome(), saveNotes }) as unknown as Task;
    const toolOf = (task: Task) =>
      registeredMcpTools(createOrchestrationMcpServer(pmAgent(), task))['save_notes'];
    const call = async (saveNotes: Task['saveNotes'], notes: string) => {
      const result = await toolOf(homeThatSaves(saveNotes))?.callback({ notes });
      return { text: result?.content[0]?.text ?? '', isError: result?.isError === true };
    };

    it('is given to a home, and to no other task', () => {
      expect(toolOf(makeHome())?.inputKeys).toEqual(['notes']);
      expect(toolOf(makeTask())).toBeUndefined();
    });

    it('passes the whole text to the task and says how much room is used', async () => {
      const saveNotes = vi
        .fn<Task['saveNotes']>()
        .mockResolvedValue({ outcome: 'saved', chars: 41 });

      const result = await call(saveNotes, 'Igor wants release notes in British English.');

      expect(saveNotes).toHaveBeenCalledExactlyOnceWith(
        'Igor wants release notes in British English.',
      );
      expect(result.isError).toBe(false);
      expect(result.text).toContain('Saved: 41 of 8000 characters');
    });

    it('says so when the notes were cleared', async () => {
      const saveNotes = vi
        .fn<Task['saveNotes']>()
        .mockResolvedValue({ outcome: 'cleared', chars: 0 });

      const result = await call(saveNotes, '');

      expect(saveNotes).toHaveBeenCalledExactlyOnceWith('');
      expect(result.isError).toBe(false);
      expect(result.text).toBe('The notes are cleared.');
    });

    // The schema does not bound the text, so that a text over the limit reaches the task and gets an answer the home can act on: how long it is, and that the old notes stand.
    it('takes a text over the limit and answers with how far over it is', async () => {
      const saveNotes = vi
        .fn<Task['saveNotes']>()
        .mockResolvedValue({ outcome: 'too_long', chars: 9120 });

      expect(toolOf(makeHome())?.accepts({ notes: 'x'.repeat(9120) })).toBe(true);
      const result = await call(saveNotes, 'x'.repeat(9120));

      expect(saveNotes).toHaveBeenCalledOnce();
      expect(result.isError).toBe(true);
      expect(result.text).toContain('The notes are 9120 characters and the limit is 8000');
      expect(result.text).toContain('the notes stand as they were');
    });

    it('says nothing was saved when the task turns out not to be a home', async () => {
      const result = await call(vi.fn<Task['saveNotes']>().mockResolvedValue(null), 'A note.');

      expect(result.isError).toBe(true);
      expect(result.text).toContain('Nothing was saved');
    });
  });

  // A work task cannot post in the main conversation or start separate work. The home can, so work that a home started may ask it. No other task has a home to ask.
  describe('ask_home', () => {
    const workThatAsks = (askHome: Task['askHome']): Task => {
      const task = makeTask();
      return {
        ...task,
        metadata: {
          ...task.metadata,
          started_by: {
            home: 'task-20261203-0900-home',
            request_ts: '1764763200.000100',
            requester: 'U07IGOR001',
            brief: 'Find out why CI is red.',
          },
        },
        askHome,
      } as unknown as Task;
    };
    const toolOf = (task: Task) =>
      registeredMcpTools(createOrchestrationMcpServer(pmAgent(), task))['ask_home'];

    it('is given to work a home started, and to no other task', () => {
      expect(toolOf(workThatAsks(vi.fn<Task['askHome']>()))?.inputKeys).toEqual(['note']);
      expect(toolOf(makeTask())).toBeUndefined();
      expect(toolOf(makeHome())).toBeUndefined();
    });

    it('passes the note to the task and says the home decides', async () => {
      const askHome = vi.fn<Task['askHome']>().mockResolvedValue(true);

      const result = await toolOf(workThatAsks(askHome))?.callback({
        note: 'Ask whether Android needs a task of its own.',
      });

      expect(askHome).toHaveBeenCalledExactlyOnceWith(
        'Ask whether Android needs a task of its own.',
      );
      expect(result?.content[0]?.text).toContain('The home has been asked');
      expect(result?.content[0]?.text).toContain('you will not hear back');
    });

    it('says so when there was no home to ask', async () => {
      const askHome = vi.fn<Task['askHome']>().mockResolvedValue(false);

      const result = await toolOf(workThatAsks(askHome))?.callback({ note: 'Say hello.' });

      expect(result?.content[0]?.text).toContain('Nothing was sent');
    });
  });

  // The home does not see a work thread, so the task in it says how its work stands when it parks. Only work a home started has a home to tell: every other task keeps the tool it had.
  describe('report_completion on work a home started', () => {
    const KEY = 'slack:D0HOME001:1764763200.000100';
    const makeWork = (startedByHome: boolean): Task => {
      const task = makeTask();
      return {
        ...task,
        isActive: true,
        completionIntent: false,
        metadata: {
          ...task.metadata,
          default_channel: KEY,
          channels: {
            [KEY]: {
              type: 'slack',
              channel_id: 'D0HOME001',
              thread_id: '1764763200.000100',
              channel_name: 'igor',
            },
          },
          ...(startedByHome
            ? {
                started_by: {
                  home: 'task-20261203-0900-home',
                  request_ts: '1764763200.000100',
                  requester: 'U07IGOR001',
                  brief: 'Find out why CI is red.',
                },
              }
            : {}),
        },
        resurfacePrCards: vi.fn().mockResolvedValue(undefined),
        setCompletionIntent: vi.fn(),
        reportOutcome: vi.fn().mockResolvedValue(undefined),
        postWorkResult: vi.fn().mockResolvedValue(undefined),
        recordResultInStream: vi.fn().mockResolvedValue(undefined),
      } as unknown as Task;
    };
    const toolOf = (task: Task) =>
      registeredMcpTools(createOrchestrationMcpServer(pmAgent(), task))['report_completion'];

    it('takes an outcome and a one-line summary', () => {
      const tool = toolOf(makeWork(true));

      expect(tool?.inputKeys).toEqual(['message', 'outcome', 'summary']);
      expect(tool?.description).toContain('`outcome`');
    });

    it('is unchanged on a task that no home started', () => {
      const tool = toolOf(makeWork(false));

      expect(tool?.inputKeys).toEqual(['message']);
      expect(tool?.description).not.toContain('outcome');
    });

    it('reports the outcome after the message is in the thread', async () => {
      const work = makeWork(true);
      const order: string[] = [];
      vi.mocked(work.postToUser).mockImplementation(async () => {
        order.push('posted');
        return null;
      });
      vi.mocked(work.reportOutcome).mockImplementation(async () => {
        order.push('reported');
      });

      await toolOf(work)?.callback({
        message: 'I cannot reach the CI logs from here.',
        outcome: 'failed',
        summary: 'No access to the CI logs.',
      });

      expect(order).toEqual(['posted', 'reported']);
      expect(work.reportOutcome).toHaveBeenCalledExactlyOnceWith(
        'failed',
        'No access to the CI logs.',
      );
      expect(work.setCompletionIntent).toHaveBeenCalledOnce();
    });

    describe('with homes disabled', () => {
      beforeEach(() => {
        vi.stubEnv('ARCHIE_HOME', 'false');
      });
      afterEach(() => {
        vi.unstubAllEnvs();
      });

      it('accepts `done` without a message, and posts one with a message in the thread only', async () => {
        const silent = makeWork(true);
        const result = await toolOf(silent)?.callback({ outcome: 'done', summary: 'Fixed.' });

        expect(result?.content[0]?.text).toContain('Completion recorded');
        expect(silent.reportOutcome).toHaveBeenCalledExactlyOnceWith('done', 'Fixed.');

        const work = makeWork(true);
        const order: string[] = [];
        vi.mocked(work.postToUser).mockImplementation(async () => {
          order.push('posted');
          return null;
        });
        vi.mocked(work.reportOutcome).mockImplementation(async () => {
          order.push('reported');
        });

        await toolOf(work)?.callback({ message: 'Fixed in PR 12.', outcome: 'done' });

        expect(order).toEqual(['posted', 'reported']);
        expect(work.postToUser).toHaveBeenCalledExactlyOnceWith('Fixed in PR 12.', 'pm-agent');
        expect(work.reportOutcome).toHaveBeenCalledExactlyOnceWith('done', 'Fixed in PR 12.');
        expect(work.postWorkResult).not.toHaveBeenCalled();
        expect(work.recordResultInStream).not.toHaveBeenCalled();
      });
    });

    describe('with homes enabled', () => {
      beforeEach(() => {
        vi.stubEnv('ARCHIE_HOME', 'true');
      });
      afterEach(() => {
        vi.unstubAllEnvs();
      });

      it('posts a finished result in the thread and the stream, and does not report it to the home', async () => {
        const work = makeWork(true);
        const order: string[] = [];
        vi.mocked(work.postWorkResult).mockImplementation(async () => {
          order.push('posted');
        });
        vi.mocked(work.recordResultInStream).mockImplementation(async () => {
          order.push('recorded');
        });

        await toolOf(work)?.callback({
          message: 'The flaky test is fixed in PR 12.',
          outcome: 'done',
          summary: 'Fixed in PR 12.',
        });

        expect(order).toEqual(['posted', 'recorded']);
        expect(work.postWorkResult).toHaveBeenCalledExactlyOnceWith(
          'The flaky test is fixed in PR 12.',
          'pm-agent',
        );
        expect(work.recordResultInStream).toHaveBeenCalledExactlyOnceWith('Fixed in PR 12.');
        expect(work.postToUser).not.toHaveBeenCalled();
        expect(work.reportOutcome).not.toHaveBeenCalled();
        expect(work.setCompletionIntent).toHaveBeenCalledOnce();
      });

      it.each(['needs_input', 'failed'] as const)(
        'posts %s in the thread only and reports it to the home',
        async (outcome) => {
          const work = makeWork(true);

          await toolOf(work)?.callback({ message: 'Which branch?', outcome });

          expect(work.postToUser).toHaveBeenCalledExactlyOnceWith('Which branch?', 'pm-agent');
          expect(work.postWorkResult).not.toHaveBeenCalled();
          expect(work.reportOutcome).toHaveBeenCalledExactlyOnceWith(outcome, 'Which branch?');
          expect(work.recordResultInStream).not.toHaveBeenCalled();
        },
      );

      it('refuses `done` without a message and records nothing', async () => {
        const work = makeWork(true);

        const result = await toolOf(work)?.callback({ outcome: 'done', summary: 'Fixed.' });

        expect(result?.content[0]?.text).toContain('Put the final answer in `message`');
        expect(work.postWorkResult).not.toHaveBeenCalled();
        expect(work.postToUser).not.toHaveBeenCalled();
        expect(work.recordResultInStream).not.toHaveBeenCalled();
        expect(work.reportOutcome).not.toHaveBeenCalled();
        expect(work.setCompletionIntent).not.toHaveBeenCalled();
      });
    });

    it('falls back to the message when no summary is given', async () => {
      const work = makeWork(true);

      await toolOf(work)?.callback({
        message: 'Which branch should it go to?',
        outcome: 'needs_input',
      });

      expect(work.reportOutcome).toHaveBeenCalledExactlyOnceWith(
        'needs_input',
        'Which branch should it go to?',
      );
    });

    it('reports nothing for a park that changed nothing', async () => {
      const work = makeWork(true);

      await toolOf(work)?.callback({ message: 'Yes, that is the same test.' });

      expect(work.reportOutcome).not.toHaveBeenCalled();
      expect(work.setCompletionIntent).toHaveBeenCalledOnce();
    });
  });

  // A work task's post_to_user can name a linked channel. A home has one destination and it is not the caller's to choose.
  it('post_to_user takes the message and nothing else', async () => {
    const home = makeHome();
    const tools = registeredMcpTools(createCommsMcpServer(pmAgent(), home));

    expect(tools['post_to_user']?.inputKeys).toEqual(['message']);

    const result = await tools['post_to_user']?.callback({ message: 'Deploys are on Thursdays.' });
    expect(result?.content[0]?.text).toBe('Message posted.');
    expect(home.postToUser).toHaveBeenCalledExactlyOnceWith(
      'Deploys are on Thursdays.',
      'pm-agent',
    );
  });
});
