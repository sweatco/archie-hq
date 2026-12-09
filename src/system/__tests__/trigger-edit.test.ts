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

import type { Trigger } from '../../types/trigger.js';
import { routineDigest } from '../routine-review.js';
import {
  applyTriggerEdit,
  blanksInstructions,
  editLiveTrigger,
  editOpening,
  noticeLandsIn,
  triggerEditChanges,
  type EditPlace,
} from '../trigger-edit.js';
import { loadTrigger, saveTrigger, updateLiveTrigger } from '../trigger-store.js';

const EDIT = { summary: 'Meeting digest', prompt: 'Summarize the meeting in three bullets.' };
const UNCHANGED = { summary: 'Meeting notes', prompt: 'Summarize the meeting.' };

const DANA_DM: Trigger['binding'] = {
  type: 'user',
  user_id: 'U0DANA',
  channel_id: 'D0DANA',
  channel_name: 'DM with Dana',
};

/** True for a private channel. */
const resolvePrivacy = vi.fn<(channelId: string) => Promise<boolean>>();
const from = (origin: EditPlace['origin']): EditPlace => ({ origin, resolvePrivacy });
const HERE = from({ kind: 'channel', channelId: 'C0NOTES' });
const ELSEWHERE = from({ kind: 'channel', channelId: 'C0OTHER' });

let saved = 0;

function trigger(status: Trigger['status'] = 'enabled', binding?: Trigger['binding']): Trigger {
  return {
    id: `trg-20261208-0900-edit${String(++saved).padStart(2, '0')}`,
    status,
    created_by: 'U0DANA',
    created_at: '2026-12-08T09:00:00.000Z',
    binding: binding ?? { type: 'channel', channel_id: 'C0NOTES', channel_name: 'notes' },
    conditions: [
      { type: 'schedule', tz: 'UTC', cron: '0 9 * * 1', next_run_at: '2026-12-14T09:00:00.000Z' },
    ],
    action: { prompt: 'Summarize the meeting.' },
    summary: 'Meeting notes',
  };
}

async function running(
  status: Trigger['status'] = 'enabled',
  binding?: Trigger['binding'],
): Promise<Trigger> {
  const stored = trigger(status, binding);
  await saveTrigger(stored);
  return stored;
}

beforeEach(() => {
  vi.clearAllMocks();
  resolvePrivacy.mockResolvedValue(false);
});
afterAll(() => {
  rmSync(WORK, { recursive: true, force: true });
});

describe('saving an edit to a running trigger', () => {
  it('writes the edit, says what changed, and gives the scheduler the new record', async () => {
    const shown = await running();

    const result = await editLiveTrigger(shown.id, routineDigest(shown), EDIT, true, HERE);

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

    await editLiveTrigger(
      shown.id,
      routineDigest(shown),
      { summary: 'Meeting digest' },
      true,
      HERE,
    );

    expect(await loadTrigger(shown.id)).toMatchObject({
      summary: 'Meeting digest',
      action: { prompt: 'Summarize the meeting.' },
    });
  });

  it('keeps a paused trigger paused and out of the scheduler', async () => {
    const shown = await running('paused');

    const result = await editLiveTrigger(shown.id, routineDigest(shown), EDIT, true, HERE);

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

    const result = await editLiveTrigger(
      shown.id,
      routineDigest(shown),
      UNCHANGED,
      mayChange,
      HERE,
    );

    expect(result).toEqual({ status: 'unchanged' });
    expect(scheduler.indexTrigger).not.toHaveBeenCalled();
    expect(scheduler.deindexTrigger).not.toHaveBeenCalled();
  });

  it('refuses an edit from whoever may not change it, writing nothing', async () => {
    const shown = await running();

    expect(await editLiveTrigger(shown.id, routineDigest(shown), EDIT, false, HERE)).toEqual({
      status: 'refused',
    });
    expect(await loadTrigger(shown.id)).toMatchObject({
      summary: 'Meeting notes',
      action: { prompt: 'Summarize the meeting.' },
    });
    expect(scheduler.indexTrigger).not.toHaveBeenCalled();
  });

  // Gone and changed-since come before unchanged and before who may change it.
  it.each([
    ['an edit', EDIT, true],
    ['an edit from whoever may not change it', EDIT, false],
    ['an unchanged window', UNCHANGED, false],
  ])(
    'writes nothing for %s when the trigger was changed after the window opened',
    async (_case, edit, mayChange) => {
      const shown = await running();
      await updateLiveTrigger(shown.id, (stored) => {
        stored.action.prompt = 'Archie changed this.';
      });

      const result = await editLiveTrigger(shown.id, routineDigest(shown), edit, mayChange, HERE);

      expect(result).toEqual({ status: 'changed_since' });
      expect(await loadTrigger(shown.id)).toMatchObject({
        summary: 'Meeting notes',
        action: { prompt: 'Archie changed this.' },
      });
      expect(scheduler.indexTrigger).not.toHaveBeenCalled();
    },
  );

  it('saves when only the next run moved since the window opened', async () => {
    const shown = await running();
    await updateLiveTrigger(shown.id, (stored) => {
      stored.conditions = [
        { type: 'schedule', tz: 'UTC', cron: '0 9 * * 1', next_run_at: '2026-12-21T09:00:00.000Z' },
      ];
    });

    const result = await editLiveTrigger(shown.id, routineDigest(shown), EDIT, true, HERE);

    expect(result.status).toBe('changed');
    expect(await loadTrigger(shown.id)).toMatchObject({
      summary: 'Meeting digest',
      conditions: [{ next_run_at: '2026-12-21T09:00:00.000Z' }],
    });
  });

  it('keeps what a fire recorded since the window opened', async () => {
    const shown = await running();
    await updateLiveTrigger(shown.id, (stored) => {
      stored.last_fired_at = '2026-12-08T09:00:05.000Z';
    });

    await editLiveTrigger(shown.id, routineDigest(shown), EDIT, true, HERE);

    expect(await loadTrigger(shown.id)).toMatchObject({
      summary: 'Meeting digest',
      last_fired_at: '2026-12-08T09:00:05.000Z',
    });
  });

  it.each([true, false])(
    'reports a trigger that is gone or back to a proposal, writing nothing (may change: %s)',
    async (mayChange) => {
      const proposal = await running('pending');
      const digest = routineDigest(proposal);

      expect(await editLiveTrigger(proposal.id, digest, EDIT, mayChange, HERE)).toEqual({
        status: 'gone',
      });
      expect(
        await editLiveTrigger('trg-20261208-0900-nosuch', digest, EDIT, mayChange, HERE),
      ).toEqual({
        status: 'gone',
      });
      expect((await loadTrigger(proposal.id))?.summary).toBe('Meeting notes');
      expect(scheduler.indexTrigger).not.toHaveBeenCalled();
    },
  );
});

