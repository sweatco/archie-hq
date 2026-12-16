// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Editing a running trigger from its window: the decisions, against the real trigger store. The scheduler's index is stubbed.
 *
 * The workdir module reads `ARCHIE_WORKDIR` once, when it is first imported, so the variable is set in a hoisted block.
 */
import { rmSync } from 'node:fs';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const WORK = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const work = mkdtempSync(join(tmpdir(), 'archie-trigger-edit-'));
  process.env.ARCHIE_WORKDIR = work;
  return work;
});

vi.mock('../logger.js', () => ({
  logger: { system: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
}));

const scheduler = vi.hoisted(() => ({ indexTrigger: vi.fn(), deindexTrigger: vi.fn() }));
vi.mock('../trigger-scheduler.js', () => scheduler);

/** Runs once right after a record is read, standing in for whatever lands between an edit's read and its write. */
const afterRead = vi.hoisted(() => ({ run: null as null | (() => Promise<unknown>) }));
vi.mock('../trigger-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../trigger-store.js')>();
  return {
    ...actual,
    loadTrigger: async (id: string) => {
      const trigger = await actual.loadTrigger(id);
      const run = afterRead.run;
      afterRead.run = null;
      if (run) await run();
      return trigger;
    },
  };
});

import type { Trigger } from '../../types/trigger.js';
import {
  applyTriggerEdit,
  blanksInstructions,
  editLiveTrigger,
  triggerEditChanges,
} from '../trigger-edit.js';
import { loadTrigger, saveTrigger, updateLiveTrigger } from '../trigger-store.js';

const EDIT = { summary: 'Meeting digest', prompt: 'Summarize the meeting in three bullets.' };
const UNCHANGED = { summary: 'Meeting notes', prompt: 'Summarize the meeting.' };

let saved = 0;

function trigger(status: Trigger['status'] = 'enabled'): Trigger {
  return {
    id: `trg-20261208-0900-edit${String(++saved).padStart(2, '0')}`,
    status,
    created_by: 'U0DANA',
    created_at: '2026-12-08T09:00:00.000Z',
    binding: { type: 'channel', channel_id: 'C0NOTES', channel_name: 'notes' },
    conditions: [
      { type: 'schedule', tz: 'UTC', cron: '0 9 * * 1', next_run_at: '2026-12-14T09:00:00.000Z' },
    ],
    action: { prompt: 'Summarize the meeting.' },
    summary: 'Meeting notes',
  };
}

async function running(status: Trigger['status'] = 'enabled'): Promise<Trigger> {
  const stored = trigger(status);
  await saveTrigger(stored);
  return stored;
}

beforeEach(() => {
  vi.clearAllMocks();
  afterRead.run = null;
});
afterAll(() => {
  rmSync(WORK, { recursive: true, force: true });
});

