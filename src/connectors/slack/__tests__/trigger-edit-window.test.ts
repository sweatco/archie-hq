// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Where the window that edits a running trigger opens, against the real trigger store. Slack is stubbed.
 *
 * The workdir module reads `ARCHIE_WORKDIR` once, when it is first imported, so the variable is set in a hoisted block.
 */
import { rmSync } from 'node:fs';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const WORK = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const work = mkdtempSync(join(tmpdir(), 'archie-trigger-edit-window-'));
  process.env.ARCHIE_WORKDIR = work;
  return work;
});

vi.mock('../../../system/logger.js', () => ({
  logger: { system: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
}));
vi.mock('../client.js', () => ({ fetchChannelIsPrivate: vi.fn() }));

import { saveTrigger } from '../../../system/trigger-store.js';
import type { Trigger } from '../../../types/trigger.js';
import { editOpening, noticeLandsIn, type EditPlace } from '../trigger-edit-window.js';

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
    id: `trg-20261208-0900-open${String(++saved).padStart(2, '0')}`,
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
    expect(resolvePrivacy).toHaveBeenCalledExactlyOnceWith('C0NOTES');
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
