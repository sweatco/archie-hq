/**
 * Maps a verified Access email to the Slack member it belongs to. Only full
 * members of the home workspace may ask Archie over MCP.
 */
import { isInternalMemoryUser, lookupUserByEmail, openDirectMessage } from '../slack/client.js';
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

  let member;
  try {
    member = await lookupUserByEmail(email);
  } catch (error) {
    logger.warn('MCP', `Slack lookup by email failed (${slackErrorCode(error) ?? 'unknown'})`);
    return null;
  }
  if (!member || !isInternalMemoryUser(member)) return null;

  const dmChannelId = await openDirectMessage(member.id);
  const caller = { slackUserId: member.id, displayName: member.realName, dmChannelId };
  resolvedCallers.set(cacheKey, { caller, expiresAt: Date.now() + CALLER_CACHE_TTL_MS });
  return caller;
}
