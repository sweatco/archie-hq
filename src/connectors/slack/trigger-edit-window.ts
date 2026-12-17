// SPDX-License-Identifier: AGPL-3.0-or-later
/** Whether the window that edits a running trigger opens from a Slack conversation, and whether the notice of its edit lands there. */
import { loadTrigger } from '../../system/trigger-store.js';
import { triggerVisibleFrom, type TriggerOrigin } from '../../system/trigger-visibility.js';
import type { Trigger } from '../../types/trigger.js';
import { isInternalEditor } from './approval-interaction.js';
import { fetchChannelIsPrivate } from './client.js';

export type EditOpening =
  | { status: 'open'; trigger: Trigger }
  | { status: 'gone' }
  /** Not a confirmed member of this workspace. */
  | { status: 'not_member' }
  /** The conversation may not list it. */
  | { status: 'not_visible' };

/**
 * Whether the window that edits a trigger opens from a conversation: a DM with `userId`, or a channel. Only a
 * running trigger is edited there, only by a workspace member, and only where a list may show it: the window
 * shows its instructions.
 */
export async function editOpening(
  id: string,
  channelId: string | undefined,
  userId: string,
): Promise<EditOpening> {
  const trigger = await loadTrigger(id);
  if (!trigger || trigger.status === 'pending') return { status: 'gone' };
  // Both lookups at once: Slack gives a click three seconds.
  const [member, visible] = await Promise.all([
    isInternalEditor(userId),
    visibleFrom(trigger, channelId, userId),
  ]);
  if (!member) return { status: 'not_member' };
  return visible ? { status: 'open', trigger } : { status: 'not_visible' };
}

async function visibleFrom(
  trigger: Trigger,
  channelId: string | undefined,
  userId: string,
): Promise<boolean> {
  // The conversation a trigger runs in sees it whatever the channel's privacy, so nothing is looked up.
  if (channelId === trigger.binding.channel_id) return true;
  const origin: TriggerOrigin = channelId?.startsWith('D')
    ? { kind: 'dm', userId, channelId }
    : { kind: 'channel', channelId };
  // One channel, not the workspace list: refreshing that can outlast the three seconds Slack gives a click.
  return triggerVisibleFrom(trigger, origin, (boundChannelId) =>
    fetchChannelIsPrivate(boundChannelId).catch(() => true),
  );
}

/** Whether the notice of a change to a trigger is posted in that conversation. A DM-bound trigger posts none. */
export function noticeLandsIn(trigger: Trigger, channelId: string | undefined): boolean {
  return trigger.binding.type === 'channel' && trigger.binding.channel_id === channelId;
}
