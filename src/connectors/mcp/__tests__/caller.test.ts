/**
 * resolveCaller runs against the real Slack client module with a faked
 * WebClient, so eligibility goes through the actual isInternalMemoryUser.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { SlackRuntime } from '../../slack/runtime.js';

const slackApi = {
  auth: { test: vi.fn() },
  users: { lookupByEmail: vi.fn(), info: vi.fn() },
  conversations: { open: vi.fn() },
};

vi.mock('@slack/web-api', () => ({
  WebClient: vi.fn(function (this: unknown) {
    return slackApi;
  }),
}));
vi.mock('../../../system/logger.js', () => ({
  logger: { slack: vi.fn(), warn: vi.fn(), system: vi.fn(), error: vi.fn(), plain: vi.fn() },
}));

type CallerModule = typeof import('../caller.js');
let resolveCaller: CallerModule['resolveCaller'];
let readServiceCallers: CallerModule['readServiceCallers'];
let logger: (typeof import('../../../system/logger.js'))['logger'];
let slack: SlackRuntime;

function slackUser(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'UADA',
    name: 'ada',
    real_name: 'Ada Lovelace',
    team_id: 'THOME',
    profile: { email: 'ada@acme.com' },
    is_restricted: false,
    is_ultra_restricted: false,
    is_bot: false,
    is_app_user: false,
    ...over,
  };
}

function slackApiError(code: string): Error {
  return Object.assign(new Error(`An API error occurred: ${code}`), { data: { error: code } });
}

async function initClient(homeTeamId: string | undefined, key?: string): Promise<SlackRuntime> {
  slackApi.auth.test.mockResolvedValue({
    user_id: 'UBOT',
    bot_id: 'BBOT',
    team_id: homeTeamId,
    url: 'https://acme.slack.com',
  });
  const client = await import('../../slack/client.js');
  return client.initSlackClient('xoxb-test', key ? { key } : undefined);
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.resetModules();
  slackApi.users.lookupByEmail.mockResolvedValue({ ok: true, user: { id: 'UADA' } });
  slackApi.users.info.mockResolvedValue({ ok: true, user: slackUser() });
  slackApi.conversations.open.mockResolvedValue({ ok: true, channel: { id: 'DADA' } });
  slack = await initClient('THOME');
  ({ resolveCaller, readServiceCallers } = await import('../caller.js'));
  ({ logger } = await import('../../../system/logger.js'));
});

describe('resolveCaller', () => {
  it('resolves a full member to their DM with Archie', async () => {
    await expect(resolveCaller(slack, 'ada@acme.com')).resolves.toEqual({
      kind: 'member',
      slackUserId: 'UADA',
      displayName: 'Ada Lovelace',
      dmChannelId: 'DADA',
    });
    expect(slackApi.users.lookupByEmail).toHaveBeenCalledWith({ email: 'ada@acme.com' });
    expect(slackApi.users.info).toHaveBeenCalledWith({ user: 'UADA' });
    expect(slackApi.conversations.open).toHaveBeenCalledWith({ users: 'UADA' });
  });

  it.each([
    ['a guest', { is_restricted: true }],
    ['a single-channel guest', { is_ultra_restricted: true }],
    ['a member of another workspace', { team_id: 'TOTHER' }],
    ['a bot', { is_bot: true }],
    ['an app user', { is_app_user: true }],
    ['a user without eligibility flags', { is_restricted: undefined }],
  ])('refuses %s without opening a DM', async (_label, over) => {
    slackApi.users.info.mockResolvedValue({ ok: true, user: slackUser(over) });

    await expect(resolveCaller(slack, 'ada@acme.com')).resolves.toBeNull();
    expect(slackApi.conversations.open).not.toHaveBeenCalled();
  });

  it('refuses an unknown email', async () => {
    slackApi.users.lookupByEmail.mockRejectedValue(slackApiError('users_not_found'));

    await expect(resolveCaller(slack, 'nobody@acme.com')).resolves.toBeNull();
    expect(slackApi.conversations.open).not.toHaveBeenCalled();
  });

  it('fails rather than refuses when the lookup fails', async () => {
    slackApi.users.lookupByEmail.mockRejectedValueOnce(slackApiError('ratelimited'));

    await expect(resolveCaller(slack, 'ada@acme.com')).rejects.toThrow(/ratelimited/);
    expect(slackApi.conversations.open).not.toHaveBeenCalled();
    await resolveCaller(slack, 'ada@acme.com');
    expect(slackApi.users.lookupByEmail).toHaveBeenCalledTimes(2);
  });

  it('fails rather than refuses when the member details cannot be read', async () => {
    slackApi.users.info.mockRejectedValueOnce(slackApiError('ratelimited'));

    await expect(resolveCaller(slack, 'ada@acme.com')).rejects.toThrow(/ratelimited/);
    expect(slackApi.conversations.open).not.toHaveBeenCalled();
    await resolveCaller(slack, 'ada@acme.com');
    expect(slackApi.users.info).toHaveBeenCalledTimes(2);
  });

  it('refuses everyone when the home workspace is unknown', async () => {
    vi.resetModules();
    slack = await initClient(undefined);
    ({ resolveCaller } = await import('../caller.js'));

    await expect(resolveCaller(slack, 'ada@acme.com')).resolves.toBeNull();
    expect(slackApi.conversations.open).not.toHaveBeenCalled();
  });

  it('fails rather than refuses when the DM cannot be opened', async () => {
    slackApi.conversations.open.mockResolvedValue({ ok: true });

    await expect(resolveCaller(slack, 'ada@acme.com')).rejects.toThrow(/DM channel/);
  });
});

describe('resolveCaller reuse', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reuses a resolved caller without asking Slack again', async () => {
    const first = await resolveCaller(slack, 'ada@acme.com');
    const second = await resolveCaller(slack, 'ada@acme.com');

    expect(second).toEqual(first);
    expect(slackApi.users.lookupByEmail).toHaveBeenCalledTimes(1);
    expect(slackApi.users.info).toHaveBeenCalledTimes(1);
    expect(slackApi.conversations.open).toHaveBeenCalledTimes(1);
  });

  it('ignores email case and surrounding spaces', async () => {
    await resolveCaller(slack, 'ada@acme.com');
    await resolveCaller(slack, ' Ada@ACME.com ');

    expect(slackApi.users.lookupByEmail).toHaveBeenCalledTimes(1);
    expect(slackApi.users.info).toHaveBeenCalledTimes(1);
  });

  it('asks Slack again once the window has passed', async () => {
    vi.useFakeTimers();
    await resolveCaller(slack, 'ada@acme.com');
    vi.advanceTimersByTime(60_000);
    await resolveCaller(slack, 'ada@acme.com');

    expect(slackApi.users.lookupByEmail).toHaveBeenCalledTimes(2);
    expect(slackApi.users.info).toHaveBeenCalledTimes(2);
    expect(slackApi.conversations.open).toHaveBeenCalledTimes(2);
  });

  it('does not remember a refusal', async () => {
    slackApi.users.info.mockResolvedValueOnce({
      ok: true,
      user: slackUser({ is_restricted: true }),
    });

    await expect(resolveCaller(slack, 'ada@acme.com')).resolves.toBeNull();
    await expect(resolveCaller(slack, 'ada@acme.com')).resolves.toMatchObject({
      slackUserId: 'UADA',
    });
  });

  it("keeps each app's callers apart", async () => {
    const eng = await initClient('THOME', 'eng');
    await resolveCaller(slack, 'ada@acme.com');
    await resolveCaller(eng, 'ada@acme.com');
    await resolveCaller(eng, 'ada@acme.com');

    expect(slackApi.users.lookupByEmail).toHaveBeenCalledTimes(2);
    expect(slackApi.conversations.open).toHaveBeenCalledTimes(2);
  });

  it('does not remember a DM that could not be opened', async () => {
    slackApi.conversations.open.mockResolvedValueOnce({ ok: true });

    await expect(resolveCaller(slack, 'ada@acme.com')).rejects.toThrow(/DM channel/);
    await expect(resolveCaller(slack, 'ada@acme.com')).resolves.toMatchObject({
      dmChannelId: 'DADA',
    });
  });
});

const CLIENT_ID = 'e367826f93b8d71185e03fe518aff3b4.access';

describe('readServiceCallers', () => {
  it('reads each registered service by its client ID', () => {
    const registry = readServiceCallers(
      JSON.stringify({
        [CLIENT_ID]: { name: 'data-agent', channel: 'C0123ABCD' },
        'f00.access': { name: 'ops-agent', channel: 'G0456EFGH' },
      }),
    );

    expect([...registry]).toEqual([
      [
        CLIENT_ID,
        { kind: 'service', clientId: CLIENT_ID, name: 'data-agent', channelId: 'C0123ABCD' },
      ],
      [
        'f00.access',
        { kind: 'service', clientId: 'f00.access', name: 'ops-agent', channelId: 'G0456EFGH' },
      ],
    ]);
    expect(logger.error).not.toHaveBeenCalled();
    expect(slackApi.users.lookupByEmail).not.toHaveBeenCalled();
  });

  it('stores a client ID without surrounding spaces', () => {
    const registry = readServiceCallers(
      JSON.stringify({ [` ${CLIENT_ID} `]: { name: 'data-agent', channel: 'C0123ABCD' } }),
    );

    expect(registry.get(CLIENT_ID)).toMatchObject({ clientId: CLIENT_ID });
  });

  it.each([undefined, '', '  '])('registers no service when the setting is %o', (raw) => {
    expect(readServiceCallers(raw).size).toBe(0);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it.each([
    ['invalid JSON', '{"secret-looking": '],
    ['an invalid entry', JSON.stringify({ 'secret-looking': { name: 'x', channel: 'D1' } })],
  ])('registers no service and logs once, without the setting, for %s', (_label, raw) => {
    expect(readServiceCallers(raw).size).toBe(0);
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls[0])).not.toContain('secret-looking');
  });

  it.each([
    ['a DM', { name: 'data-agent', channel: 'D0123ABCD' }],
    ['a user ID', { name: 'data-agent', channel: 'U0123ABCD' }],
    ['an empty name', { name: ' ', channel: 'C0123ABCD' }],
    ['no channel', { name: 'data-agent' }],
  ])('registers no service when an entry has %s', (_label, entry) => {
    const raw = JSON.stringify({
      'ok.access': { name: 'ops-agent', channel: 'C0456EFGH' },
      [CLIENT_ID]: entry,
    });

    expect(readServiceCallers(raw).size).toBe(0);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it('registers no service when the setting is not an object', () => {
    expect(readServiceCallers('[]').size).toBe(0);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });
});
