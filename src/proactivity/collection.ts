// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from 'node:assert/strict';
import type { InitiativeStore } from './store.js';
import type { ObservationSlack, SlackPage } from './slack.js';
import { SourceAccess } from './access.js';
import { AdmissionDeferred } from './model.js';
import type { SourceMessage, Matter, ThreadSnapshot } from './types.js';

const HOUR = 3_600_000;

export class SourceCollector {
  private readonly access: SourceAccess;
  constructor(
    private readonly store: InitiativeStore,
    private readonly slack: ObservationSlack,
    private readonly isStopped: () => boolean = () => false,
  ) {
    this.access = new SourceAccess(store, slack);
  }

  async capture(message: SourceMessage, now = Date.now()): Promise<void> {
    if (
      this.store.record(message, now) !== null &&
      !message.own &&
      !this.store.attention.messageKnown(message.channel, message.thread)
    )
      this.store.schedule(
        'thread',
        `${message.channel}:${message.thread}`,
        now,
        JSON.stringify({ channel: message.channel, thread: message.thread }),
      );
  }

  async reconcile(now: number, signal: AbortSignal): Promise<void> {
    const channels = await this.slack.channels();
    const known = this.store.attention.allowedChannels();
    for (const row of known)
      if (!channels.includes(String(row.id)))
        this.store.channel(String(row.id), false, false, 'Bot membership removed');
    for (const channel of channels) {
      signal.throwIfAborted();
      if (!this.store.attention.scheduledJob('collect', channel))
        this.store.schedule('collect', channel, now);
    }
  }

  async collect(channel: string, now: number, signal: AbortSignal): Promise<number> {
    if (!this.allowed(channel) && !(await this.access.check(channel))) return now + HOUR;
    const progress = this.store.attention.channelProgress(channel);
    assert(progress, `Missing collection progress for authorized channel ${channel}`);
    const latest = this.store.setting(`scan:${channel}`) ?? String(now / 1000);
    this.store.set(`scan:${channel}`, latest);
    const page = await this.checkedPage(channel, () =>
      this.slack.page(
        channel,
        String(progress.checkpoint),
        latest,
        progress.cursor as string | undefined,
      ),
    );
    if (!page) return now + HOUR;
    signal.throwIfAborted();
    for (const message of page.messages) {
      if (this.store.record(message, now) !== null && !message.own)
        this.store.schedule(
          'thread',
          `${channel}:${message.thread}`,
          now,
          JSON.stringify({ channel, thread: message.thread }),
        );
    }
    this.store.advanceCollection(channel, page.cursor ? progress.checkpoint : latest, page.cursor);
    return now + (page.cursor ? 60_000 : HOUR);
  }

  async refresh(
    matter: Pick<Matter, 'channel' | 'thread'>,
    now: number,
    signal?: AbortSignal,
    maxReads = 10,
  ): Promise<ThreadSnapshot | null> {
    if (!this.allowed(matter.channel) && !(await this.access.check(matter.channel))) return null;
    const oldest = this.store.setting('watermark');
    assert(oldest, 'Initiative store is missing its collection watermark');
    const key = `thread-scan:${matter.channel}:${matter.thread}`;
    const scan = JSON.parse(
      this.store.setting(key) ??
        JSON.stringify({ latest: String(now / 1000), cursor: undefined, seen: [] }),
    ) as { latest: string; cursor?: string; seen?: string[] };
    scan.seen ??= [];
    const olderParent = Number(matter.thread) < Number(oldest);
    let parentUnavailable = false;
    if (olderParent) {
      signal?.throwIfAborted();
      const parent = await this.checkedPage(matter.channel, () =>
        this.slack.page(matter.channel, matter.thread, matter.thread),
      );
      if (!parent) return null;
      signal?.throwIfAborted();
      const original = parent.messages.find((m) => m.ts === matter.thread);
      if (original) this.store.record({ ...original, context: true }, now);
      else {
        const previous = this.store.attention.currentMessage(matter.channel, matter.thread);
        if (previous)
          this.store.record(
            {
              channel: matter.channel,
              thread: matter.thread,
              ts: matter.thread,
              version: Number(scan.latest).toFixed(6),
              author: String(previous.author),
              text: '',
              deleted: true,
              own: previous.own === 1,
              bot: previous.bot === 1,
            },
            now,
          );
        else parentUnavailable = true;
      }
    }
    for (let reads = Number(olderParent); reads < maxReads; reads++) {
      if (this.isStopped()) return null;
      signal?.throwIfAborted();
      const page = await this.checkedPage(matter.channel, () =>
        this.slack.page(matter.channel, oldest, scan.latest, scan.cursor, matter.thread),
      );
      if (!page) return null;
      signal?.throwIfAborted();
      for (const message of page.messages) this.store.record(message, now);
      scan.seen.push(...page.messages.map((m) => m.ts));
      if (!page.cursor) {
        for (const missing of this.store.attention.coveredMessages(
          matter.channel,
          matter.thread,
          Number(oldest),
          Number(scan.latest),
          Number(scan.latest),
        )) {
          if (!scan.seen.includes(String(missing.ts)))
            this.store.record(
              {
                channel: matter.channel,
                thread: matter.thread,
                ts: String(missing.ts),
                version: Number(scan.latest).toFixed(6),
                author: String(missing.author),
                text: '',
                deleted: true,
                own: missing.own === 1,
                bot: missing.bot === 1,
              },
              now,
            );
        }
        this.store.completeThreadRefresh(
          matter.channel,
          matter.thread,
          parentUnavailable ? 'Older thread parent unavailable; context incomplete' : null,
        );
        return this.store.snapshot(matter.channel, matter.thread);
      }
      scan.cursor = page.cursor;
      this.store.set(key, JSON.stringify(scan));
      this.store.attention.setThreadGap(
        'Thread pagination incomplete',
        matter.channel,
        matter.thread,
      );
    }
    this.store.schedule(
      'thread',
      `${matter.channel}:${matter.thread}`,
      now + 60_000,
      JSON.stringify(matter),
    );
    return null;
  }

  private allowed(channel: string): boolean {
    return this.store.attention.channelProgress(channel)?.allowed === 1;
  }

  // Checked after a failed read too: a removed bot gets not_in_channel.
  private async checkedPage(
    channel: string,
    read: () => Promise<SlackPage>,
  ): Promise<SlackPage | null> {
    let page: SlackPage | undefined;
    let failure: unknown;
    try {
      page = await read();
    } catch (error) {
      failure = error;
    }
    const access = await this.access.evaluate(channel);
    if (access === 'denied') return null;
    if (access === 'unavailable') throw new AdmissionDeferred(`Access unavailable for ${channel}`);
    if (!page) throw failure;
    return page;
  }
}
