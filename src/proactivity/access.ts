// SPDX-License-Identifier: AGPL-3.0-or-later
import type { InitiativeStore } from './store.js';
import type { ObservationSlack } from './slack.js';
import { logger } from '../system/logger.js';
import { slackErrorCode } from '../connectors/slack/api-errors.js';

const TRANSIENT_SLACK_ERRORS = new Set([
  'ratelimited',
  'internal_error',
  'fatal_error',
  'service_unavailable',
  'request_timeout',
]);

export class SourceAccess {
  constructor(
    private readonly store: InitiativeStore,
    private readonly slack: ObservationSlack,
  ) {}

  async evaluate(
    channel: string,
    recipient?: string,
  ): Promise<'allowed' | 'denied' | 'unavailable'> {
    try {
      const access = await this.slack.inspect(channel, recipient);
      if (!recipient) this.store.channel(channel, !!access, access?.shared ?? false);
      return access && (!recipient || access.recipientCanRead) ? 'allowed' : 'denied';
    } catch (error) {
      const code = slackErrorCode(error);
      const denied = code !== undefined && !TRANSIENT_SLACK_ERRORS.has(code);
      // Without an answer from Slack, an allowed channel keeps its state; callers still fail closed.
      if (!recipient && (denied || this.store.attention.channelProgress(channel)?.allowed !== 1))
        this.store.channel(channel, false, false, 'Access lookup failed; coverage unknown');
      logger.warn(
        'initiative',
        `Access ${denied ? 'denied' : 'unavailable'} for ${channel}`,
        error,
      );
      return denied ? 'denied' : 'unavailable';
    }
  }

  async check(channel: string, recipient?: string): Promise<boolean> {
    return (await this.evaluate(channel, recipient)) === 'allowed';
  }
}
