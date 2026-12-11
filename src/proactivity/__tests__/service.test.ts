// SPDX-License-Identifier: AGPL-3.0-or-later
import { ObservationRecall } from '../recall.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { InitiativeStore } from '../store.js';
import { InitiativeService, nextMorning, notificationWindow } from '../service.js';
import { SourceCollector } from '../collection.js';
import { SourceAccess } from '../access.js';
import type { BackgroundModel } from '../model.js';
import type { ObservationSlack } from '../slack.js';
import type { TaskMetadata } from '../../types/task.js';
import { expectDefined } from '../../test-support/assertions.js';

const NOW = Date.parse('2026-10-20T10:00:00Z');
const TS = '1792490401.000001';
let root: string;
let store: InitiativeStore;
let service: InitiativeService;
let slack: ObservationSlack;
let model: BackgroundModel;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'archie-initiative-'));
  store = new InitiativeStore(join(root, 'state.sqlite'), 'T1', NOW);
  store.channel('C1', true, false);
  slack = {
    inspect: vi.fn(async (channel: string) =>
      channel === 'C1' ? { shared: false, recipientCanRead: true } : null,
    ),
    channels: vi.fn(async () => ['C1']),
    page: vi.fn(async () => ({ messages: store.snapshot('C1', TS)?.evidence ?? [] })),
    dm: vi.fn(async () => 'D1'),
    recipient: vi.fn(async (channel: string) => (channel === 'D1' ? 'U1' : null)),
    verifyDm: vi.fn(async (channel: string) => channel === 'D1'),
    send: vi.fn(async () => '1792491000.000001'),
    find: vi.fn(async () => undefined),
    active: vi.fn(() => false),
    link: (channel, thread) => `https://slack.test/${channel}/${thread}`,
  };
  model = {
    complete: vi.fn(async (request: Parameters<BackgroundModel['complete']>[0]) => ({
      resolved: false,
      help: null,
      public: false,
      evidence: (request.input as { matter?: { evidence: number[] } }).matter?.evidence ?? [],
    })) as BackgroundModel['complete'],
  };
  service = new InitiativeService(
    store,
    slack,
    model,
    { mode: 'shadow', extractionModel: 'haiku', investigationModel: 'sonnet' },
    () => NOW,
  );
});
afterEach(() => {
  service.stop();
  store.close();
  rmSync(root, { recursive: true, force: true });
});

async function extract(): Promise<string> {
  store.record(
    { channel: 'C1', thread: TS, ts: TS, version: TS, author: 'U1', text: 'I will release Friday' },
    NOW,
  );
  const evidence = expectDefined(store.snapshot('C1', TS)).evidence.map((e) => e.id);
  vi.mocked(model.complete).mockResolvedValueOnce({
    threads: [
      {
        channel: 'C1',
        thread: TS,
        observations: [{ key: 'release', text: 'Release Friday', kind: 'commitment', evidence }],
        matters: [
          {
            key: 'release',
            title: 'Release',
            detail: 'Release Friday',
            evidence,
            state: 'open',
            owner: 'U1',
            deadline: { date: '2026-10-20', time: '11:01', timeZone: 'Europe/Lisbon' },
            explicit: true,
          },
        ],
      },
    ],
  });
  store.schedule('extract', 'global', NOW);
  await service.tick(NOW);
  const id = store.matters()[0].id;
  return id;
}

async function investigate(
  help: string | null = 'I can prepare the release checklist.',
): Promise<string> {
  const id = await extract();
  vi.mocked(model.complete).mockResolvedValueOnce({
    resolved: false,
    help,
    public: false,
    evidence: expectDefined(store.matter(id)).evidence,
  });
  await service.tick(NOW + 60_000);
  return id;
}

