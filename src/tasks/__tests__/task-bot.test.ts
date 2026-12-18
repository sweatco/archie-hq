// Every new task records the bot it belongs to; an unknown bot creates nothing.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';

const fixture = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'archie-task-bot-'));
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
vi.mock('../../agents/spawn.js', () => ({ spawnAgent: vi.fn() }));

import { Task, activeTasks } from '../task.js';
import { loadMetadata } from '../persistence.js';
import { UnknownBotError } from '../../agents/bots.js';

beforeEach(async () => {
  await rm(fixture.root, { recursive: true, force: true });
  await mkdir(join(fixture.plugins, 'bots'), { recursive: true });
  await writeFile(
    join(fixture.plugins, 'bots', 'engineering.md'),
    '---\nname: Engineering\ndescription: Code questions.\n---\nRead the code.\n',
  );
  activeTasks.clear();
});
afterEach(async () => {
  activeTasks.clear();
  await rm(fixture.root, { recursive: true, force: true });
});

describe('the bot a new task records', () => {
  it('is the bot Task.create was given', async () => {
    const task = await Task.create('engineering');

    expect((await loadMetadata(task.taskId))?.bot).toBe('engineering');
  });

  it('is master when Task.create was given none', async () => {
    const task = await Task.create();

    expect((await loadMetadata(task.taskId))?.bot).toBe('master');
  });

  it("is the delivery's bot for a prepared owner start", async () => {
    const task = await Task.prepare({
      taskId: 'task-20261217-1000-prepared',
      correlation: 'initiative:x',
      version: 'v1',
      actor: 'U_OWNER',
      brief: 'Do the thing.',
      destination: { channel: 'D_OWNER', thread: '1792490400.000001', name: 'Owner' },
      bot: 'engineering',
    });

    expect((await loadMetadata(task.taskId))?.bot).toBe('engineering');
  });

  it("is the routine's bot for a triggered start", async () => {
    const task = await Task.prepareTriggered({
      taskId: 'task-20261217-1000-triggered',
      origin: 'handoff-1',
      triggerId: 'trigger-1',
      inputId: 'input-1',
      bot: 'engineering',
      binding: { type: 'channel', channel_id: 'C_HOME', channel_name: 'home' },
      brief: (eventPath) => `Read ${eventPath}.`,
      event: new TextEncoder().encode('{}'),
    });

    expect((await loadMetadata(task.taskId))?.bot).toBe('engineering');
  });

  it('fails for a bot with no valid definition and leaves no task folder', async () => {
    await expect(Task.create('nobody')).rejects.toBeInstanceOf(UnknownBotError);

    const folders = await readdir(fixture.sessions).catch(() => []);
    expect(folders).toEqual([]);
  });
});
