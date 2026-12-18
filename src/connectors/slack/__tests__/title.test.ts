import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebClient } from '@slack/web-api';
import { setAssistantThreadTitle } from '../title.js';
import { fakeSlackRuntime } from '../../../test-support/slack-runtime.js';

vi.mock('../../../system/logger.js', () => ({ logger: { system: vi.fn(), warn: vi.fn() } }));

const rename = vi.fn();
const client = { agents: { sessions: { rename } } } as unknown as WebClient;
const slack = fakeSlackRuntime('master', { client });

beforeEach(() => {
  vi.resetAllMocks();
});

describe('setAssistantThreadTitle', () => {
  it('does not call Slack in dry-run mode', async () => {
    await setAssistantThreadTitle(
      fakeSlackRuntime('master', { client, dryRun: true }),
      'D123',
      '123.456',
      'Test title',
    );
    expect(rename).not.toHaveBeenCalled();
  });

  it('updates the title outside dry-run mode', async () => {
    await expect(setAssistantThreadTitle(slack, 'D123', '123.456', 'Test title')).resolves.toBe(
      true,
    );
    expect(rename).toHaveBeenCalledExactlyOnceWith({
      channel_id: 'D123',
      thread_ts: '123.456',
      title: 'Test title',
    });
  });

  it('keeps Slack failures non-fatal', async () => {
    rename.mockRejectedValueOnce(new Error('Slack unavailable'));
    await expect(setAssistantThreadTitle(slack, 'D123', '123.456', 'Test title')).resolves.toBe(
      false,
    );
  });
});
