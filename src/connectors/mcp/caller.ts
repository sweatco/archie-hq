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

/** Resolves null when the caller is refused; a DM that cannot be opened is an error. */
export async function resolveCaller(email: string): Promise<Caller | null> {
  let member;
  try {
    member = await lookupUserByEmail(email);
  } catch (error) {
    logger.warn('MCP', `Slack lookup by email failed (${slackErrorCode(error) ?? 'unknown'})`);
    return null;
  }
  if (!member || !isInternalMemoryUser(member)) return null;

  const dmChannelId = await openDirectMessage(member.id);
  return { slackUserId: member.id, displayName: member.realName, dmChannelId };
}
