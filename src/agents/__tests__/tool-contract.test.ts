import { MessageQueue } from '../message-queue.js';
import { registeredMcpTools } from '../../test-support/mcp.js';
/**
 * MCP server contract tests.
 *
 * Verifies that every tool registered in an MCP server has a matching entry
 * in spawn.ts's allowedTools list (with the correct mcp__<server>__ prefix),
 * and vice versa. Catches mismatches between tool definitions and permissions.
 */

import { describe, it, expect, vi } from 'vitest';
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

  it('orchestration-tools keeps completion, usage and the read side of triggers', () => {
    const registered = getRegisteredToolNames(createOrchestrationMcpServer(pmAgent(), makeHome()));
    expect(registered.sort()).toEqual(
      ['report_completion', 'get_task_usage', 'list_triggers', 'get_trigger'].sort(),
    );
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
