/**
 * resolveCaller runs against the real Slack client module with a faked
 * WebClient, so eligibility goes through the actual isInternalMemoryUser.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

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

async function initClient(homeTeamId: string | undefined): Promise<void> {
  slackApi.auth.test.mockResolvedValue({
    user_id: 'UBOT',
    bot_id: 'BBOT',
    team_id: homeTeamId,
    url: 'https://acme.slack.com',
  });
  const client = await import('../../slack/client.js');
  await client.initSlackClient('xoxb-test');
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.resetModules();
  slackApi.users.lookupByEmail.mockResolvedValue({ ok: true, user: { id: 'UADA' } });
  slackApi.users.info.mockResolvedValue({ ok: true, user: slackUser() });
  slackApi.conversations.open.mockResolvedValue({ ok: true, channel: { id: 'DADA' } });
  await initClient('THOME');
  ({ resolveCaller } = await import('../caller.js'));
});

describe('resolveCaller', () => {
  it('resolves a full member to their DM with Archie', async () => {
    await expect(resolveCaller('ada@acme.com')).resolves.toEqual({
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

    await expect(resolveCaller('ada@acme.com')).resolves.toBeNull();
    expect(slackApi.conversations.open).not.toHaveBeenCalled();
  });

  it('refuses an unknown email', async () => {
    slackApi.users.lookupByEmail.mockRejectedValue(slackApiError('users_not_found'));

    await expect(resolveCaller('nobody@acme.com')).resolves.toBeNull();
    expect(slackApi.conversations.open).not.toHaveBeenCalled();
  });

  it('fails rather than refuses when the lookup fails', async () => {
    slackApi.users.lookupByEmail.mockRejectedValueOnce(slackApiError('ratelimited'));

    await expect(resolveCaller('ada@acme.com')).rejects.toThrow(/ratelimited/);
    expect(slackApi.conversations.open).not.toHaveBeenCalled();
    await resolveCaller('ada@acme.com');
    expect(slackApi.users.lookupByEmail).toHaveBeenCalledTimes(2);
  });

  it('fails rather than refuses when the member details cannot be read', async () => {
    slackApi.users.info.mockRejectedValueOnce(slackApiError('ratelimited'));

    await expect(resolveCaller('ada@acme.com')).rejects.toThrow(/ratelimited/);
    expect(slackApi.conversations.open).not.toHaveBeenCalled();
    await resolveCaller('ada@acme.com');
    expect(slackApi.users.info).toHaveBeenCalledTimes(2);
  });

  it('refuses everyone when the home workspace is unknown', async () => {
    vi.resetModules();
    await initClient(undefined);
    ({ resolveCaller } = await import('../caller.js'));

    await expect(resolveCaller('ada@acme.com')).resolves.toBeNull();
    expect(slackApi.conversations.open).not.toHaveBeenCalled();
  });

  it('fails rather than refuses when the DM cannot be opened', async () => {
    slackApi.conversations.open.mockResolvedValue({ ok: true });

    await expect(resolveCaller('ada@acme.com')).rejects.toThrow(/DM channel/);
  });
});

describe('resolveCaller reuse', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reuses a resolved caller without asking Slack again', async () => {
    const first = await resolveCaller('ada@acme.com');
    const second = await resolveCaller('ada@acme.com');

    expect(second).toEqual(first);
    expect(slackApi.users.lookupByEmail).toHaveBeenCalledTimes(1);
    expect(slackApi.users.info).toHaveBeenCalledTimes(1);
    expect(slackApi.conversations.open).toHaveBeenCalledTimes(1);
  });

  it('ignores email case and surrounding spaces', async () => {
    await resolveCaller('ada@acme.com');
    await resolveCaller(' Ada@ACME.com ');

    expect(slackApi.users.lookupByEmail).toHaveBeenCalledTimes(1);
    expect(slackApi.users.info).toHaveBeenCalledTimes(1);
  });

  it('asks Slack again once the window has passed', async () => {
    vi.useFakeTimers();
    await resolveCaller('ada@acme.com');
    vi.advanceTimersByTime(60_000);
    await resolveCaller('ada@acme.com');

    expect(slackApi.users.lookupByEmail).toHaveBeenCalledTimes(2);
    expect(slackApi.users.info).toHaveBeenCalledTimes(2);
    expect(slackApi.conversations.open).toHaveBeenCalledTimes(2);
  });

  it('does not remember a refusal', async () => {
    slackApi.users.info.mockResolvedValueOnce({
      ok: true,
      user: slackUser({ is_restricted: true }),
    });

    await expect(resolveCaller('ada@acme.com')).resolves.toBeNull();
    await expect(resolveCaller('ada@acme.com')).resolves.toMatchObject({ slackUserId: 'UADA' });
  });

  it('does not remember a DM that could not be opened', async () => {
    slackApi.conversations.open.mockResolvedValueOnce({ ok: true });

    await expect(resolveCaller('ada@acme.com')).rejects.toThrow(/DM channel/);
    await expect(resolveCaller('ada@acme.com')).resolves.toMatchObject({ dmChannelId: 'DADA' });
  });
});