describe('initiative flow', () => {
  it('applies healthy discussions even when another extraction has invalid citations', async () => {
    for (let i = 0; i < 3; i++) {
      const ts = (Number(TS) + i).toFixed(6);
      store.record(
        {
          channel: 'C1',
          thread: ts,
          ts,
          version: ts,
          author: 'U1',
          text: i === 1 ? 'Bad citations' : 'I will review the brief.',
        },
        NOW,
      );
    }
    vi.mocked(model.complete).mockImplementation(async (req) => {
      const input = req.input as {
        threads: Array<{
          channel: string;
          thread: string;
          evidence: Array<{ id: number; text: string }>;
        }>;
      };
      return {
        threads: input.threads.map((thread) => ({
          channel: thread.channel,
          thread: thread.thread,
          observations: [
            {
              key: 'review',
              kind: 'commitment',
              text: 'Review the brief',
              evidence: thread.evidence.map((e) => (e.text === 'Bad citations' ? 999 : e.id)),
            },
          ],
          matters: [],
        })),
      } as never;
    });
    store.schedule('extract', 'global', NOW);
    await service.tick(NOW);
    expect(store.search('brief', ['C1'])).toHaveLength(2);
    expect(store.dirty()).toHaveLength(1);
    expect(store['rows']('SELECT id FROM extractions')).toHaveLength(2);
    expect(
      vi
        .mocked(model.complete)
        .mock.calls.every(([req]) => (req.input as { threads: unknown[] }).threads.length === 1),
    ).toBe(true);
  });

  it('processes bot-only context without buying extraction or inventing a commitment', async () => {
    store.record(
      {
        channel: 'C1',
        thread: TS,
        ts: TS,
        version: TS,
        author: 'BOT',
        text: '7 bookings need attention',
        bot: true,
      },
      NOW,
    );
    vi.mocked(model.complete).mockResolvedValueOnce({
      threads: [{ channel: 'C1', thread: TS, observations: [], matters: [] }],
    });
    store.schedule('extract', 'global', NOW);
    await service.tick(NOW);
    expect(model.complete).not.toHaveBeenCalled();
    expect(store.dirty()).toEqual([]);
    expect(store.matters()).toEqual([]);
  });

  it('keeps internal extraction wording out of daily digests without another model call', async () => {
    const id = await extract();
    const matter = expectDefined(store.matter(id));
    store.attention.saveMatter({
      ...matter,
      title: 'Choose the image tool',
      detail: 'U1 committed to Plan C today; no established date or timezone. Evidence (13).',
    });
    vi.mocked(model.complete).mockClear();
    store.schedule('digest', 'global', NOW);
    await service.tick(NOW);
    const digest = expectDefined(store.deliveries('pending').find((d) => d.digest));
    expect(digest.text).toBe(
      `Open items for you:\n\n• Choose the image tool\nhttps://slack.test/C1/${TS}`,
    );
    expect(model.complete).not.toHaveBeenCalled();
    expect(slack.send).not.toHaveBeenCalled();
  });

  it('permits new delivery only in live mode', async () => {
    await investigate();
    expect(model.complete).toHaveBeenCalledTimes(3);
    expect(store.deliveries('pending')).toHaveLength(1);
    await service.deliver(NOW + 60_000);
    expect(slack.send).not.toHaveBeenCalled();
    service.config.mode = 'live';
    await service.deliver(NOW + 60_000);
    expect(slack.send).toHaveBeenCalledTimes(1);
    expect(store['row']("SELECT name FROM sqlite_master WHERE name='evaluations'")).toBeUndefined();
  });

  it('seeds ordinary work without learning state or extra model calls', async () => {
    service.seed(NOW);
    await service.tick(NOW, true);
    expect(model.complete).not.toHaveBeenCalled();
    expect(store['row']("SELECT kind FROM jobs WHERE kind='reflection'")).toBeUndefined();
    expect(store['row']("SELECT name FROM sqlite_master WHERE name='episodes'")).toBeUndefined();
  });

  it('extracts unmentioned activity in shadow and sends after selecting live mode', async () => {
    await investigate();
    expect(store.search('release', ['C1'])).toHaveLength(1);
    expect(store.deliveries('pending')).toHaveLength(1);
    expect(slack.send).not.toHaveBeenCalled();
    service.config.mode = 'live';
    await service.deliver(NOW + 60_000);
    expect(slack.send).toHaveBeenCalledTimes(1);
  });

  it('bounds overdue follow-ups without a tight loop', async () => {
    const id = await investigate(null);
    const due = store['row']("SELECT due FROM jobs WHERE kind='investigate' AND target=?", id)?.due;
    expect(due).toBe(NOW + 60_000 + 3_600_000);
    expect(store.claim(NOW + 120_000)).toBeNull();
  });

  it('reuses unchanged due checks while preserving an explicitly agreed reminder', async () => {
    const id = await investigate(null);
    vi.mocked(model.complete).mockClear();
    await service.tick(NOW + 60_000 + 3_600_000);
    expect(model.complete).not.toHaveBeenCalled();
    expect(store.explain(id).decisions[0].code).toBe('unchanged');
    store.feedback(id, 'later', NOW + 4_000_000, NOW + 7_260_000);
    await service.tick(NOW + 7_260_000);
    expect(model.complete).toHaveBeenCalledTimes(1);
    expect(store.matter(id)?.state).toBe('open');
  });

  it('preserves a handled decision made while the model is investigating', async () => {
    const id = await extract();
    vi.mocked(model.complete).mockImplementationOnce(async () => {
      store.feedback(id, 'handled', NOW + 60_000);
      return {
        resolved: false,
        help: 'I can help.',
        public: false,
        evidence: expectDefined(store.matter(id)).evidence,
      };
    });
    await service.tick(NOW + 60_000);
    expect(store.matter(id)?.state).toBe('resolved');
    expect(store.deliveries('pending')).toEqual([]);
    expect(store.explain(id).decisions[0].code).toBe('resolved');
  });

  it('rejects a related-source revision changed while preparing the recipient', async () => {
    const id = await extract();
    const other = (Number(TS) + 0.5).toFixed(6);
    const revision = expectDefined(
      store.record(
        {
          channel: 'C1',
          thread: other,
          ts: other,
          version: other,
          author: 'U_OTHER',
          text: 'Release checklist ready',
        },
        NOW,
      ),
    );
    store.apply(
      [expectDefined(store.snapshot('C1', other))],
      [
        {
          id: 'related',
          channel: 'C1',
          thread: other,
          kind: 'change',
          text: 'Release context',
          evidence: [revision],
        },
      ],
      [],
    );
    vi.mocked(slack.page).mockImplementation(
      async (_channel, _oldest, _latest, _cursor, thread) => ({
        messages: store.snapshot('C1', thread ?? TS)?.evidence ?? [],
      }),
    );
    vi.mocked(model.complete).mockResolvedValueOnce({
      resolved: false,
      help: 'Checklist is ready.',
      public: false,
      evidence: [...expectDefined(store.matter(id)).evidence, revision],
    });
    vi.mocked(slack.dm).mockImplementationOnce(async () => {
      store.record(
        {
          channel: 'C1',
          thread: other,
          ts: other,
          version: (Number(other) + 1).toFixed(6),
          author: 'U_OTHER',
          text: 'Checklist is cancelled',
        },
        NOW,
      );
      return 'D1';
    });
    await service.tick(NOW + 60_000);
    expect(store.matter(id)?.valid).toBe(true);
    expect(store.deliveries('pending')).toEqual([]);
  });

  it('lets cancellation invalidate pending delivery before sending', async () => {
    await investigate();
    service.config.mode = 'live';
    vi.mocked(slack.page).mockResolvedValue({
      messages: [
        {
          channel: 'C1',
          thread: TS,
          ts: TS,
          version: '1792491000.000001',
          author: 'U1',
          text: 'Cancelled',
        },
      ],
    });
    await service.deliver(NOW + 60_000);
    expect(slack.send).not.toHaveBeenCalled();
    expect(store.deliveries('pending')).toEqual([]);
  });

  it('aborts delivery when shutdown starts during asynchronous thread validation', async () => {
    await investigate();
    service.config.mode = 'live';
    vi.mocked(slack.page).mockImplementation(async () => {
      service.stop();
      return { messages: expectDefined(store.snapshot('C1', TS)).evidence };
    });
    await service.deliver(NOW + 60_000);
    expect(slack.send).not.toHaveBeenCalled();
  });

  it('does not race a normal PM task and does not retry uncertain Slack sends', async () => {
    await investigate();
    service.config.mode = 'live';
    vi.mocked(slack.active).mockReturnValue(true);
    await service.deliver(NOW + 60_000);
    expect(slack.send).not.toHaveBeenCalled();
    vi.mocked(slack.active).mockReturnValue(false);
    const matter = store.matters()[0];
    const previous = store.deliveries('cancelled')[0];
    store.enqueueDelivery({
      ...previous,
      id: 'retry-test',
      matters: [matter.id],
      state: 'pending',
    });
    vi.mocked(slack.send).mockRejectedValue(new Error('Timeout after potential send'));
    await service.deliver(NOW + 60_000);
    expect(store.deliveries('uncertain')).toHaveLength(1);
    await service.deliver(NOW + 120_000);
    expect(slack.send).toHaveBeenCalledTimes(1);
    expect(slack.find).toHaveBeenCalled();
  });

  it('preserves incomplete coverage across access refresh', async () => {
    store.channel('C1', true, false, 'Outage may have hidden old-thread replies');
    await service.capture(
      { channel: 'C1', thread: TS, ts: TS, version: TS, author: 'U1', text: 'New message' },
      NOW,
    );
    expect(store.snapshot('C1', TS)?.gap).toContain('Outage');
  });

  it('rechecks source access before extraction dispatch', async () => {
    store.record(
      { channel: 'C1', thread: TS, ts: TS, version: TS, author: 'U1', text: 'Release Friday' },
      NOW,
    );
    store.schedule('extract', 'global', NOW);
    vi.mocked(slack.inspect).mockResolvedValue(null);
    await service.tick(NOW);
    expect(model.complete).not.toHaveBeenCalled();
    expect(store['row']("SELECT allowed FROM channels WHERE id='C1'")?.allowed).toBe(0);
  });

  it('keeps extraction requests within one public source channel', async () => {
    vi.mocked(slack.inspect).mockResolvedValue({ shared: true, recipientCanRead: true });
    for (const channel of ['C1', 'C2']) {
      store.channel(channel, true, channel === 'C2');
      store.record(
        { channel, thread: TS, ts: TS, version: TS, author: 'U1', text: 'Discussion' },
        NOW,
      );
    }
    vi.mocked(model.complete).mockImplementation(
      async (req) =>
        ({
          threads: (
            req.input as { threads: Array<{ channel: string; thread: string }> }
          ).threads.map((s) => ({
            channel: s.channel,
            thread: s.thread,
            observations: [],
            matters: [],
          })),
        }) as never,
    );
    store.schedule('extract', 'global', NOW);
    await service.tick(NOW);
    expect(model.complete).toHaveBeenCalledTimes(2);
    for (const [req] of vi.mocked(model.complete).mock.calls)
      expect(
        new Set(
          (req.input as { threads: Array<{ channel: string }> }).threads.map((s) => s.channel),
        ).size,
      ).toBe(1);
  });

  it('checks related observation evidence and invalidates a pending nudge when that evidence changes', async () => {
    const id = await extract();
    const thread = '1792490402.000001';
    store.record(
      {
        channel: 'C1',
        thread,
        ts: thread,
        version: thread,
        author: 'U1',
        text: 'Release needs a checklist',
      },
      NOW,
    );
    const snapshot = expectDefined(store.snapshot('C1', thread));
    const evidence = snapshot.evidence.map((e) => e.id);
    store.apply(
      [snapshot],
      [
        {
          id: 'related',
          channel: 'C1',
          thread,
          kind: 'question',
          text: 'Release checklist',
          evidence,
        },
      ],
      [],
    );
    vi.mocked(slack.page).mockImplementation(
      async (channel, _oldest, _latest, _cursor, source) => ({
        messages: store.snapshot(channel, source ?? TS)?.evidence ?? [],
      }),
    );
    vi.mocked(model.complete).mockResolvedValueOnce({
      resolved: false,
      help: 'I can prepare the checklist.',
      public: false,
      evidence,
    });
    await service.tick(NOW + 60_000);
    expect(
      (
        expectDefined(vi.mocked(model.complete).mock.calls.at(-1))[0].input as {
          related: unknown[];
        }
      ).related,
    ).toHaveLength(1);
    expect(store.deliveries('pending')).toHaveLength(1);
    store.record(
      {
        channel: 'C1',
        thread,
        ts: thread,
        version: '1792490403.000001',
        author: 'U1',
        text: 'Checklist completed',
      },
      NOW + 120_000,
    );
    expect(store.matter(id)?.valid).toBe(true);
    expect(store.deliveries('pending')).toEqual([]);
  });

  it('bounds large investigation context and preserves the newest end of a message', async () => {
    store.record(
      {
        channel: 'C1',
        thread: TS,
        ts: TS,
        version: TS,
        author: 'U1',
        text: `${'Context '.repeat(3000)}release cancelled`,
      },
      NOW,
    );
    const snapshot = expectDefined(store.snapshot('C1', TS));
    const matter = {
      id: 'large',
      channel: 'C1',
      thread: TS,
      title: 'Release',
      detail: 'Friday release',
      evidence: snapshot.evidence.map((e) => e.id),
      state: 'open' as const,
      owner: 'U1',
      deadline: null,
      explicit: true,
      nextCheck: NOW,
      valid: true,
    };
    store.apply([snapshot], [], [matter]);
    store.schedule('investigate', matter.id, NOW);
    vi.mocked(model.complete).mockResolvedValueOnce({
      resolved: false,
      help: null,
      public: false,
      evidence: matter.evidence,
    });
    await service.tick(NOW);
    const input = vi.mocked(model.complete).mock.calls[0][0].input as {
      thread: { gap: string; evidence: Array<{ text: string }> };
    };
    expect(Buffer.byteLength(JSON.stringify(input))).toBeLessThan(8000);
    expect(input.thread.gap).toContain('bounded');
    expect(input.thread.evidence[0].text).toContain('release cancelled');
  });

  it('does not retain a poisoned extraction and can recover on the next attempt', async () => {
    store.record(
      { channel: 'C1', thread: TS, ts: TS, version: TS, author: 'U1', text: 'Release Friday' },
      NOW,
    );
    vi.mocked(model.complete).mockResolvedValueOnce({
      threads: [
        {
          channel: 'C1',
          thread: TS,
          observations: [{ key: 'release', text: 'Release', kind: 'commitment', evidence: [999] }],
          matters: [],
        },
      ],
    });
    store.schedule('extract', 'global', NOW);
    await service.tick(NOW);
    expect(store['rows']('SELECT id FROM extractions')).toEqual([]);
    vi.mocked(model.complete).mockResolvedValueOnce({
      threads: [{ channel: 'C1', thread: TS, observations: [], matters: [] }],
    });
    await service.tick(NOW + 5 * 60_000);
    expect(model.complete).toHaveBeenCalledTimes(2);
    expect(store.dirty()).toEqual([]);
  });

  it('retains validated extraction parts after interruption so larger threads can make progress', async () => {
    store.record(
      {
        channel: 'C1',
        thread: TS,
        ts: TS,
        version: TS,
        author: 'U1',
        text: 'Long context. '.repeat(1600),
      },
      NOW,
    );
    let calls = 0;
    vi.mocked(model.complete).mockImplementation(async (req) => {
      if (++calls === 2) {
        service.stop();
        throw new Error('interrupted');
      }
      return {
        threads: (req.input as { threads: Array<{ channel: string; thread: string }> }).threads.map(
          (s) => ({ channel: s.channel, thread: s.thread, observations: [], matters: [] }),
        ),
      } as never;
    });
    store.schedule('extract', 'global', NOW);
    await service.tick(NOW);
    expect(store['rows']('SELECT id FROM extractions')).toHaveLength(1);
    service.release();
    service = new InitiativeService(store, slack, model, service.config, () => NOW);
    await service.tick(NOW + 5 * 60_000);
    expect(store.dirty()).toEqual([]);
    expect(
      vi
        .mocked(model.complete)
        .mock.calls.filter(([r]) => (r.input as { carried: unknown[] }).carried.length === 0),
    ).toHaveLength(1);
  });

  it('carries split-thread findings forward so a later cancellation replaces an earlier commitment', async () => {
    store.record(
      {
        channel: 'C1',
        thread: TS,
        ts: TS,
        version: TS,
        author: 'U1',
        text: `Release Friday. ${'Context '.repeat(2000)}`,
      },
      NOW,
    );
    store.record(
      {
        channel: 'C1',
        thread: TS,
        ts: '1792490402.000001',
        version: '1792490402.000001',
        author: 'U1',
        text: 'Cancelled the release.',
      },
      NOW,
    );
    vi.mocked(model.complete).mockImplementation(async (req) => {
      const input = req.input as {
        threads: Array<{
          channel: string;
          thread: string;
          evidence: Array<{ id: number; text: string }>;
        }>;
        carried: unknown[];
      };
      const thread = input.threads[0];
      const cancelled = thread.evidence.find((e) => e.text.includes('Cancelled'));
      return {
        threads: [
          {
            channel: thread.channel,
            thread: thread.thread,
            observations: [],
            matters: [
              {
                key: cancelled ? 'cancelled' : 'release',
                title: 'Release',
                detail: cancelled ? 'Cancelled' : 'Friday',
                evidence: [cancelled?.id ?? thread.evidence[0].id],
                state: cancelled ? 'resolved' : 'open',
                owner: 'U1',
                deadline: null,
                explicit: true,
              },
            ],
          },
        ],
      } as never;
    });
    store.schedule('extract', 'global', NOW);
    await service.tick(NOW);
    expect(vi.mocked(model.complete).mock.calls.length).toBeGreaterThan(1);
    expect(store.threadMatters('C1', TS)).toHaveLength(1);
    expect(store.threadMatters('C1', TS)[0].state).toBe('resolved');
    expect(
      (vi.mocked(model.complete).mock.calls[1][0].input as { carried: unknown[] }).carried,
    ).toHaveLength(1);
  });

  it('detects a missed deletion from a fully paginated thread before delivery', async () => {
    const id = await investigate();
    service.config.mode = 'live';
    vi.mocked(slack.page).mockResolvedValue({ messages: [] });
    await service.deliver(NOW + 60_000);
    expect(store.matter(id)?.valid).toBe(false);
    expect(slack.send).not.toHaveBeenCalled();
  });

  it('revalidates an older parent without importing older thread history', async () => {
    const root = '100.000001';
    store.record(
      {
        channel: 'C1',
        thread: root,
        ts: root,
        version: root,
        author: 'U1',
        text: 'Old commitment',
        context: true,
      },
      NOW,
    );
    store.record(
      { channel: 'C1', thread: root, ts: TS, version: TS, author: 'U1', text: 'New reply' },
      NOW,
    );
    const snapshot = expectDefined(store.snapshot('C1', root));
    const matter = {
      id: 'old-parent',
      channel: 'C1',
      thread: root,
      title: 'Commitment',
      detail: 'Old commitment',
      evidence: snapshot.evidence.map((e) => e.id),
      state: 'open' as const,
      owner: 'U1',
      deadline: null,
      explicit: true,
      nextCheck: NOW,
      valid: true,
    };
    store.apply([snapshot], [], [matter]);
    store.enqueueDelivery({
      id: 'parent-reminder',
      recipient: matter.owner,
      channel: 'D1',
      thread: null,
      text: 'Follow up',
      matters: [matter.id],
      evidence: matter.evidence,
      digest: false,
      state: 'pending',
      ts: null,
      created: NOW,
    });
    service.config.mode = 'live';
    vi.mocked(slack.page).mockImplementation(
      async (_channel, _oldest, _latest, _cursor, thread) => ({
        messages: thread ? snapshot.evidence.filter((e) => e.ts !== root) : [],
      }),
    );
    await service.deliver(NOW + 60_000);
    expect(slack.page).toHaveBeenCalledWith('C1', root, root);
    expect(store.snapshot('C1', root)?.removed).toContainEqual(
      expect.objectContaining({ ts: root }),
    );
    expect(store.matter(matter.id)?.valid).toBe(false);
    expect(slack.send).not.toHaveBeenCalled();
  });

  it('drains cheap jobs and does not refresh inactive threads forever', async () => {
    vi.mocked(slack.page).mockImplementation(
      async (channel, _oldest, _latest, _cursor, thread) => ({
        messages: store.snapshot(channel, expectDefined(thread))?.evidence ?? [],
      }),
    );
    for (let i = 0; i < 70; i++) {
      const ts = (Number(TS) + i).toFixed(6);
      store.record(
        { channel: 'C1', thread: ts, ts, version: ts, author: 'U1', text: 'Discussion' },
        NOW,
      );
      store.schedule('thread', `C1:${ts}`, NOW, JSON.stringify({ channel: 'C1', thread: ts }));
    }
    await service.tick(NOW + 120_000);
    expect(store['rows']("SELECT target FROM jobs WHERE kind='thread'")).toHaveLength(38);
  });

  it('provides source-scoped observation recall and owner-only matter recall', async () => {
    const id = await extract();
    const metadata = (channel_id: string) =>
      ({ memory_destination: { channel_id } }) as TaskMetadata;
    expect(
      await new ObservationRecall(store, slack).search(metadata('C1'), 'release', 10),
    ).toHaveLength(1);
    expect(await new ObservationRecall(store, slack).search(metadata('C2'), 'release', 10)).toEqual(
      [],
    );
    expect(await new ObservationRecall(store, slack).read(metadata('C1'), 'matter', id)).toBe(
      'Matter unavailable.',
    );
    expect(
      await new ObservationRecall(store, slack).read(metadata('D1'), 'matter', id),
    ).toMatchObject({ matter: { id } });
  });

  it('keeps collecting and schedules work after day 14 without expiration', async () => {
    service.seed(NOW);
    service.seed(NOW + 15 * 86_400_000);
    expect(store.setting('stop')).toBeUndefined();
    expect(store.setting('pause')).toBeUndefined();
    expect(store['rows']('SELECT kind FROM jobs')).not.toHaveLength(0);
  });
});

