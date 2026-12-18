import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFailFastSlackClient, initSlackClient } from '../client.js';
import type { SlackRuntime } from '../runtime.js';

vi.mock('../../../system/logger.js', () => ({
  logger: { slack: vi.fn(), warn: vi.fn(), system: vi.fn() },
}));

const fetchMock = vi.fn<typeof fetch>();
let slack: SlackRuntime;
const rateLimited = () => new Response('', { status: 429, headers: { 'retry-after': '3600' } });
const callsTo = (method: string) =>
  fetchMock.mock.calls.filter(([url]) => String(url).endsWith(`/${method}`)).length;
const settled = (call: Promise<unknown>) =>
  call.then(
    () => 'settled',
    () => 'settled',
  );
const view = {
  type: 'modal' as const,
  title: { type: 'plain_text' as const, text: 'Settings' },
  blocks: [],
};

beforeEach(async () => {
  vi.useFakeTimers();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockResolvedValueOnce(Response.json({ ok: true, user_id: 'UBOT', team_id: 'T1' }));
  slack = await initSlackClient('xoxb-test');
  fetchMock.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('fail-fast Slack client with the real WebClient', () => {
  it('applies the given timeout', async () => {
    const deadline = vi.spyOn(AbortSignal, 'timeout');
    fetchMock.mockResolvedValue(Response.json({ ok: true }));
    await createFailFastSlackClient(slack, 3000).views.open({ trigger_id: 'T', view });
    expect(deadline).toHaveBeenCalledWith(3000);
  });

  it('rejects a rate limit after one request without retrying', async () => {
    fetchMock.mockResolvedValue(rateLimited());
    await expect(
      createFailFastSlackClient(slack, 3000).views.open({ trigger_id: 'T', view }),
    ).rejects.toMatchObject({ code: 'slack_webapi_rate_limited_error' });
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not retry a failed request', async () => {
    fetchMock.mockResolvedValue(new Response('Unavailable', { status: 503 }));
    const opening = createFailFastSlackClient(slack, 3000)
      .views.open({ trigger_id: 'T', view })
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(3_600_000);
    await expect(opening).resolves.toMatchObject({ statusCode: 503 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('opens a window while the shared client waits out a rate limit on another method', async () => {
    fetchMock.mockImplementation(async (url) =>
      String(url).endsWith('/conversations.history') ? rateLimited() : Response.json({ ok: true }),
    );
    const history = settled(slack.client.conversations.history({ channel: 'C1' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(callsTo('conversations.history')).toBe(1);

    const sharedOpen = settled(slack.client.views.open({ trigger_id: 'T0', view }));
    await expect(
      createFailFastSlackClient(slack, 3000).views.open({ trigger_id: 'T1', view }),
    ).resolves.toMatchObject({ ok: true });

    await vi.advanceTimersByTimeAsync(1000);
    await expect(Promise.race([history, sharedOpen, Promise.resolve('pending')])).resolves.toBe(
      'pending',
    );
    expect(callsTo('views.open')).toBe(1);
  });
});
