/**
 * Maps a verified Access email to the Slack member it belongs to. Only full
 * members of the home workspace may ask Archie over MCP.
 */
import { getSlackClient, getUserInfo, isInternalMemoryUser } from '../slack/client.js';
import { slackErrorCode } from '../slack/api-errors.js';
import { logger } from '../../system/logger.js';

export interface Caller {
  slackUserId: string;
  displayName: string;
  dmChannelId: string;
}

// One MCP ask is several HTTP requests; a member deactivated or made a guest keeps access this long.
const CALLER_CACHE_TTL_MS = 60_000;

const resolvedCallers = new Map<string, { caller: Caller; expiresAt: number }>();

/** Resolves null when the caller is refused; a DM that cannot be opened is an error. */
export async function resolveCaller(email: string): Promise<Caller | null> {
  const cacheKey = email.trim().toLowerCase();
  const cached = resolvedCallers.get(cacheKey);
  if (cached) {
    if (cached.expiresAt > Date.now()) return cached.caller;
    resolvedCallers.delete(cacheKey);
  }

  let slackUserId;
  let member;
  try {
    slackUserId = await lookupSlackUserId(email);
    if (!slackUserId) return null;
    member = await getUserInfo(slackUserId);
  } catch (error) {
    logger.warn('MCP', `Slack lookup by email failed (${slackErrorCode(error) ?? 'unknown'})`);
    return null;
  }
  if (!isInternalMemoryUser(member)) return null;

  const dmChannelId = await openDmChannel(slackUserId);
  const caller = { slackUserId, displayName: member.realName, dmChannelId };
  resolvedCallers.set(cacheKey, { caller, expiresAt: Date.now() + CALLER_CACHE_TTL_MS });
  return caller;
}

/** Resolves null when Slack knows no user with that address; other failures propagate. */
async function lookupSlackUserId(email: string): Promise<string | null> {
  try {
    const result = await getSlackClient().users.lookupByEmail({ email });
    return result.user?.id ?? null;
  } catch (error) {
    if (slackErrorCode(error) === 'users_not_found') return null;
    throw error;
  }
}

async function openDmChannel(slackUserId: string): Promise<string> {
  const result = await getSlackClient().conversations.open({ users: slackUserId });
  const channelId = result.channel?.id;
  if (!channelId) throw new Error(`Slack returned no DM channel for ${slackUserId}`);
  return channelId;
}