describe('Lisbon notification scheduling', () => {
  it('honors weekdays and the daylight-saving change', () => {
    expect(notificationWindow(Date.parse('2026-10-23T08:00:00Z'))).toBe(true);
    expect(notificationWindow(Date.parse('2026-10-26T08:00:00Z'))).toBe(false);
    expect(notificationWindow(Date.parse('2026-10-26T09:00:00Z'))).toBe(true);
    expect(notificationWindow(Date.parse('2026-10-24T10:00:00Z'))).toBe(false);
    expect(nextMorning(Date.parse('2026-10-23T18:00:00Z'))).toBe(
      Date.parse('2026-10-26T09:00:00Z'),
    );
  });
});

it('reconsiders an unsent nudge after a temporary ordinary task leaves the discussion', async () => {
  await investigate();
  service.config.mode = 'live';
  vi.mocked(slack.active).mockReturnValue(true);
  await service.deliver(NOW + 60_000);
  expect(store.deliveries('cancelled')).toHaveLength(1);
  expect(slack.send).not.toHaveBeenCalled();
  vi.mocked(slack.active).mockReturnValue(false);
  vi.mocked(model.complete).mockClear();
  vi.mocked(model.complete).mockResolvedValue({
    resolved: false,
    help: 'I can prepare the release checklist.',
    public: false,
    evidence: store.matters()[0].evidence,
  });
  await service.tick(NOW + 3_660_000);
  expect(model.complete).toHaveBeenCalledTimes(1);
  expect(slack.send).toHaveBeenCalledTimes(1);
});

