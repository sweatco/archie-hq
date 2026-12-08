// SPDX-License-Identifier: AGPL-3.0-or-later
import { fetchChannelIsPrivate, listWorkspaceChannels } from './client.js';

/** Memoized live channel-privacy resolver for one list/visibility pass. */
export function makePrivacyResolver(): (channelId: string) => Promise<boolean> {
  const cache = new Map<string, Promise<boolean>>();
  // Built once per resolver: the workspace channel map (id → isPrivate), served
  // from listWorkspaceChannels()'s 10-min process-wide cache. The common case is
  // then an O(1) lookup with zero per-channel Slack calls. On a workspace-list
  // failure the map is empty and every channel falls through to the live path.
  let mapPromise: Promise<Map<string, boolean>> | undefined;
  const workspaceMap = () => {
    if (!mapPromise) {
      mapPromise = listWorkspaceChannels()
        .then((channels) => new Map(channels.map((c) => [c.id, c.isPrivate])))
        .catch(() => new Map<string, boolean>());
    }
    return mapPromise;
  };
  return (channelId: string) => {
    let p = cache.get(channelId);
    if (!p) {
      p = workspaceMap().then((map) => {
        const isPrivate = map.get(channelId);
        if (isPrivate !== undefined) return isPrivate;
        // Miss — a brand-new, just-converted, or (crucially) a private channel
        // the bot was removed from and so dropped out of the workspace cache.
        // Resolve it live via the STRICT lookup that throws on error, and fail
        // closed on any error (treat as private) so a private channel is never
        // leaked into a public/DM listing. getChannelInfo can't be used here —
        // it swallows errors and returns isPrivate:false (i.e. fails open).
        return fetchChannelIsPrivate(channelId).catch(() => true);
      });
      cache.set(channelId, p);
    }
    return p;
  };
}
