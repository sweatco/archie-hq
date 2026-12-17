// SPDX-License-Identifier: AGPL-3.0-or-later
/** What the approval handlers share of a click or a submission: where its card is, telling one person, opening a window, and rewriting the card. */
import type { BlockAction, ButtonAction } from '@slack/bolt';
import type { ModalView } from '@slack/web-api';
import { logger } from '../../system/logger.js';
import { Task } from '../../tasks/task.js';
import { WINDOW_NOT_OPENED_TEXT, type CardPlace } from './approval-views.js';
import {
  createFailFastSlackClient,
  getUserInfo,
  isInternalMemoryUser,
  postEphemeral,
} from './client.js';

export type ButtonClick = BlockAction<ButtonAction>;
export type Tell = (text: string) => Promise<void>;

/** Tells one person alone, where the card is. Never throws: `postEphemeral` logs a note it could not send. */
export function tellIn(place: CardPlace, userId: string): Tell {
  return async (text) => {
    if (place.channel) await postEphemeral(place.channel, userId, text, place.thread_ts);
  };
}

export function clickedCard(body: ButtonClick): { userId: string; place: CardPlace; tell: Tell } {
  const userId = body.user?.id || 'unknown';
  const parentTs: unknown = body.message?.thread_ts;
  const place = {
    channel: body.channel?.id,
    ts: body.message?.ts,
    thread_ts: typeof parentTs === 'string' ? parentTs : undefined,
  };
  return { userId, place, tell: tellIn(place, userId) };
}

/** A failure is told to the clicker alone; nothing is approved or changed either way. */
export async function openWindow(
  interactionTriggerId: string,
  view: ModalView,
  tellClicker: Tell,
  notOpenedText = WINDOW_NOT_OPENED_TEXT,
): Promise<void> {
  try {
    await createFailFastSlackClient(3000).views.open({ trigger_id: interactionTriggerId, view });
  } catch (error) {
    logger.error('Server', 'Error opening an approval window', error);
    await tellClicker(notOpenedText);
  }
}

/** Changing a value is limited to confirmed members of this workspace; a user who cannot be looked up, or an unknown home team, is not one. */
export async function isInternalEditor(userId: string): Promise<boolean> {
  try {
    return isInternalMemoryUser(await getUserInfo(userId));
  } catch (error) {
    logger.warn('Slack', `Failed to resolve editor ${userId}`, error);
    return false;
  }
}

export async function updateTaskApprovalMessage(
  taskId: string | null,
  body: { channel?: { id?: string }; message?: { ts?: string } },
  text: string,
  blocks: unknown[] = [],
): Promise<void> {
  if (!taskId || !body.channel?.id || !body.message?.ts) return;
  const task = await Task.get(taskId);
  await task.updateSlackMessageSafely(body.channel.id, body.message.ts, text, blocks);
}
