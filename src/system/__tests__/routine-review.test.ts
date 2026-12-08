// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { Trigger, TriggerCondition } from '../../types/trigger.js';
import {
  approvalReference,
  bindNewInputs,
  buildRoutineReviewBlocks,
  cardShowsProposal,
  isEventRoutine,
  parseApprovalReference,
  routineDigest,
  whyNothingApproved,
  type RoutineReview,
} from '../routine-review.js';

const ENDED = { pointer: '/type', op: 'equals', value: 'meeting.ended' } as const;
const NEW_INPUT: TriggerCondition = {
  type: 'new_input_event',
  purpose: 'Meeting recordings',
  filter: [ENDED],
};
type Schedule = Extract<TriggerCondition, { type: 'schedule' }>;
const SCHEDULE: Schedule = {
  type: 'schedule',
  tz: 'UTC',
  cron: '0 9 * * 1',
  next_run_at: '2026-11-30T09:00:00.000Z',
};
const ONE_OFF: Schedule = {
  type: 'schedule',
  tz: 'UTC',
  next_run_at: '2026-11-30T09:00:00.000Z',
};

function proposal(over: Partial<Trigger> = {}): Trigger {
  return {
    id: 'trg-20261124-0900-notes1',
    status: 'pending',
    created_by: 'unknown',
    created_at: '2026-11-24T09:00:00.000Z',
    binding: { type: 'channel', channel_id: 'C0NOTES', channel_name: 'notes' },
    conditions: [NEW_INPUT],
    action: { prompt: 'Summarize the meeting.' },
    summary: 'Meeting notes',
    ...over,
  };
}

const REVIEW: RoutineReview = {
  source: {
    label: 'New input “Meeting recordings”',
    owner: { kind: 'approver' },
    inputFilter: [],
    routineFilter: [ENDED],
  },
  audience: '#notes, a private channel',
};

const text = (blocks: unknown[]) => JSON.stringify(blocks);

describe('routineDigest', () => {
  it.each<[string, Partial<Trigger>]>([
    ['the instructions', { action: { prompt: 'Summarize the meeting. Then page the CEO.' } }],
    ['the summary', { summary: 'Something else' }],
    ['the destination', { binding: { type: 'channel', channel_id: 'C0ALL', channel_name: 'all' } }],
    ['the filter', { conditions: [{ ...NEW_INPUT, filter: [] }] }],
    ['the purpose', { conditions: [{ ...NEW_INPUT, purpose: 'Deploys' }] }],
    [
      'the input',
      { conditions: [{ type: 'incoming_event', input_id: 'inp-AAAAAAAAAAAAAAAAAAAAAA' }] },
    ],
  ])('changes with %s', (_what, change) => {
    expect(routineDigest(proposal(change))).not.toBe(routineDigest(proposal()));
  });

  const scheduled = (condition: Schedule) => routineDigest(proposal({ conditions: [condition] }));

  it('stays the same when a recurring schedule moves on to its next run', () => {
    expect(scheduled({ ...SCHEDULE, next_run_at: '2026-12-07T09:00:00.000Z' })).toBe(
      scheduled(SCHEDULE),
    );
  });

  it.each<[string, Partial<Schedule>]>([
    ['cadence', { cron: '0 10 * * 1' }],
    ['time zone', { tz: 'Europe/London' }],
  ])('changes with the %s of a recurring schedule', (_what, change) => {
    expect(scheduled({ ...SCHEDULE, ...change })).not.toBe(scheduled(SCHEDULE));
  });

  it('changes with the time of a one-off schedule', () => {
    expect(scheduled({ ...ONE_OFF, next_run_at: '2026-12-07T09:00:00.000Z' })).not.toBe(
      scheduled(ONE_OFF),
    );
  });
});

describe('an approval reference', () => {
  it('carries the trigger and the digest, and reads back', () => {
    const trigger = proposal();

    expect(parseApprovalReference(approvalReference(trigger))).toEqual({
      triggerId: trigger.id,
      shown: routineDigest(trigger),
    });
  });

  it('has no digest when it is a bare trigger id', () => {
    expect(parseApprovalReference('trg-20261124-0900-notes1')).toEqual({
      triggerId: 'trg-20261124-0900-notes1',
    });
  });
});

describe('whether a card still shows its proposal', () => {
  it("does when its digest is the proposal's", () => {
    const trigger = proposal();
    expect(cardShowsProposal(trigger, routineDigest(trigger))).toBe(true);
  });

  it('does not once the proposal changed', () => {
    const shown = routineDigest(proposal());
    expect(cardShowsProposal(proposal({ summary: 'Something else' }), shown)).toBe(false);
  });

  it('does not once the proposal was approved', () => {
    const trigger = proposal({ status: 'enabled' });
    expect(cardShowsProposal(trigger, routineDigest(trigger))).toBe(false);
  });

  it('shows no event routine when it carries no digest', () => {
    expect(cardShowsProposal(proposal({ conditions: [SCHEDULE] }), undefined)).toBe(true);
    expect(cardShowsProposal(proposal(), undefined)).toBe(false);
  });
});

