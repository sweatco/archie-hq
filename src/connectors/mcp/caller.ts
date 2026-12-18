import { z } from 'zod';
import { getUserInfo, isInternalMemoryUser } from '../slack/client.js';
import { slackErrorCode } from '../slack/api-errors.js';
import type { SlackRuntime } from '../slack/runtime.js';
import { logger } from '../../system/logger.js';

export interface MemberCaller {
  kind: 'member';
  slackUserId: string;
  displayName: string;
  dmChannelId: string;
}

/** A non-human agent; it has no Slack identity, so it asks in the one channel it is bound to. */
export interface ServiceCaller {
  kind: 'service';
  clientId: string;
  name: string;
  channelId: string;
}

export type Caller = MemberCaller | ServiceCaller;

export type ServiceRegistry = ReadonlyMap<string, ServiceCaller>;

const SERVICE_CALLERS_SETTING = 'ARCHIE_MCP_SERVICE_CALLERS';

const serviceCallersSchema = z.record(
  z.string().trim().min(1),
  z.object({
    name: z.string().trim().min(1),
    // A channel only: a DM or a user would let a service speak in a person's conversation.
    channel: z.string().regex(/^[CG][A-Z0-9]+$/),
  }),
);

/** A malformed setting registers no service. */
export function readServiceCallers(
  raw: string | undefined = process.env[SERVICE_CALLERS_SETTING],
): ServiceRegistry {
  const registry = new Map<string, ServiceCaller>();
  if (!raw?.trim()) return registry;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  const result = serviceCallersSchema.safeParse(parsed);
  if (!result.success) {
    logger.error(
      'MCP',
      `${SERVICE_CALLERS_SETTING} must be a JSON object mapping each client ID to {"name", "channel"} with a channel ID starting with C or G; no service may ask`,
    );
    return registry;
  }

  for (const [clientId, { name, channel }] of Object.entries(result.data)) {
    registry.set(clientId, { kind: 'service', clientId, name, channelId: channel });
  }
  return registry;
}

// One MCP ask is several HTTP requests; a member deactivated or made a guest keeps access this long.
const CALLER_CACHE_TTL_MS = 60_000;

/** Resolves null when the caller is refused; a Slack failure is an error. */
export async function resolveCaller(
  slack: SlackRuntime,
  email: string,
): Promise<MemberCaller | null> {
  const resolvedCallers = slack.caches.mcpCallers;
  const cacheKey = email.trim().toLowerCase();
  const cached = resolvedCallers.get(cacheKey);
  if (cached) {
    if (cached.expiresAt > Date.now()) return cached.caller;
    resolvedCallers.delete(cacheKey);
  }

  const slackUserId = await lookupSlackUserId(slack, email);
  if (!slackUserId) return null;
  const member = await getUserInfo(slack, slackUserId);
  if (!isInternalMemoryUser(member, slack.identity.teamId)) return null;

  const dmChannelId = await openDmChannel(slack, slackUserId);
  const caller: MemberCaller = {
    kind: 'member',
    slackUserId,
    displayName: member.realName,
    dmChannelId,
  };
  resolvedCallers.set(cacheKey, { caller, expiresAt: Date.now() + CALLER_CACHE_TTL_MS });
  return caller;
}

/** Resolves null when Slack knows no user with that address. */
async function lookupSlackUserId(slack: SlackRuntime, email: string): Promise<string | null> {
  try {
    const result = await slack.client.users.lookupByEmail({ email });
    return result.user?.id ?? null;
  } catch (error) {
    if (slackErrorCode(error) === 'users_not_found') return null;
    throw error;
  }
}

async function openDmChannel(slack: SlackRuntime, slackUserId: string): Promise<string> {
  const result = await slack.client.conversations.open({ users: slackUserId });
  const channelId = result.channel?.id;
  if (!channelId) throw new Error(`Slack returned no DM channel for ${slackUserId}`);
  return channelId;
}