describe('saving an edit to a running trigger', () => {
  it('writes the edit, says what changed, and gives the scheduler the new record', async () => {
    const shown = await running();

    const result = await editLiveTrigger(shown.id, EDIT, true);

    const stored = await loadTrigger(shown.id);
    expect(stored).toMatchObject({
      status: 'enabled',
      summary: 'Meeting digest',
      action: { prompt: EDIT.prompt },
    });
    expect(result).toEqual({
      status: 'changed',
      trigger: stored,
      changes: ['summary: "Meeting notes" → "Meeting digest"', 'instructions: edited'],
    });
    expect(scheduler.indexTrigger).toHaveBeenCalledExactlyOnceWith(stored);
    expect(scheduler.deindexTrigger).not.toHaveBeenCalled();
  });

  it('keeps the instructions when only the summary was editable', async () => {
    const shown = await running();

    await editLiveTrigger(shown.id, { summary: 'Meeting digest' }, true);

    expect(await loadTrigger(shown.id)).toMatchObject({
      summary: 'Meeting digest',
      action: { prompt: 'Summarize the meeting.' },
    });
  });

  it('keeps a paused trigger paused and out of the scheduler', async () => {
    const shown = await running('paused');

    const result = await editLiveTrigger(shown.id, EDIT, true);

    expect(result.status).toBe('changed');
    expect(await loadTrigger(shown.id)).toMatchObject({
      status: 'paused',
      summary: 'Meeting digest',
    });
    expect(scheduler.indexTrigger).not.toHaveBeenCalled();
    expect(scheduler.deindexTrigger).toHaveBeenCalledExactlyOnceWith(shown.id);
  });

  it.each([
    ['whoever may change it', true],
    ['whoever may not', false],
  ])('writes nothing when %s saves it as it was shown', async (_case, mayChange) => {
    const shown = await running();

    const result = await editLiveTrigger(shown.id, UNCHANGED, mayChange);

    expect(result).toEqual({ status: 'unchanged' });
    expect(scheduler.indexTrigger).not.toHaveBeenCalled();
    expect(scheduler.deindexTrigger).not.toHaveBeenCalled();
  });

  it('refuses an edit from whoever may not change it, writing nothing', async () => {
    const shown = await running();

    expect(await editLiveTrigger(shown.id, EDIT, false)).toEqual({ status: 'refused' });
    expect(await loadTrigger(shown.id)).toMatchObject({
      summary: 'Meeting notes',
      action: { prompt: 'Summarize the meeting.' },
    });
    expect(scheduler.indexTrigger).not.toHaveBeenCalled();
  });

  it('lets the last save win: a summary and instructions changed since it read the record are overwritten, another field is kept', async () => {
    const shown = await running();
    afterRead.run = () =>
      updateLiveTrigger(shown.id, (stored) => {
        stored.summary = 'Archie renamed this.';
        stored.action.prompt = 'Archie changed this.';
        stored.conditions = [
          {
            type: 'schedule',
            tz: 'UTC',
            cron: '0 9 * * 1',
            next_run_at: '2026-12-21T09:00:00.000Z',
          },
        ];
      });

    const result = await editLiveTrigger(shown.id, EDIT, true);

    const stored = await loadTrigger(shown.id);
    expect(result).toMatchObject({ status: 'changed', trigger: stored });
    expect(stored).toMatchObject({
      summary: 'Meeting digest',
      action: { prompt: EDIT.prompt },
      conditions: [{ next_run_at: '2026-12-21T09:00:00.000Z' }],
    });
  });

  it('keeps what a fire recorded since the window opened', async () => {
    const shown = await running();
    await updateLiveTrigger(shown.id, (stored) => {
      stored.last_fired_at = '2026-12-08T09:00:05.000Z';
    });

    await editLiveTrigger(shown.id, EDIT, true);

    expect(await loadTrigger(shown.id)).toMatchObject({
      summary: 'Meeting digest',
      last_fired_at: '2026-12-08T09:00:05.000Z',
    });
  });

  it.each([true, false])(
    'reports a trigger that is gone or back to a proposal, writing nothing (may change: %s)',
    async (mayChange) => {
      const proposal = await running('pending');

      expect(await editLiveTrigger(proposal.id, EDIT, mayChange)).toEqual({ status: 'gone' });
      expect(await editLiveTrigger('trg-20261208-0900-nosuch', EDIT, mayChange)).toEqual({
        status: 'gone',
      });
      expect((await loadTrigger(proposal.id))?.summary).toBe('Meeting notes');
      expect(scheduler.indexTrigger).not.toHaveBeenCalled();
    },
  );
});

describe('an edit to a trigger stored with other line breaks than the window shows', () => {
  const stored = (): Trigger => ({
    ...trigger(),
    summary: 'Daily\nsummary',
    action: { prompt: 'Summarize the day.\r\nKeep it short.' },
  });
  const AS_SHOWN = { summary: 'Daily summary', prompt: 'Summarize the day.\nKeep it short.' };

  it('changes nothing when entered as shown, and keeps the stored bytes', () => {
    const edited = stored();

    expect(triggerEditChanges(edited, AS_SHOWN)).toEqual([]);
    applyTriggerEdit(edited, AS_SHOWN);

    expect(edited).toMatchObject({
      summary: 'Daily\nsummary',
      action: { prompt: 'Summarize the day.\r\nKeep it short.' },
    });
  });

  it('still reports and applies a real edit, field by field', () => {
    const edited = stored();
    const edit = { ...AS_SHOWN, prompt: 'Summarize the day.\nKeep it brief.' };

    expect(triggerEditChanges(edited, edit)).toEqual(['instructions: edited']);
    applyTriggerEdit(edited, edit);

    expect(edited).toMatchObject({ summary: 'Daily\nsummary', action: { prompt: edit.prompt } });
  });
});

describe('blank instructions', () => {
  it.each([[''], ['  \n ']])('%j blanks them', (prompt) => {
    expect(blanksInstructions({ summary: 'Meeting digest', prompt })).toBe(true);
  });

  it('instructions that were not editable, or still say something, do not', () => {
    expect(blanksInstructions({ summary: '' })).toBe(false);
    expect(blanksInstructions(EDIT)).toBe(false);
  });
});