describe('saving an edit from a conversation that may not list the trigger', () => {
  // Not visible comes before changed-since, unchanged and who may change it.
  it.each([
    ['an edit', EDIT, true],
    ['an edit from whoever may not change it', EDIT, false],
    ['an unchanged window', UNCHANGED, true],
  ])('writes nothing for %s', async (_case, edit, mayChange) => {
    const shown = await running();
    resolvePrivacy.mockResolvedValue(true);

    const result = await editLiveTrigger(shown.id, 'an earlier digest', edit, mayChange, ELSEWHERE);

    expect(result).toEqual({ status: 'not_visible' });
    expect((await loadTrigger(shown.id))?.summary).toBe('Meeting notes');
    expect(scheduler.indexTrigger).not.toHaveBeenCalled();
  });

  it('saves from another conversation while the channel it runs in is public', async () => {
    const shown = await running();

    const result = await editLiveTrigger(shown.id, routineDigest(shown), EDIT, true, ELSEWHERE);

    expect(result.status).toBe('changed');
    expect(resolvePrivacy).toHaveBeenCalledExactlyOnceWith('C0NOTES');
  });
});

describe('where the window that edits a trigger opens', () => {
  it.each(['enabled', 'paused'] as const)(
    'opens for an %s trigger where it runs, without asking whether the channel is private',
    async (status) => {
      const stored = await running(status);

      expect(await editOpening(stored.id, HERE)).toEqual({ status: 'open', trigger: stored });
      expect(resolvePrivacy).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['another channel', ELSEWHERE],
    ["someone's DM", from({ kind: 'dm', userId: 'U0EVE', channelId: 'D0EVE' })],
  ])('opens from %s for a trigger in a public channel', async (_case, place) => {
    const stored = await running();

    expect(await editOpening(stored.id, place)).toEqual({ status: 'open', trigger: stored });
  });

  it.each([
    ['another channel', ELSEWHERE],
    ["someone's DM", from({ kind: 'dm', userId: 'U0EVE', channelId: 'D0EVE' })],
    ['no conversation', from({ kind: 'channel' })],
  ])('does not open from %s for a trigger in a private channel', async (_case, place) => {
    const stored = await running();
    resolvePrivacy.mockResolvedValue(true);

    expect(await editOpening(stored.id, place)).toEqual({ status: 'not_visible' });
  });

  it("opens for a DM's trigger in that DM alone", async () => {
    const stored = await running('enabled', DANA_DM);

    expect(
      await editOpening(stored.id, from({ kind: 'dm', userId: 'U0DANA', channelId: 'D0DANA' })),
    ).toEqual({ status: 'open', trigger: stored });
    expect(
      await editOpening(stored.id, from({ kind: 'dm', userId: 'U0EVE', channelId: 'D0EVE' })),
    ).toEqual({ status: 'not_visible' });
    expect(await editOpening(stored.id, HERE)).toEqual({ status: 'not_visible' });
    expect(resolvePrivacy).not.toHaveBeenCalled();
  });

  it('does not open for a trigger that is gone or still a proposal', async () => {
    const proposal = await running('pending');

    expect(await editOpening('trg-20261208-0900-nosuch', HERE)).toEqual({ status: 'gone' });
    expect(await editOpening(proposal.id, HERE)).toEqual({ status: 'gone' });
  });
});

describe('whether the notice of a change is posted in a conversation', () => {
  it('is, in the channel the trigger runs in', () => {
    expect(noticeLandsIn(trigger(), 'C0NOTES')).toBe(true);
  });

  it.each([
    ['another channel', trigger(), 'C0OTHER'],
    ['no channel', trigger(), undefined],
    ["a DM's trigger, which posts none", trigger('enabled', DANA_DM), 'D0DANA'],
  ])('is not, for %s', (_case, stored, channelId) => {
    expect(noticeLandsIn(stored, channelId)).toBe(false);
  });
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
