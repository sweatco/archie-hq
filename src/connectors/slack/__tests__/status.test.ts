import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebClient } from '@slack/web-api';
import { setSlackThreadStatus } from '../status.js';
import { fakeSlackRuntime } from '../../../test-support/slack-runtime.js';

vi.mock('../../../system/logger.js', () => ({ logger: { debug: vi.fn(), warn: vi.fn() } }));

const setStatus = vi.fn();
const client = { agents: { sessions: { setStatus } } } as unknown as WebClient;
const slack = fakeSlackRuntime('master', { client });

beforeEach(() => {
  vi.resetAllMocks();
});

describe('setSlackThreadStatus', () => {
  it('marks the agent session as working for any status text', async () => {
    await expect(setSlackThreadStatus(slack, 'D123', '123.456', 'is checking Jira…')).resolves.toBe(
      true,
    );
    expect(setStatus).toHaveBeenCalledExactlyOnceWith({
      channel_id: 'D123',
      thread_ts: '123.456',
      status: 'processing',
    });
  });

  it('ends the working state for an empty status', async () => {
    await setSlackThreadStatus(slack, 'D123', '123.456', '');
    expect(setStatus).toHaveBeenCalledExactlyOnceWith({
      channel_id: 'D123',
      thread_ts: '123.456',
      status: 'active',
    });
  });

  it('does not call Slack in dry-run mode', async () => {
    await setSlackThreadStatus(
      fakeSlackRuntime('master', { client, dryRun: true }),
      'D123',
      '123.456',
      '',
    );
    expect(setStatus).not.toHaveBeenCalled();
  });

  it('keeps Slack failures non-fatal', async () => {
    setStatus.mockRejectedValueOnce(new Error('not_allowed'));
    await expect(setSlackThreadStatus(slack, 'D123', '123.456', '')).resolves.toBe(false);
  });
});
