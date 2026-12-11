// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What a home is given of its conversation record and notes when it wakes.
 *
 * A resumed SDK session keeps the system prompt of its first request, so a home is given both on the user turn, ahead of the message that woke it. A session that has been shown nothing gets them in full; one that has gets only what it has not been shown (`HomeShown`).
 *
 * The record is what a home remembers its conversation by, so it is built whatever `ARCHIE_CONVERSATION_RECORD` says.
 */
import {
  loadConversationNotes,
  renderConversationNotes,
} from '../connectors/slack/conversation-notes.js';
import {
  buildConversationRecord,
  renderConversationRecord,
  renderConversationRecordUpdate,
  STREAM_MAX_MESSAGES,
  type ConversationRecord,
  type ConversationRecordUpdate,
} from '../connectors/slack/conversation-record.js';
import type { SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ChannelNotes } from '../system/channel-store.js';
import { logger } from '../system/logger.js';
import type { HomeShown, TaskMetadata } from '../types/task.js';
import { isHomeEnabled } from './home-flag.js';

/** `HomeShown` without its session, which is known only once the SDK has accepted the turn. */
export type HomeContextShown = Omit<HomeShown, 'session_id'>;

export interface HomeContext {
  /** The text that goes ahead of the wake. Empty when there is nothing to add. */
  text: string;
  /** What the session will have been shown once it has this text. */
  shown: HomeContextShown;
}

/** Null when there are none, undefined when they were not read. */
type NotesRead = ChannelNotes | null | undefined;

const isNewer = (ts: string, than: string | undefined) =>
  than === undefined || Number(ts) > Number(than);

async function readRecord(metadata: TaskMetadata): Promise<ConversationRecord | null> {
  try {
    return await buildConversationRecord(metadata);
  } catch (error) {
    logger.warn('home-context', `Could not build the record for ${metadata.task_id}`, error);
    return null;
  }
}

async function readNotes(metadata: TaskMetadata): Promise<NotesRead> {
  const conversation = metadata.memory_destination?.channel_id;
  if (!isHomeEnabled() || !conversation) return undefined;
  try {
    return await loadConversationNotes(conversation);
  } catch (error) {
    logger.warn('home-context', `Could not read the notes of ${conversation}`, error);
    return undefined;
  }
}

/** What has been shown after `base` and this read. What could not be read stays as `base` had it. */
function shownAfter(
  record: ConversationRecord | null,
  notes: NotesRead,
  base: HomeContextShown | undefined,
): HomeContextShown {
  const newest = (record?.stream ?? []).reduce<string | undefined>(
    (max, message) => (isNewer(message.ts, max) ? message.ts : max),
    base?.stream_ts,
  );
  const notesAt = notes === undefined ? base?.notes_at : (notes?.updatedAt ?? null);
  return {
    ...(newest ? { stream_ts: newest } : {}),
    work: record
      ? Object.fromEntries(record.work.map((row) => [row.taskId, row.updatedAt]))
      : (base?.work ?? {}),
    ...(notesAt !== undefined ? { notes_at: notesAt } : {}),
  };
}

/**
 * What `base` lacks: stream messages newer than the newest it has, leaving out those the home took in as wakes (`seen`), which reached it as messages; work rows that are new or whose `updatedAt` changed; and whether the notes changed.
 */
function whatChanged(
  record: ConversationRecord | null,
  notes: NotesRead,
  base: HomeContextShown,
  seen: readonly string[],
): { update: ConversationRecordUpdate | null; notesChanged: boolean } {
  const read = record?.stream ?? [];
  const stream =
    record?.stream === null
      ? null
      : read.filter((message) => isNewer(message.ts, base.stream_ts) && !seen.includes(message.ts));
  // A full read whose oldest message is still new means messages between it and `base` were not read.
  const oldest = read[0];
  const skippedEarlier =
    read.length >= STREAM_MAX_MESSAGES && !!oldest && isNewer(oldest.ts, base.stream_ts);
  const work = (record?.work ?? []).filter((row) => base.work[row.taskId] !== row.updatedAt);
  return {
    update:
      record && (stream === null || stream.length > 0 || skippedEarlier || work.length > 0)
        ? { conversation: record.conversation, stream, skippedEarlier, work }
        : null,
    notesChanged: notes !== undefined && (notes?.updatedAt ?? null) !== base.notes_at,
  };
}

