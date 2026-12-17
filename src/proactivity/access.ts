// SPDX-License-Identifier: AGPL-3.0-or-later
import type { InitiativeStore } from './store.js';
import type { ObservationSlack } from './slack.js';
import { logger } from '../system/logger.js';
import { AdmissionDeferred } from './model.js';

export class AccessUnavailable extends AdmissionDeferred {}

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
      // Callers fail closed on 'unavailable', so an allowed channel keeps its state.
      if (!recipient && this.store.attention.channelProgress(channel)?.allowed !== 1)
        this.store.channel(channel, false, false, 'Access lookup failed; coverage unknown');
      logger.warn('initiative', `Access unavailable for ${channel}`, error);
      return 'unavailable';
    }
  }

  async check(channel: string, recipient?: string): Promise<boolean> {
    return (await this.evaluate(channel, recipient)) === 'allowed';
  }

  async checkOrDefer(channel: string, recipient?: string): Promise<boolean> {
    const access = await this.evaluate(channel, recipient);
    if (access === 'unavailable') throw new AccessUnavailable(`Access unavailable for ${channel}`);
    return access === 'allowed';
  }
}
