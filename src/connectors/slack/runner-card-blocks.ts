import {
  formatRunnerCard,
  isRunFinished,
  type RunnerCardData,
} from '../../system/runner-status.js';

function escapeMrkdwn(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Notification and fallback text for the card message. */
export function runnerCardFallbackText(card: RunnerCardData): string {
  return formatRunnerCard(card).headline;
}

/**
 * Slack rendering of a run card: the headline and one row per stage in a section, and the profile, repository and lease in a context line. While the run is live the context line also says when the card was last edited, in the reader's own time zone.
 */
export function buildRunnerCardBlocks(card: RunnerCardData): unknown[] {
  const text = formatRunnerCard(card);
  const live = !card.closed && !isRunFinished(card.run);
  const observed = Date.parse(card.observedAt);
  const updated = live
    ? ` · updated <!date^${Math.floor(observed / 1000)}^{time_secs}|${card.observedAt.slice(11, 19)} UTC>`
    : '';
  return [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: [`*${escapeMrkdwn(text.headline)}*`, ...text.rows.map(escapeMrkdwn)].join('\n'),
      },
    },
    {
      type: 'context',
      elements: [{ type: 'mrkdwn', text: `${escapeMrkdwn(text.details)}${updated}` }],
    },
  ];
}