/**
 * The record and notes for a home's next turn: in full without `base`, else only what `base` lacks. Never throws: what cannot be read is left out.
 */
export async function buildHomeContext(
  metadata: TaskMetadata,
  base?: HomeContextShown,
): Promise<HomeContext> {
  const [record, notes] = await Promise.all([readRecord(metadata), readNotes(metadata)]);
  const shown = shownAfter(record, notes, base);
  const blocks: string[] = [];
  if (!base) {
    if (record) blocks.push(renderConversationRecord(record));
    if (notes !== undefined) blocks.push(renderConversationNotes(notes, 'home'));
  } else {
    const { update, notesChanged } = whatChanged(record, notes, base, metadata.home?.seen_ts ?? []);
    if (update) blocks.push(renderConversationRecordUpdate(update));
    if (notesChanged && notes !== undefined) blocks.push(renderConversationNotes(notes, 'home'));
  }
  return { text: blocks.join('\n\n'), shown };
}

/** The task a tracker reads the home's state from and records what its session was shown on. */
export interface HomeContextOwner {
  readonly metadata: TaskMetadata;
  noteHomeShown(shown: HomeShown | undefined): void;
}

/**
 * One query attempt's view of what its session is shown. A new attempt gets a new tracker, so a message an abandoned attempt was still preparing cannot change what a later one gives or records.
 */
export interface HomeContextTracker {
  /** The message `uuid` as the session is handed it: what it lacks of the record and notes, ahead of `content`. Never throws. */
  prepare: (content: string, uuid: string) => Promise<string>;
  /** Record what the latest message `result` names showed, under the session that ran it. */
  noteResult: (
    result: Pick<SDKResultMessage, 'session_id' | 'user_message_uuid' | 'user_message_uuids'>,
  ) => void;
  /** The session lost what it was shown (a compaction): the next message brings it all again. */
  forget: () => void;
  /** A message has been taken from the queue and is not yet handed to the session. */
  readonly handingOff: boolean;
  /** Run `release` once the message being prepared is ready to hand over. Dropped if the attempt closes first. */
  afterHandOff: (release: () => void) => void;
  close: () => void;
}

export function createHomeContextTracker(
  owner: HomeContextOwner,
  liveSession: () => string | undefined,
): HomeContextTracker {
  let pending: { uuid: string; shown: HomeContextShown }[] = [];
  let handingOff = false;
  let held: (() => void) | undefined;
  let closed = false;
  let forgotten = 0;
  return {
    get handingOff() {
      return handingOff;
    },
    prepare: async (content, uuid) => {
      handingOff = true;
      const since = forgotten;
      try {
        const stored = owner.metadata.home?.shown;
        const session = liveSession();
        const base =
          pending.at(-1)?.shown ?? (session && stored?.session_id === session ? stored : undefined);
        const context = await buildHomeContext(owner.metadata, base);
        if (!closed && forgotten === since) pending.push({ uuid, shown: context.shown });
        return context.text ? `${context.text}\n\n${content}` : content;
      } finally {
        handingOff = false;
        const release = held;
        held = undefined;
        if (!closed) release?.();
      }
    },
    noteResult: (result) => {
      const accepted =
        result.user_message_uuids ?? (result.user_message_uuid ? [result.user_message_uuid] : []);
      let last = pending.length - 1;
      while (last >= 0 && !accepted.includes(pending[last].uuid)) last--;
      if (last < 0) return;
      owner.noteHomeShown({ session_id: result.session_id, ...pending[last].shown });
      pending = pending.slice(last + 1);
    },
    forget: () => {
      forgotten++;
      pending = [];
      owner.noteHomeShown(undefined);
    },
    afterHandOff: (release) => {
      held = release;
    },
    close: () => {
      closed = true;
      held = undefined;
      pending = [];
    },
  };
}
