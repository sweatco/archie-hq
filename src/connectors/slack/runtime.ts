/**
 * One runtime per Slack app: its Web API client, its identity and its dry-run flag, kept in a
 * registry by bot key. `slackFor` is the one way from a bot key to the app that speaks for it.
 */

import { WebClient } from '@slack/web-api';
import { MASTER_BOT_KEY } from '../../agents/bots.js';
import { logger } from '../../system/logger.js';
import type {
  CanvasTab,
  MemoryMemberTrust,
  PinnedItem,
  SlackChannelInfo,
  SlackUserInfo,
} from './client.js';
import type { MemberCaller } from '../mcp/caller.js';

export interface SlackIdentity {
  botUserId: string | null;
  botId: string | null;
  teamId: string | null;
  workspaceUrl: string | null;
}

/** What one app has read from Slack. Per app, because each token sees its own channels and users. */
export interface SlackCaches {
  /** Ids Slack rejected as `user_not_found`. */
  unresolvableUserIds: Set<string>;
  channelShared: Map<string, { isShared: boolean; fetchedAt: number }>;
  memoryMemberTrust: {
    entries: Map<string, { value: MemoryMemberTrust | null; expiresAt: number }>;
    generation: Map<string, number>;
    inFlight: Map<string, { generation: number; promise: Promise<MemoryMemberTrust | null> }>;
    waiters: Array<() => void>;
    activeLookups: number;
  };
  canvasTabs: Map<string, { tabs: CanvasTab[]; fetchedAt: number }>;
  channelPins: Map<string, { items: PinnedItem[]; fetchedAt: number }>;
  /** Latched once `pins.list` reports `missing_scope`. */
  pinsScopeMissing: boolean;
  users: { list: SlackUserInfo[]; fetchedAt: number };
  channels: { list: SlackChannelInfo[]; fetchedAt: number };
  /** MCP callers resolved through this app, by lowercased email. */
  mcpCallers: Map<string, { caller: MemberCaller; expiresAt: number }>;
}

export interface SlackRuntime {
  readonly key: string;
  readonly client: WebClient;
  readonly identity: SlackIdentity;
  readonly dryRun: boolean;
  readonly caches: SlackCaches;
}

export function createSlackCaches(): SlackCaches {
  return {
    unresolvableUserIds: new Set(),
    channelShared: new Map(),
    memoryMemberTrust: {
      entries: new Map(),
      generation: new Map(),
      inFlight: new Map(),
      waiters: [],
      activeLookups: 0,
    },
    canvasTabs: new Map(),
    channelPins: new Map(),
    pinsScopeMissing: false,
    users: { list: [], fetchedAt: 0 },
    channels: { list: [], fetchedAt: 0 },
    mcpCallers: new Map(),
  };
}

/** A bot key names an app that is not running. Never answered with another bot's app. */
export class SlackAppUnavailableError extends Error {
  constructor(readonly key: string) {
    super(`No Slack app is running for bot "${key}"`);
    this.name = 'SlackAppUnavailableError';
  }
}

const runtimes = new Map<string, SlackRuntime>();

/** Identity fields stay null when `auth.test` fails, as the single-app client always allowed. */
export async function createSlackRuntime(
  key: string,
  token: string,
  { dryRun }: { dryRun: boolean },
): Promise<SlackRuntime> {
  const client = new WebClient(token);
  const identity: SlackIdentity = {
    botUserId: null,
    botId: null,
    teamId: null,
    workspaceUrl: null,
  };

  try {
    const authResult = await client.auth.test();
    identity.botUserId = authResult.user_id as string;
    identity.botId = (authResult.bot_id as string | undefined) ?? null;
    identity.workspaceUrl = (authResult.url as string | undefined)?.replace(/\/$/, '') ?? null;
    identity.teamId = (authResult.team_id as string | undefined) ?? null;
    logger.slack(
      `Bot user ID: ${identity.botUserId}, bot ID: ${identity.botId}, workspace: ${identity.workspaceUrl}, home team: ${identity.teamId}`,
    );
    if (!identity.teamId) {
      logger.warn(
        'Slack',
        'auth.test did not return team_id — external-user filtering will fail open (no filtering applied)',
      );
    }
  } catch (error) {
    logger.warn('Slack', 'Failed to get bot user ID', error);
  }

  return { key, client, identity, dryRun, caches: createSlackCaches() };
}

/**
 * Replaces any runtime already registered under the same key. Every app serves one workspace, so
 * an app from another team is refused; an unknown team cannot be compared and is accepted.
 */
export function registerSlackRuntime(runtime: SlackRuntime): void {
  const teamId = runtime.identity.teamId;
  for (const other of runtimes.values()) {
    if (other.key === runtime.key || !teamId || !other.identity.teamId) continue;
    if (other.identity.teamId !== teamId) {
      throw new Error(
        `Slack app for bot "${runtime.key}" is in workspace ${teamId}, but bot "${other.key}" is in ${other.identity.teamId}; all apps must share one workspace`,
      );
    }
  }
  runtimes.set(runtime.key, runtime);
}

export function listSlackRuntimes(): SlackRuntime[] {
  return [...runtimes.values()];
}

/** Undefined until Slack is initialised, and always in CLI mode. */
export function masterSlack(): SlackRuntime | undefined {
  return runtimes.get(MASTER_BOT_KEY);
}

export function slackFor(botKey?: string): SlackRuntime {
  if (runtimes.size === 0) {
    throw new Error('Slack client not initialized. Call initSlackClient first.');
  }
  const key = botKey ?? MASTER_BOT_KEY;
  const runtime = runtimes.get(key);
  if (!runtime) throw new SlackAppUnavailableError(key);
  return runtime;
}

/**
 * `slackFor`, but undefined when no Slack app is configured at all (CLI mode), for callers whose
 * Slack lookup has a safe answer without Slack. An unknown bot still throws.
 */
export function slackIfConfigured(botKey?: string): SlackRuntime | undefined {
  return runtimes.size === 0 ? undefined : slackFor(botKey);
}

/** Whether a Slack user id or bot id belongs to any of Archie's own apps. */
export function isArchieIdentity({ user, botId }: { user?: string; botId?: string }): boolean {
  return listSlackRuntimes().some(
    ({ identity }) =>
      (!!user && user === identity.botUserId) || (!!botId && botId === identity.botId),
  );
}

export function __resetSlackRuntimesForTests(): void {
  runtimes.clear();
}
