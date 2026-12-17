// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Trigger } from '../types/trigger.js';

/** A running weekly schedule in #notes. */
export function aTrigger(over: Partial<Trigger> = {}): Trigger {
  return {
    id: 'trg-20261208-0900-notes1',
    status: 'enabled',
    created_by: 'U0DANA',
    created_at: '2026-12-08T09:00:00.000Z',
    binding: { type: 'channel', channel_id: 'C0NOTES', channel_name: 'notes' },
    conditions: [
      { type: 'schedule', tz: 'UTC', cron: '0 9 * * 1', next_run_at: '2026-12-14T09:00:00.000Z' },
    ],
    action: { prompt: 'Summarize the meeting.' },
    summary: 'Meeting notes',
    ...over,
  };
}