describe('why an Approve click approved nothing', () => {
  const plain = (over: Partial<Trigger> = {}) => proposal({ conditions: [SCHEDULE], ...over });

  it.each([true, false])('is that the proposal is gone (card with a digest: %s)', (digest) => {
    expect(whyNothingApproved(null, digest)).toEqual({ reason: 'gone' });
  });

  it.each([
    ['enabled', 'already_on'],
    ['paused', 'already_paused'],
  ] as const)('is that the trigger is %s, whatever the card', (status, reason) => {
    const routine = proposal({ status });
    const scheduled = plain({ status });

    expect(whyNothingApproved(routine, true)).toEqual({ reason, trigger: routine });
    expect(whyNothingApproved(routine, false)).toEqual({ reason, trigger: routine });
    expect(whyNothingApproved(scheduled, false)).toEqual({ reason, trigger: scheduled });
  });

  it('is an old card when an event routine is still pending', () => {
    expect(whyNothingApproved(proposal(), false)).toEqual({ reason: 'old_card' });
    expect(whyNothingApproved(proposal(), true)).toEqual({ reason: 'old_card' });
  });

  it('is a stale card when a review card names a pending trigger of another kind', () => {
    expect(whyNothingApproved(plain(), true)).toEqual({ reason: 'stale_card' });
  });

  it('is that a plain proposal is still pending', () => {
    const pending = plain();
    expect(whyNothingApproved(pending, false)).toEqual({
      reason: 'still_pending',
      trigger: pending,
    });
  });
});

describe('bindNewInputs', () => {
  it('turns a new-input condition into a condition on the input created for it', () => {
    const trigger = proposal();

    expect(bindNewInputs(trigger, ['inp-AAAAAAAAAAAAAAAAAAAAAA'])).toBe(true);
    expect(trigger.conditions).toEqual([
      { type: 'incoming_event', input_id: 'inp-AAAAAAAAAAAAAAAAAAAAAA', filter: [ENDED] },
    ]);
  });

  it('changes nothing when no input was created', () => {
    const trigger = proposal();

    expect(bindNewInputs(trigger, [])).toBe(false);
    expect(trigger.conditions).toEqual([NEW_INPUT]);
  });
});

describe('the review card', () => {
  it('shows the source, the owner, the filter, the audience and the instructions', () => {
    const shown = text(buildRoutineReviewBlocks(proposal(), REVIEW));

    expect(shown).toContain('*Source*\\nNew input “Meeting recordings”"');
    expect(shown).toContain('whoever approves this');
    expect(shown).toContain('`/type` is \\"meeting.ended\\"');
    expect(shown).toContain('#notes, a private channel');
    expect(shown).toContain('Summarize the meeting.');
  });

  it('shows long instructions in full, over several sections', () => {
    const prompt = `${'a'.repeat(2900)}${'b'.repeat(2900)}END`;

    const blocks = buildRoutineReviewBlocks(proposal({ action: { prompt } }), REVIEW);

    const sections = blocks
      .map((block) => block as { text?: { type: string; text: string } })
      .filter((block) => block.text?.type === 'plain_text');
    expect(sections.map((section) => section.text?.text).join('')).toBe(prompt);
    expect(sections.every((section) => (section.text?.text.length ?? 0) <= 3000)).toBe(true);
  });

  it('says so when the instructions are longer than a card can show', () => {
    const shown = text(
      buildRoutineReviewBlocks(proposal({ action: { prompt: 'x'.repeat(29_500) } }), REVIEW),
    );

    expect(shown).toContain('500 more characters than a card can show');
  });

  it('keeps text a model wrote from mentioning anyone', () => {
    const shown = text(
      buildRoutineReviewBlocks(proposal({ summary: 'Notes <!channel> & more' }), REVIEW),
    );

    expect(shown).toContain('Notes &lt;!channel&gt; &amp; more');
  });

  it('puts the digest on Approve and the bare id on Deny', () => {
    const trigger = proposal();

    const blocks = buildRoutineReviewBlocks(trigger, REVIEW);

    const actions = blocks.at(-1) as { elements: Array<{ action_id: string; value: string }> };
    expect(actions.elements.map((button) => [button.action_id, button.value])).toEqual([
      ['approve_trigger', `${trigger.id}|${routineDigest(trigger)}`],
      ['deny_trigger', trigger.id],
    ]);
  });
});

it('tells an event routine from other triggers', () => {
  expect(isEventRoutine(proposal())).toBe(true);
  expect(
    isEventRoutine(
      proposal({
        conditions: [{ type: 'schedule', tz: 'UTC', next_run_at: '2099-01-01T09:00:00.000Z' }],
      }),
    ),
  ).toBe(false);
});
