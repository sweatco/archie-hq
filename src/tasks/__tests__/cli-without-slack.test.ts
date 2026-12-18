// A CLI task runs on an instance with no Slack app: nothing on its path may need one.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { mkdir, rm } from 'node:fs/promises';

const fixture = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'archie-cli-no-slack-'));
  return { root, sessions: join(root, 'sessions'), plugins: join(root, 'plugins') };
});
vi.mock('../../system/workdir.js', () => ({
  WORKDIR: fixture.root,
  SESSIONS_DIR: fixture.sessions,
  PLUGINS_DIR: fixture.plugins,
  CACHES_DIR: join(fixture.root, 'caches'),
}));
vi.mock('../../system/plugin-sync.js', () => ({ syncPlugins: vi.fn(async () => {}) }));
vi.mock('../../agents/registry.js', () => ({
  scanPmDef: () => ({ id: 'pm-agent', key: 'pm', isPm: true }),
}));
vi.mock('../../agents/spawn.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agents/spawn.js')>()),
  spawnAgent: vi.fn(),
}));

import { Task, activeTasks } from '../task.js';
import { readKnowledgeLog } from '../persistence.js';
import { buildTaskPeopleSection } from '../../agents/spawn.js';
import { __resetSlackRuntimesForTests, slackIfConfigured } from '../../connectors/slack/runtime.js';

beforeEach(async () => {
  __resetSlackRuntimesForTests();
  await rm(fixture.root, { recursive: true, force: true });
  await mkdir(fixture.plugins, { recursive: true });
  activeTasks.clear();
});
afterEach(async () => {
  activeTasks.clear();
  await rm(fixture.root, { recursive: true, force: true });
});

describe('a CLI task without Slack', () => {
  it('takes a message, posts its reply and builds its prompt', async () => {
    expect(slackIfConfigured()).toBeUndefined();
    const task = await Task.create();
    task.linkCliChannel();

    await task.sendMessage('What agents are configured?');
    await expect(task.postToUser('Two.', 'pm-agent')).resolves.toBeNull();

    expect(await readKnowledgeLog(task.taskId)).toContain('Two.');
    expect(await buildTaskPeopleSection(task)).toBe('');
  });
});
