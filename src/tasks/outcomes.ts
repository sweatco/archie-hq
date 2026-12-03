// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What a work task's report to its conversation's home is made of: the bound on its one line, and the lines the engine writes when it reports for a task on its own. A task reports the rest itself, through `report_completion`.
 *
 * Kept apart from `relay.ts`, which imports `Task`, so that `Task` and the agent tools can use these without importing it.
 */

/** A report's summary is one line of at most this many characters. */
export const WORK_SUMMARY_MAX_CHARS = 300;

/** A summary as it is stored and shown: one line, bounded. */
export function cleanSummary(summary: string): string {
  return summary.replace(/\s+/g, ' ').trim().slice(0, WORK_SUMMARY_MAX_CHARS);
}

/** What a work task asks of its conversation's home is a short note of at most this many characters. */
export const WORK_ASK_MAX_CHARS = 600;

/** An approval card posted in the work thread: the work waits on a person. Keyed by the card's kind. */
export const APPROVAL_OUTCOMES = {
  edit_mode: 'Waiting in its thread for approval to change code.',
  research_budget: 'Waiting in its thread for approval of more research.',
  merge: 'Waiting in its thread for approval to merge a pull request.',
  trigger: 'Waiting in its thread for approval of an automation.',
  max_mode: 'Waiting in its thread for approval to use max mode.',
  tool_call: 'Waiting in its thread for approval of an action.',
} as const;

/** The engine paused the work short of a result. A reply in the work thread picks it back up in each case. */
export const PAUSE_OUTCOMES = {
  cap: 'Paused at its time limit before finishing. A reply in its thread picks it back up.',
  stalled: 'Stalled and was paused. A reply in its thread picks it back up.',
  refusal: 'Paused because the model declined the request. The reason is in its thread.',
} as const;