it.each(['sent', 'uncertain'] as const)(
  'keeps %s nudge evidence and cached duplicate suppression across cancellation attempts',
  async (state) => {
    await investigate();
    service.config.mode = 'live';
    if (state === 'uncertain') vi.mocked(slack.send).mockResolvedValueOnce(undefined);
    await service.deliver(NOW + 60_000);
    const delivery = store.deliveries(state)[0];
    expect(delivery).toBeDefined();
    store.attention.cancelDelivery(delivery.id);
    expect(store.delivery(delivery.id)?.state).toBe(state);
    vi.mocked(model.complete).mockClear();
    await service.tick(NOW + 3_660_000);
    expect(model.complete).not.toHaveBeenCalled();
    expect(slack.send).toHaveBeenCalledTimes(1);
  },
);

describe('Slack channel checks', () => {
  const inspections = (recipient?: string) =>
    vi.mocked(slack.inspect).mock.calls.filter(([, r]) => r === recipient).length;
  const allowed = () => store.attention.channelProgress('C1')?.allowed;
  const message = {
    channel: 'C1',
    thread: TS,
    ts: TS,
    version: TS,
    author: 'U1',
    text: 'Read after conversion',
  };

  it('checks once per page when refreshing or collecting an allowed channel', async () => {
    store.record(message, NOW);
    expect(await service.refreshEvidence({ channel: 'C1', thread: TS })).not.toBeNull();
    expect(slack.inspect).toHaveBeenCalledTimes(1);
    vi.mocked(slack.inspect).mockClear();
    await new SourceCollector(store, slack).collect('C1', NOW, new AbortController().signal);
    expect(slack.inspect).toHaveBeenCalledTimes(1);
  });

  it('records nothing from a read whose following check denies access', async () => {
    vi.mocked(slack.page).mockResolvedValue({ messages: [message] });
    vi.mocked(slack.inspect).mockResolvedValue(null);
    expect(await service.refreshEvidence({ channel: 'C1', thread: TS })).toBeNull();
    store.channel('C1', true, false);
    vi.mocked(slack.inspect).mockRejectedValue(new Error('Slack unavailable'));
    await expect(service.refreshEvidence({ channel: 'C1', thread: TS })).rejects.toThrow(
      'Access unavailable for C1',
    );
    expect(allowed()).toBe(1);
    vi.mocked(slack.inspect).mockResolvedValue(null);
    vi.mocked(slack.page).mockResolvedValue({ messages: [message], cursor: 'next' });
    const progress = () => {
      const { checkpoint, cursor } = expectDefined(store.attention.channelProgress('C1'));
      return { checkpoint, cursor };
    };
    const before = progress();
    expect(
      await new SourceCollector(store, slack).collect('C1', NOW, new AbortController().signal),
    ).toBe(NOW + 3_600_000);
    expect(progress()).toEqual(before);
    expect(allowed()).toBe(0);
    expect(store['rows']('SELECT id FROM revisions')).toEqual([]);
  });

  it('records access loss after a failed read and propagates the failure otherwise', async () => {
    vi.mocked(slack.page).mockRejectedValue(new Error('not_in_channel'));
    await expect(service.refreshEvidence({ channel: 'C1', thread: TS })).rejects.toThrow(
      'not_in_channel',
    );
    expect(allowed()).toBe(1);
    vi.mocked(slack.inspect).mockResolvedValue(null);
    expect(await service.refreshEvidence({ channel: 'C1', thread: TS })).toBeNull();
    expect(allowed()).toBe(0);
  });

  it('records access loss after a failed collection read and propagates the failure otherwise', async () => {
    const collector = new SourceCollector(store, slack);
    vi.mocked(slack.page).mockRejectedValue(new Error('not_in_channel'));
    await expect(collector.collect('C1', NOW, new AbortController().signal)).rejects.toThrow(
      'not_in_channel',
    );
    expect(allowed()).toBe(1);
    vi.mocked(slack.inspect).mockResolvedValue(null);
    expect(await collector.collect('C1', NOW, new AbortController().signal)).toBe(NOW + 3_600_000);
    expect(allowed()).toBe(0);
  });

  const rateLimited = () =>
    Object.assign(new Error('A rate limit was exceeded'), {
      code: 'slack_webapi_rate_limited_error',
      retryAfter: 30,
    });

  it('keeps an allowed channel unchanged when its lookup gets no answer', async () => {
    await investigate();
    expect(store.deliveries('pending')).toHaveLength(1);
    const channelState = () => ({
      channels: store['rows']('SELECT id, allowed, shared, gap FROM channels'),
      gaps: store['rows']('SELECT * FROM coverage_gaps'),
      threads: store['rows']('SELECT channel, thread, generation FROM threads'),
      observations: store['rows']('SELECT id, valid FROM observations'),
      matters: store['rows']('SELECT id, valid FROM matters'),
      deliveries: store['rows']('SELECT id, state FROM deliveries'),
    });
    const before = channelState();
    vi.mocked(slack.inspect).mockRejectedValue(rateLimited());
    expect(await new SourceAccess(store, slack).evaluate('C1')).toBe('unavailable');
    expect(channelState()).toEqual(before);
  });

  it('keeps a channel that is not allowed out of use when its lookup gets no answer', async () => {
    store.channel('C1', false, false);
    vi.mocked(slack.inspect).mockRejectedValue(rateLimited());
    expect(await new SourceAccess(store, slack).evaluate('C1')).toBe('unavailable');
    expect(allowed()).toBe(0);
  });

  it('defers a dirty thread for an hour while its access lookup gets no answer', async () => {
    store.record(message, NOW);
    vi.mocked(slack.inspect).mockRejectedValue(rateLimited());
    store.schedule('extract', 'global', NOW);
    await service.tick(NOW);
    expect(model.complete).not.toHaveBeenCalled();
    expect(store.dirty(16, NOW + 30 * 60_000)).toEqual([]);
    expect(store.dirty(16, NOW + 3_600_000).map((s) => s.thread)).toEqual([TS]);
  });

  it('retries an investigation in an hour while its access lookup gets no answer', async () => {
    const id = await extract();
    vi.mocked(slack.inspect).mockRejectedValue(rateLimited());
    await service.tick(NOW + 60_000);
    expect(store.explain(id).decisions[0]).toMatchObject({
      code: 'source_unavailable',
      nextDue: NOW + 60_000 + 3_600_000,
    });
  });

  it('holds a draft whose recipient check gets no answer and sends it later', async () => {
    await investigate();
    service.config.mode = 'live';
    const [draft] = store.deliveries('pending');
    vi.mocked(slack.inspect).mockImplementation(async (_channel, recipient) => {
      if (recipient) throw rateLimited();
      return { shared: false, recipientCanRead: true };
    });
    await service.deliver(NOW + 60_000);
    expect(slack.send).not.toHaveBeenCalled();
    expect(store.delivery(draft.id)?.state).toBe('pending');
    vi.mocked(slack.inspect).mockResolvedValue({ shared: false, recipientCanRead: true });
    await service.deliver(NOW + 120_000);
    expect(store.delivery(draft.id)?.state).toBe('sent');
  });

  it('holds a draft whose source lookup gets no answer and delivers the others', async () => {
    store.channel('C2', true, false);
    for (const channel of ['C1', 'C2'])
      store.record(
        { channel, thread: TS, ts: TS, version: TS, author: 'U1', text: 'I will release Friday' },
        NOW,
      );
    vi.mocked(slack.inspect).mockResolvedValue({ shared: false, recipientCanRead: true });
    vi.mocked(slack.page).mockImplementation(async (channel) => ({
      messages: store.snapshot(channel, TS)?.evidence ?? [],
    }));
    vi.mocked(model.complete).mockImplementation(async (request) => {
      const input = request.input as {
        threads?: Array<{ channel: string; thread: string; evidence: Array<{ id: number }> }>;
        matter?: { evidence: number[] };
      };
      if (!input.threads)
        return {
          resolved: false,
          help: 'I can prepare the release checklist.',
          public: false,
          evidence: input.matter?.evidence ?? [],
        };
      return {
        threads: input.threads.map((thread) => {
          const evidence = thread.evidence.map((e) => e.id);
          return {
            channel: thread.channel,
            thread: thread.thread,
            observations: [],
            matters: [
              {
                key: 'release',
                title: `Release ${thread.channel}`,
                detail: 'Release Friday',
                evidence,
                state: 'open',
                owner: 'U1',
                deadline: { date: '2026-10-20', time: '11:01', timeZone: 'Europe/Lisbon' },
                explicit: true,
              },
            ],
          };
        }),
      } as never;
    });
    store.schedule('extract', 'global', NOW);
    await service.tick(NOW);
    service.config.mode = 'live';
    const drafts = store.deliveries('pending');
    expect(drafts).toHaveLength(2);
    vi.mocked(slack.inspect).mockImplementation(async (channel) => {
      if (channel === 'C1') throw rateLimited();
      return { shared: false, recipientCanRead: true };
    });
    await service.deliver(NOW + 120_000);
    const states = Object.fromEntries(
      drafts.map((d) => [store.matter(d.matters[0])?.channel ?? '', store.delivery(d.id)?.state]),
    );
    expect(states).toEqual({ C1: 'pending', C2: 'sent' });
    expect(allowed()).toBe(1);
  });

  it('cancels a draft whose matter is no longer valid even when a later lookup gets no answer', async () => {
    const id = await extract();
    const thread = '1792490402.000001';
    store.record(
      {
        channel: 'C1',
        thread,
        ts: thread,
        version: thread,
        author: 'U1',
        text: 'Release needs a checklist',
      },
      NOW,
    );
    const snapshot = expectDefined(store.snapshot('C1', thread));
    const evidence = snapshot.evidence.map((e) => e.id);
    store.apply(
      [snapshot],
      [
        {
          id: 'related',
          channel: 'C1',
          thread,
          kind: 'question',
          text: 'Release checklist',
          evidence,
        },
      ],
      [],
    );
    vi.mocked(slack.page).mockImplementation(
      async (channel, _oldest, _latest, _cursor, source) => ({
        messages: store.snapshot(channel, source ?? TS)?.evidence ?? [],
      }),
    );
    vi.mocked(model.complete).mockResolvedValueOnce({
      resolved: false,
      help: 'I can prepare the checklist.',
      public: false,
      evidence,
    });
    await service.tick(NOW + 60_000);
    service.config.mode = 'live';
    const [draft] = store.deliveries('pending');
    store['run']('UPDATE matters SET valid=0 WHERE id=?', id);
    vi.mocked(slack.inspect).mockImplementation(async (_channel, recipient) => {
      if (recipient) throw rateLimited();
      return { shared: false, recipientCanRead: true };
    });
    await service.deliver(NOW + 120_000);
    expect(slack.send).not.toHaveBeenCalled();
    expect(store.delivery(draft.id)?.state).toBe('cancelled');
  });

  it('checks the owner once for a suggestion and its private recipient', async () => {
    const id = await extract();
    const evidence = expectDefined(store.matter(id)).evidence;
    service.config.repositories = ['owner/repo'];
    vi.mocked(model.complete).mockResolvedValueOnce({
      resolved: false,
      help: 'I can prepare the release checklist.',
      public: false,
      evidence,
      suggestion: { repository: 'owner/repo', outcome: 'Prepare the checklist', evidence },
    });
    vi.mocked(slack.inspect).mockClear();
    await service.tick(NOW + 60_000, true);
    expect(store.listProposals()).toHaveLength(1);
    expect(store.deliveries('pending')).toMatchObject([{ recipient: 'U1' }]);
    expect(inspections('U1')).toBe(1);
  });

  it('checks each channel and owner once per digest', async () => {
    const id = await extract();
    const matter = expectDefined(store.matter(id));
    store.apply(
      [expectDefined(store.snapshot('C1', TS))],
      [],
      [matter, { ...matter, id: `${id}-second`, title: 'Second' }],
    );
    vi.mocked(slack.inspect).mockClear();
    store.schedule('digest', 'global', NOW);
    await service.tick(NOW, true);
    expect(store.deliveries('pending').find((d) => d.digest)?.matters).toHaveLength(2);
    expect(inspections('U1')).toBe(1);
  });

  it('still checks the source channel before sending a delivery', async () => {
    await investigate();
    service.config.mode = 'live';
    vi.mocked(slack.inspect).mockClear();
    await service.deliver(NOW + 60_000);
    expect(slack.send).toHaveBeenCalledTimes(1);
    const checked = vi.mocked(slack.inspect).mock.calls.findIndex(([, r]) => r === undefined);
    expect(checked).toBeGreaterThanOrEqual(0);
    expect(vi.mocked(slack.inspect).mock.invocationCallOrder[checked]).toBeLessThan(
      vi.mocked(slack.send).mock.invocationCallOrder[0],
    );
  });
});

