import { describe, expect, it } from 'vitest';
import { buildRunnerCardBlocks, runnerCardFallbackText } from '../runner-card-blocks.js';
import type { RunnerCardData, RunnerRun } from '../../../system/runner-status.js';

const run: RunnerRun = {
  leaseId: '1a2b3c4d-1111-4111-8111-111111111111',
  profile: 'ios',
  state: 'active',
  startedAt: '2026-11-26T10:00:00.000Z',
  current: { phase: 'build', startedAt: '2026-11-26T10:08:10.000Z' },
  phases: [
    {
      phase: 'setup',
      status: 'succeeded',
      startedAt: '2026-11-26T10:00:50.000Z',
      finishedAt: '2026-11-26T10:08:03.000Z',
      durationMs: 431_000,
      count: 2,
    },
    {
      phase: 'build',
      status: 'running',
      startedAt: '2026-11-26T10:08:10.000Z',
      durationMs: 0,
      count: 1,
    },
  ],
};

type Blocks = [
  { type: 'section'; text: { type: string; text: string } },
  { type: 'context'; elements: Array<{ type: string; text: string }> },
];

describe('buildRunnerCardBlocks', () => {
  it('renders the headline in bold over one row per stage, with the live edit time in the context line', () => {
    const card: RunnerCardData = { run, observedAt: '2026-11-26T10:11:40.000Z', closed: false };
    const [section, context] = buildRunnerCardBlocks(card) as Blocks;
    expect(section.text).toEqual({
      type: 'mrkdwn',
      text: '*⏳ Orchard run · Build · 11m elapsed*\n✓ Setup — 7m 11s · 2 commands\n⏳ Build — 3m so far',
    });
    expect(context.elements[0]?.text).toBe(
      `ios · lease 1a2b3c4d · updated <!date^${Date.parse(card.observedAt) / 1000}^{time_secs}|10:11:40 UTC>`,
    );
    expect(runnerCardFallbackText(card)).toBe('⏳ Orchard run · Build · 11m elapsed');
  });

  it('drops the edit time once the card is no longer live', () => {
    const card: RunnerCardData = { run, observedAt: '2026-11-26T10:11:40.000Z', closed: true };
    const [, context] = buildRunnerCardBlocks(card) as Blocks;
    expect(context.elements[0]?.text).toBe('ios · lease 1a2b3c4d');
  });
});
