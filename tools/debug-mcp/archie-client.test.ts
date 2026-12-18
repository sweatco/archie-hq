import { describe, it, expect, vi, afterEach } from 'vitest';
import { ArchieClient } from './archie-client.js';

describe('ArchieClient.createTask', () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sends create_task's bot with the message", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ task_id: 'task-123' }, { status: 201 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      new ArchieClient('http://archie.test').createTask('Hi', 'engineering'),
    ).resolves.toBe('task-123');

    const init = fetchMock.mock.calls[0]?.[1];
    expect(JSON.parse(String(init?.body))).toEqual({ message: 'Hi', bot: 'engineering' });
  });
});