describe('thread reads after events', () => {
  const threadJobs = () => store['rows']("SELECT target FROM jobs WHERE kind='thread'");
  const at = (ts: string, thread = ts, author = 'U1') => ({
    channel: 'C1',
    thread,
    ts,
    version: ts,
    author,
    text: `Message ${ts}`,
  });
  const reply = (Number(TS) + 1).toFixed(6);

  it('reads nothing for top-level messages, own replies and replies to a known parent', async () => {
    await service.capture(at(TS), NOW);
    await service.capture(at(reply, TS), NOW);
    await service.capture({ ...at((Number(TS) + 3).toFixed(6), '1792490300.000001'), own: true });
    expect(store['rows']('SELECT id FROM revisions')).toHaveLength(3);
    expect(threadJobs()).toEqual([]);
    expect(store.dirty().map((s) => s.thread)).toContain(TS);
    expect(slack.page).not.toHaveBeenCalled();
  });

  it.each([
    ['newer', TS, 1],
    ['older', '1792490300.000001', 2],
  ])('reads the thread once to record an unknown %s parent', async (_age, parent, reads) => {
    const second = (Number(TS) + 2).toFixed(6);
    await service.capture(at(reply, parent), NOW);
    await service.capture(at(second, parent), NOW);
    expect(threadJobs()).toEqual([{ target: `C1:${parent}` }]);
    expect(slack.page).not.toHaveBeenCalled();
    vi.mocked(slack.page).mockResolvedValue({
      messages: [at(parent), at(reply, parent), at(second, parent)],
    });
    await service.tick(NOW, true);
    expect(slack.page).toHaveBeenCalledTimes(reads);
    expect(store['rows']('SELECT id FROM revisions WHERE ts=?', parent)).toHaveLength(1);
  });

  it('schedules a thread read only for messages the sweep newly records', async () => {
    const missed = (Number(TS) + 2).toFixed(6);
    await service.capture(at(TS), NOW);
    vi.mocked(slack.page).mockResolvedValue({ messages: [at(TS), at(missed)] });
    await new SourceCollector(store, slack).collect('C1', NOW, new AbortController().signal);
    expect(threadJobs()).toEqual([{ target: `C1:${missed}` }]);
  });
});
