// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRecordLookup, recordReferences } from '../records.js';

const teams = new Set(['PRO', 'OPS']);
const both = { github: true, linearTeams: teams };
const none = new Set<string>();
const signal = new AbortController().signal;

function linearFetch(issues: () => Response) {
  return vi.fn(async (_url: string, init: RequestInit) =>
    String(init.body).includes('teams')
      ? Response.json({ data: { teams: { nodes: [{ key: 'PRO' }] } } })
      : issues(),
  );
}

function issueQueries(fetchMock: ReturnType<typeof linearFetch>) {
  return fetchMock.mock.calls.filter(([, init]) => !String(init.body).includes('teams'));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('recordReferences', () => {
  it('finds pull request URLs and Linear keys in source order', () => {
    const text =
      'Fix <https://github.com/acme/api/pull/12|PR 12> for https://linear.app/acme/issue/PRO-1600/fix-it and OPS-7';
    expect(recordReferences(text, both)).toEqual([
      { kind: 'pull_request', ref: 'acme/api#12', repo: 'acme/api', number: 12 },
      { kind: 'linear_issue', ref: 'PRO-1600' },
      { kind: 'linear_issue', ref: 'OPS-7' },
    ]);
  });

  it('ignores bare keys unless Linear is configured and PR numbers without a URL', () => {
    const text = 'PRO-1600 is PR #2533, see https://github.com/acme/api/pull/12';
    expect(recordReferences(text, { github: true, linearTeams: none })).toEqual([
      { kind: 'pull_request', ref: 'acme/api#12', repo: 'acme/api', number: 12 },
    ]);
    expect(recordReferences(text, { github: false, linearTeams: none })).toEqual([]);
  });

  it('takes only keys of known Linear teams, so Sentry short IDs do not use up the cap', () => {
    const text = 'REVEAL-BOT-123 POST-BOOSTING-40 UTF-8 SHA-256 BOT-7 and PRO-1600';
    expect(recordReferences(text, both)).toEqual([{ kind: 'linear_issue', ref: 'PRO-1600' }]);
  });

  it('de-duplicates and keeps at most five references', () => {
    expect(recordReferences('PRO-1 PRO-1 https://linear.app/acme/issue/PRO-1', both)).toHaveLength(
      1,
    );
    const many = Array.from({ length: 8 }, (_, i) => `PRO-${i + 1}`).join(' ');
    expect(recordReferences(many, both).map((r) => r.ref)).toEqual([
      'PRO-1',
      'PRO-2',
      'PRO-3',
      'PRO-4',
      'PRO-5',
    ]);
  });
});

describe('createRecordLookup', () => {
  it('is absent when neither GitHub nor Linear is configured', () => {
    expect(createRecordLookup({ github: null })).toBeUndefined();
  });

  it('drops a pull request whose lookup fails and keeps the others', async () => {
    const getPRLifecycle = vi.fn(async (repo: string, number: number) => {
      if (number === 2) throw new Error('Not Found');
      return { state: 'merged' as const, at: `${repo}-${number}` };
    });
    const lookup = createRecordLookup({ github: { getPRLifecycle } });
    const facts = await lookup?.(
      ['https://github.com/a/b/pull/1 https://github.com/a/b/pull/2'],
      signal,
    );
    expect(facts).toEqual([{ ref: 'a/b#1', kind: 'pull_request', state: 'merged', at: 'a/b-1' }]);
  });

  it('reads Linear issues in one request and drops the ones it cannot find', async () => {
    const fetchMock = linearFetch(() =>
      Response.json({
        data: {
          r0: {
            identifier: 'PRO-1600',
            state: { name: 'Done', type: 'completed' },
            completedAt: '2026-12-09T10:00:00.000Z',
            canceledAt: null,
          },
          r1: null,
        },
        errors: [{ message: 'Entity not found' }],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const lookup = createRecordLookup({ github: null, linearApiKey: 'lin_key' });
    const facts = await lookup?.(['PRO-1600 and PRO-9999'], signal);
    expect(facts).toEqual([
      {
        ref: 'PRO-1600',
        kind: 'linear_issue',
        state: 'Done (completed)',
        at: '2026-12-09T10:00:00.000Z',
      },
    ]);
    expect(issueQueries(fetchMock)).toHaveLength(1);
    expect(issueQueries(fetchMock)[0]?.[1].headers).toMatchObject({ Authorization: 'lin_key' });
  });

  it('returns no Linear facts when the request fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('nope', { status: 500 })),
    );
    const lookup = createRecordLookup({ github: null, linearApiKey: 'lin_key' });
    expect(await lookup?.(['PRO-1'], signal)).toEqual([]);
  });

  it('does not query issues when no issue is cited', async () => {
    const fetchMock = linearFetch(() => Response.json({ data: {} }));
    vi.stubGlobal('fetch', fetchMock);
    const lookup = createRecordLookup({ github: null, linearApiKey: 'lin_key' });
    expect(await lookup?.(['nothing to see, REVEAL-BOT-123'], signal)).toEqual([]);
    expect(issueQueries(fetchMock)).toHaveLength(0);
  });

  it('reads the team list once and retries it after a failure', async () => {
    let teamCalls = 0;
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      if (!String(init.body).includes('teams')) return Response.json({ data: {} });
      teamCalls += 1;
      return teamCalls === 1
        ? new Response('nope', { status: 500 })
        : Response.json({ data: { teams: { nodes: [{ key: 'PRO' }] } } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const lookup = createRecordLookup({ github: null, linearApiKey: 'lin_key' });
    await lookup?.(['PRO-1'], signal);
    await lookup?.(['PRO-1'], signal);
    await lookup?.(['PRO-1'], signal);
    expect(teamCalls).toBe(2);
  });

  it('propagates an abort instead of dropping the fact', async () => {
    const controller = new AbortController();
    const getPRLifecycle = vi.fn(async () => {
      controller.abort();
      throw new Error('aborted');
    });
    const lookup = createRecordLookup({ github: { getPRLifecycle } });
    await expect(
      lookup?.(['https://github.com/a/b/pull/1'], controller.signal),
    ).rejects.toBeDefined();
  });
});
