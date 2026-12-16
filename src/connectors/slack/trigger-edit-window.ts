// SPDX-License-Identifier: AGPL-3.0-or-later
/** Whether the window that edits a running trigger opens from a Slack conversation, and whether the notice of its edit lands there. */
import { loadTrigger } from '../../system/trigger-store.js';
import { triggerVisibleFrom, type TriggerOrigin } from '../../system/trigger-visibility.js';
import type { Trigger } from '../../types/trigger.js';
import { fetchChannelIsPrivate } from './client.js';

/** The conversation an edit comes from, and how a channel's current privacy is read for it. */
export interface EditPlace {
  origin: TriggerOrigin;
  resolvePrivacy: (channelId: string) => Promise<boolean>;
}

/** The conversation an Edit window is opened from, as trigger visibility reads it: a DM with whoever clicked, or a channel. */
export function editPlace(channelId: string | undefined, userId: string): EditPlace {
  return {
    origin: channelId?.startsWith('D')
      ? { kind: 'dm', userId, channelId }
      : { kind: 'channel', channelId },
    // One channel, not the workspace list: refreshing that can outlast the three seconds Slack gives a click.
    resolvePrivacy: (id) => fetchChannelIsPrivate(id).catch(() => true),
  };
}

export type EditOpening =
  | { status: 'open'; trigger: Trigger }
  | { status: 'gone' }
  /** The conversation may not list it. */
  | { status: 'not_visible' };

/**
 * Whether the window that edits a trigger opens from a conversation. Only a running trigger is edited there, and
 * only where a list may show it: the window shows its instructions.
 */
export async function editOpening(
  id: string,
  { origin, resolvePrivacy }: EditPlace,
): Promise<EditOpening> {
  const trigger = await loadTrigger(id);
  if (!trigger || trigger.status === 'pending') return { status: 'gone' };
  // The conversation a trigger runs in sees it whatever the channel's privacy, so nothing is looked up.
  const visible =
    origin.channelId === trigger.binding.channel_id ||
    (await triggerVisibleFrom(trigger, origin, resolvePrivacy));
  return visible ? { status: 'open', trigger } : { status: 'not_visible' };
}

/** Whether the notice of a change to a trigger is posted in that conversation. A DM-bound trigger posts none. */
export function noticeLandsIn(trigger: Trigger, channelId: string | undefined): boolean {
  return trigger.binding.type === 'channel' && trigger.binding.channel_id === channelId;
}
