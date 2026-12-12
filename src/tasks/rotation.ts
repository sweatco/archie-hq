// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Rotation: a home's SDK session is replaced on a bound, so that it does not grow for as long as the conversation lasts.
 *
 * A home never ends, and left alone its session would be compacted over and over, each time keeping less of what mattered. Nothing the home needs lives in the session: a fresh session is given the conversation's record with its first message, and what should last is in its notes. So the session can be dropped, and the next wake starts a fresh one.
 *
 * The bound is whichever comes first: a number of activations, a context size, or a day without a word. It is checked when the home parks. A home whose session is due is woken once more, to save to its notes whatever the old session knows and the notes lack, and the park that ends that turn drops the session. That wake names no stream message, so the home can start no work in it.
 */
import { AGENT_PROMPTS } from '../agents/prompts.js';
import { logger } from '../system/logger.js';
import { getIsShuttingDown } from '../system/shutdown.js';
import type { RotationReason } from '../types/task.js';
import { activeTasks } from './active-tasks.js';
import { isHomeEnabled, withHome } from './home.js';
import type { Task } from './task.js';

/** Activations of a home on one session before the session is due, unless `ARCHIE_HOME_ROTATE_AFTER` says otherwise. */
export const HOME_ROTATE_AFTER_ACTIVATIONS = 40;
/** The size of the home's context, in tokens, at which its session is due. Far below the model's window on purpose: a home is woken cold more often than not, and every cold wake pays for the whole session again. */
export const HOME_ROTATE_AT_CONTEXT_TOKENS = 60_000;
/** A home woken after this long without a word finishes that turn on its old session and then gets a fresh one. */
export const HOME_ROTATE_AFTER_IDLE_MS = 24 * 60 * 60_000;

/**
 * The activation bound. `ARCHIE_HOME_ROTATE_AFTER` overrides it with a whole number of 1 or more, which is how a rotation is forced on a test workspace; anything else falls back to the default, so a typo cannot switch rotation off.
 */
export function rotateAfterActivations(): number {
  const raw = (process.env.ARCHIE_HOME_ROTATE_AFTER ?? '').trim();
  return /^[1-9]\d*$/.test(raw) ? Number(raw) : HOME_ROTATE_AFTER_ACTIVATIONS;
}

/**
 * A parked home is being activated: count it against the session, and mark the session due when the home had been idle past the bound. `idleSince` is when the session was last active, absent for a home that has no session yet.
 */
export function noteHomeActivation(home: Task, idleSince: string | undefined): void {
  const state = home.metadata.home;
  if (!state || !isHomeEnabled()) return;
  state.activations = (state.activations ?? 0) + 1;
  const idleMs = idleSince ? Date.now() - Date.parse(idleSince) : 0;
  if (!state.rotation && idleMs > HOME_ROTATE_AFTER_IDLE_MS) state.rotation = { reason: 'idle' };
}

function passedBound(home: Task): RotationReason | null {
  if ((home.metadata.home?.activations ?? 0) >= rotateAfterActivations()) return 'activations';
  if (home.contextTokens >= HOME_ROTATE_AT_CONTEXT_TOKENS) return 'context';
  return null;
}

/**
 * A home is parking: settle what becomes of its session, before the park is saved.
 *
 * When the turn that just ended was the one in which it was asked to save its notes, the session is dropped and the count starts over. Otherwise the session is marked due if a bound is passed. Returns whether the home should now be woken to save its notes (`requestNotesSave`), which is so for as long as its session is due and it has not been asked.
 */
export function settleHomeSession(home: Task): boolean {
  const state = home.metadata.home;
  if (!state || !isHomeEnabled()) return false;
  if (state.rotation?.saving) {
    const { reason } = state.rotation;
    home.dropSession();
    state.rotation = undefined;
    state.activations = 0;
    logger.system(
      `Home ${home.taskId}: session dropped (${reason}), the next wake starts a fresh one`,
    );
    return false;
  }
  const reason = state.rotation?.reason ?? passedBound(home);
  if (!reason) return false;
  state.rotation = { reason };
  return true;
}

const saving = new Set<Promise<void>>();

/** Resolves once no save wake is on its way. For tests, which cannot otherwise tell when the wake a park set off has been delivered. */
export async function rotationsSettled(): Promise<void> {
  while (saving.size > 0) await Promise.all(saving);
}

/**
 * Wake the home of `conversation` to save its notes before its session is dropped. Not awaited by the park that asks for it: the wake goes through `withHome` like every other, behind whatever is already being handed to the home.
 *
 * The session is marked as being saved once the home has the wake, not before: marked earlier, a wake that failed would let the next park drop a session that was never asked. A wake that is lost, to a failure or a restart, is asked for again by the home's next park.
 */
export function requestNotesSave(conversation: { channel_id: string; channel_name: string }): void {
  if (getIsShuttingDown()) return;
  const wake = withHome(
    { id: conversation.channel_id, name: conversation.channel_name },
    async (home) => {
      // The home may have been through a whole turn since the park that asked.
      const due = home.metadata.home?.rotation;
      if (!due || due.saving) return;
      await home.sendMessage(AGENT_PROMPTS.saveNotes());
      // The wake may have landed on another live copy of the home, which is then the one that parks.
      const live = activeTasks.get(home.taskId) ?? home;
      if (live.metadata.home?.rotation) live.metadata.home.rotation.saving = true;
      await live.save(true);
      logger.system(
        `Home ${home.taskId}: asked to save its notes before a fresh session (${due.reason})`,
      );
    },
  )
    .catch((error: unknown) =>
      logger.error(
        'rotation',
        `Could not ask the home of ${conversation.channel_id} to save its notes`,
        error,
      ),
    )
    .finally(() => saving.delete(wake));
  saving.add(wake);
}
