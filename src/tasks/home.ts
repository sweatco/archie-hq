// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The home: one long-lived task per Slack conversation (a DM or a channel).
 *
 * It takes the conversation's top-level messages addressed to Archie and answers them in the stream, so consecutive messages continue one conversation instead of each starting a task that knows nothing of the last. A home has no thread of its own, so it is found through the conversation's channel store and never by thread: `findTaskByThread` keeps resolving work tasks only.
 *
 * This module owns which task is a conversation's home. What a home does once it has a message lives on `Task`.
 */
import { createKeyedLock } from '../system/keyed-lock.js';
import { loadChannelStore, updateChannelStore } from '../system/channel-store.js';
import { logger } from '../system/logger.js';
import { generateTaskId, loadMetadata } from './persistence.js';
import { Task } from './task.js';

/** Deployment flag, off by default: set ARCHIE_HOME=true to route stream requests to a home. With it off, stream messages route as before and any home left on disk is inert. */
export function isHomeEnabled(): boolean {
  return process.env.ARCHIE_HOME === 'true';
}

/**
 * Per-conversation serialization of everything that hands a message to a home.
 *
 * Two things depend on it. Finding or creating the home must not race, or a conversation gets two homes and its stream is split between them. And a parked home is rebuilt from disk by each `Task.get` until one activation registers it, so two messages arriving together would otherwise each mutate their own copy of its state; holding the lock until the first one has woken the home means the second resolves to that live instance.
 */
const homeLock = createKeyedLock();

/** Whether `taskId` is on disk as the home of `channelId`. A pointer can outlive its task (a crash between writing it and creating the task, or a deleted task folder). */
async function isHomeOf(taskId: string, channelId: string): Promise<boolean> {
  const metadata = await loadMetadata(taskId);
  return !!metadata?.home && metadata.home_channel?.channel_id === channelId;
}

async function findOrCreateHome(channel: { id: string; name: string }): Promise<Task> {
  const pointed = (await loadChannelStore(channel.id))?.homeTaskId;
  if (pointed && (await isHomeOf(pointed, channel.id))) return Task.get(pointed);
  if (pointed) {
    logger.warn(
      'home',
      `Conversation ${channel.id} points at ${pointed}, which is not its home — creating a new one`,
    );
  }

  // The pointer is written before the task exists: a crash in between leaves a pointer at nothing, which the check above replaces, where the other order would leave a home that nothing points at.
  const taskId = generateTaskId();
  await updateChannelStore(channel.id, (store) => {
    store.homeTaskId = taskId;
  });
  const home = await Task.createHome(taskId, channel);
  logger.system(`Created home ${taskId} for conversation ${channel.id}`);
  return home;
}

/**
 * Run `handOver` with the conversation's home, creating the home on first use. Calls for one conversation run one at a time, in arrival order; `handOver` should wake the home before it returns, so the next call finds the live instance.
 */
export async function withHome<T>(
  channel: { id: string; name: string },
  handOver: (home: Task) => Promise<T>,
): Promise<T> {
  return homeLock(channel.id, async () => handOver(await findOrCreateHome(channel)));
}
