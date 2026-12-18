import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebClient } from '@slack/web-api';
import {
  __resetSlackRuntimesForTests,
  createSlackCaches,
  isArchieIdentity,
  registerSlackRuntime,
  slackFor,
  slackIfConfigured,
  SlackAppUnavailableError,
  type SlackRuntime,
} from '../runtime.js';
import {
  buildThreadUrl,
  initSlackClient,
  isExternalUser,
  isInternalMemoryUser,
} from '../client.js';

vi.mock('../../../system/logger.js', () => ({
  logger: { slack: vi.fn(), warn: vi.fn(), system: vi.fn() },
}));

const notInitialized = 'Slack client not initialized. Call initSlackClient first.';

function fakeRuntime(key: string, botUserId: string, botId: string): SlackRuntime {
  return {
    key,
    client: new WebClient(`xoxb-${key}`),
    identity: { botUserId, botId, teamId: 'T1', workspaceUrl: 'https://acme.slack.com' },
    dryRun: false,
    caches: createSlackCaches(),
  };
}

beforeEach(() => {
  __resetSlackRuntimesForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('slackFor', () => {
  it('throws the uninitialised-client error when no app is registered', () => {
    expect(() => slackFor()).toThrow(notInitialized);
    expect(() => slackFor('helper')).toThrow(notInitialized);
  });

  it('resolves no key to master', () => {
    const master = fakeRuntime('master', 'UMASTER', 'BMASTER');
    registerSlackRuntime(master);
    registerSlackRuntime(fakeRuntime('helper', 'UHELPER', 'BHELPER'));
    expect(slackFor()).toBe(master);
  });

  it('throws for a key with no registered app instead of falling back to master', () => {
    registerSlackRuntime(fakeRuntime('master', 'UMASTER', 'BMASTER'));
    expect(() => slackFor('helper')).toThrow(SlackAppUnavailableError);
    expect(() => slackFor('helper')).toThrow('"helper"');
  });
});

describe('isArchieIdentity', () => {
  beforeEach(() => {
    registerSlackRuntime(fakeRuntime('master', 'UMASTER', 'BMASTER'));
    registerSlackRuntime(fakeRuntime('helper', 'UHELPER', 'BHELPER'));
  });

  it('recognises every registered app by user id or bot id', () => {
    expect(isArchieIdentity({ user: 'UMASTER' })).toBe(true);
    expect(isArchieIdentity({ botId: 'BMASTER' })).toBe(true);
    expect(isArchieIdentity({ user: 'UHELPER' })).toBe(true);
    expect(isArchieIdentity({ botId: 'BHELPER' })).toBe(true);
  });

  it('rejects a stranger', () => {
    expect(isArchieIdentity({ user: 'USOMEONE', botId: 'BOTHER' })).toBe(false);
    expect(isArchieIdentity({})).toBe(false);
  });
});

describe('registerSlackRuntime', () => {
  it('refuses an app from another workspace', () => {
    registerSlackRuntime(fakeRuntime('master', 'UMASTER', 'BMASTER'));
    const helper = fakeRuntime('helper', 'UHELPER', 'BHELPER');
    const other = { ...helper, identity: { ...helper.identity, teamId: 'T2' } };
    expect(() => registerSlackRuntime(other)).toThrow('all apps must share one workspace');
    expect(() => slackFor('helper')).toThrow(SlackAppUnavailableError);
  });

  it('accepts an app whose workspace is unknown', () => {
    registerSlackRuntime(fakeRuntime('master', 'UMASTER', 'BMASTER'));
    const helper = fakeRuntime('helper', 'UHELPER', 'BHELPER');
    const unknown = { ...helper, identity: { ...helper.identity, teamId: null } };
    registerSlackRuntime(unknown);
    expect(slackFor('helper')).toBe(unknown);
  });
});

describe('slackIfConfigured', () => {
  it('answers undefined when no app is registered', () => {
    expect(slackIfConfigured()).toBeUndefined();
    expect(slackIfConfigured('helper')).toBeUndefined();
  });

  it('resolves like slackFor once an app is registered', () => {
    const master = fakeRuntime('master', 'UMASTER', 'BMASTER');
    registerSlackRuntime(master);
    expect(slackIfConfigured()).toBe(master);
    expect(() => slackIfConfigured('helper')).toThrow(SlackAppUnavailableError);
  });
});

describe('client accessors', () => {
  it("put master's identity and dry run on its runtime", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockResolvedValueOnce(
      Response.json({
        ok: true,
        user_id: 'UBOT',
        bot_id: 'BBOT',
        team_id: 'T1',
        url: 'https://acme.slack.com/',
      }),
    );
    const master = await initSlackClient('xoxb-test', { dryRun: true });

    expect(slackFor()).toBe(master);
    expect(master.dryRun).toBe(true);
    expect(master.identity).toEqual({
      botUserId: 'UBOT',
      botId: 'BBOT',
      teamId: 'T1',
      workspaceUrl: 'https://acme.slack.com',
    });
    expect(buildThreadUrl(master, 'C1', '1.2')).toBe('https://acme.slack.com/archives/C1/p12');
  });

  it('builds no thread link when the workspace URL is unknown', () => {
    const master = fakeRuntime('master', 'UBOT', 'BBOT');
    const noUrl = { ...master, identity: { ...master.identity, workspaceUrl: null } };
    expect(buildThreadUrl(noUrl, 'C1', '1.2')).toBeNull();
  });

  it('classify nobody without a home team, as before initialisation', () => {
    const member = {
      teamId: 'T1',
      isRestricted: false,
      isUltraRestricted: false,
      isBot: false,
      isAppUser: false,
    };
    expect(isExternalUser({ teamId: 'T2' }, null)).toBe(false);
    expect(isExternalUser({ teamId: 'T2' }, 'T1')).toBe(true);
    expect(isInternalMemoryUser(member, null)).toBe(false);
    expect(isInternalMemoryUser(member, 'T1')).toBe(true);
  });
});
