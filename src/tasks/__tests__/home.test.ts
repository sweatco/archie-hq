// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Which task is a conversation's home: found through the channel store, created once, and replaced when the pointer leads nowhere.
 *
 * Runs against a real temporary workdir, because the property under test is what is on disk after the calls: one pointer per conversation, at one task that says it is that conversation's home.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, rm } from 'node:fs/promises';

const fixture = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'archie-home-'));
  return { root, sessions: join(root, 'sessions') };
});

vi.mock('../../system/workdir.js', async (original) => ({
  ...(await original<typeof import('../../system/workdir.js')>()),
  WORKDIR: fixture.root,
  SESSIONS_DIR: fixture.sessions,
}));
vi.mock('../../system/logger.js', () => ({
  logger: {
    warn: vi.fn(),
    system: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    agent: vi.fn(),
    agentToSlack: vi.fn(),
  },
}));
vi.mock('../../system/plugin-sync.js', () => ({ syncPlugins: vi.fn(async () => {}) }));
vi.mock('../../agents/registry.js', () => ({
  scanPmDef: () => ({
    id: 'pm-agent',
    key: 'pm',
    role: 'PM',
    expertise: '',
    pluginName: 'core',
    visibility: 'global',
    isPm: true,
  }),
}));
vi.mock('../../agents/spawn.js', () => ({ spawnAgent: vi.fn() }));

import { loadChannelStore, updateChannelStore } from '../../system/channel-store.js';
import { logger } from '../../system/logger.js';
import { isHomeEnabled, withHome } from '../home.js';
import { findTaskIdsByStatus, loadMetadata, taskExistsOnDisk } from '../persistence.js';
import { Task, activeTasks } from '../task.js';
import { loadWorkRows } from '../work-index.js';

const DM = { id: 'D0HOME001', name: 'igor' };
const CHANNEL = { id: 'C0HOME002', name: 'ops' };

/** The id of the home `withHome` hands over for `channel`. */
async function homeIdOf(channel: { id: string; name: string }): Promise<string> {
  return withHome(channel, async (home) => home.taskId);
}

beforeEach(async () => {
  await rm(fixture.root, { recursive: true, force: true });
  await mkdir(fixture.sessions, { recursive: true });
  activeTasks.clear();
  vi.mocked(logger.warn).mockClear();
});

afterEach(async () => {
  activeTasks.clear();
  vi.unstubAllEnvs();
  await rm(fixture.root, { recursive: true, force: true });
});

describe('isHomeEnabled', () => {
  it.each([
    ['true', true],
    ['false', false],
    ['1', false],
    ['TRUE', false],
    ['', false],
  ])('ARCHIE_HOME=%j → %s', (value, expected) => {
    vi.stubEnv('ARCHIE_HOME', value);
    expect(isHomeEnabled()).toBe(expected);
  });

  it('is off when the variable is not set', () => {
    vi.stubEnv('ARCHIE_HOME', undefined);
    expect(isHomeEnabled()).toBe(false);
  });
});

describe('withHome', () => {
  it('creates the home on first use and points the conversation at it', async () => {
    const taskId = await homeIdOf(DM);

    expect((await loadChannelStore(DM.id))?.homeTaskId).toBe(taskId);
    const metadata = await loadMetadata(taskId);
    expect(metadata?.home).toEqual({ seen_ts: [] });
    expect(metadata?.home_channel).toEqual({ channel_id: DM.id, channel_name: DM.name });
    // The conversation is also the home's fixed destination: everything that refuses to cross conversations reads this.
    expect(metadata?.memory_destination).toEqual({ channel_id: DM.id });
    // No thread is linked, which is what keeps `findTaskByThread` from ever resolving to a home.
    expect(metadata?.channels).toEqual({});
    expect(metadata?.default_channel).toBeNull();
  });

  it('hands over the same home on every later message', async () => {
    const first = await homeIdOf(DM);
    const second = await homeIdOf(DM);
    const third = await homeIdOf(DM);

    expect(second).toBe(first);
    expect(third).toBe(first);
  });

  // What "across a restart" comes down to: nothing in memory names the home, so a fresh process finds it again from the two files alone.
  it('finds the home again from disk when no task is in memory', async () => {
    const first = await homeIdOf(DM);
    activeTasks.clear();

    expect(await homeIdOf(DM)).toBe(first);
  });

  it('hands over the live instance when the home is running', async () => {
    const live = await withHome(DM, async (home) => home);
    activeTasks.set(live.taskId, live);

    const again = await withHome(DM, async (home) => home);

    expect(again).toBe(live);
  });

  // Two messages landing together is the ordinary case in a busy DM, not an edge. Without the lock each would find no pointer and each would create a home, and the conversation's stream would be split between two tasks that know nothing of each other.
  it('creates one home when several messages arrive at once', async () => {
    const ids = await Promise.all([homeIdOf(DM), homeIdOf(DM), homeIdOf(DM), homeIdOf(DM)]);

    expect(new Set(ids).size).toBe(1);
    const homes = [];
    for (const taskId of await findTaskIdsByStatus('in_progress')) {
      if ((await loadMetadata(taskId))?.home) homes.push(taskId);
    }
    expect(homes).toEqual([ids[0]]);
  });

  it('runs handovers for one conversation one at a time, in arrival order', async () => {
    const order: string[] = [];
    let releaseFirst: () => void = () => {};
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const first = withHome(DM, async () => {
      order.push('first in');
      await firstHeld;
      order.push('first out');
    });
    const second = withHome(DM, async () => {
      order.push('second in');
    });
    // Long enough for the second to have started, had nothing held it back.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(order).toEqual(['first in']);

    releaseFirst();
    await Promise.all([first, second]);

    expect(order).toEqual(['first in', 'first out', 'second in']);
  });

  it('does not let a failed handover wedge the conversation', async () => {
    await expect(
      withHome(DM, async () => {
        throw new Error('wake failed');
      }),
    ).rejects.toThrow('wake failed');

    await expect(homeIdOf(DM)).resolves.toMatch(/^task-/);
  });

  it('gives each conversation its own home', async () => {
    const dmHome = await homeIdOf(DM);
    const channelHome = await homeIdOf(CHANNEL);

    expect(channelHome).not.toBe(dmHome);
    expect((await loadMetadata(channelHome))?.home_channel?.channel_id).toBe(CHANNEL.id);
    expect((await loadChannelStore(DM.id))?.homeTaskId).toBe(dmHome);
    expect((await loadChannelStore(CHANNEL.id))?.homeTaskId).toBe(channelHome);
  });

  it('holds one conversation back without delaying another', async () => {
    let releaseDm: () => void = () => {};
    const dmHeld = new Promise<void>((resolve) => {
      releaseDm = resolve;
    });
    const dm = withHome(DM, async () => dmHeld);

    await expect(homeIdOf(CHANNEL)).resolves.toMatch(/^task-/);

    releaseDm();
    await dm;
  });

  it('keeps the home out of the work index', async () => {
    await homeIdOf(DM);

    expect(await loadWorkRows(DM.id)).toEqual([]);
  });

  describe('a pointer that does not lead to this conversation’s home', () => {
    // A crash between writing the pointer and creating the task, or a task folder removed by hand.
    it('is replaced when the task it names is gone', async () => {
      await updateChannelStore(DM.id, (store) => {
        store.homeTaskId = 'task-20260101-0000-gone';
      });

      const taskId = await homeIdOf(DM);

      expect(taskId).not.toBe('task-20260101-0000-gone');
      expect((await loadChannelStore(DM.id))?.homeTaskId).toBe(taskId);
      expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
        'home',
        expect.stringContaining('task-20260101-0000-gone'),
      );
    });

    it('is replaced when it names an ordinary task', async () => {
      const ordinary = await Task.create();
      await updateChannelStore(DM.id, (store) => {
        store.homeTaskId = ordinary.taskId;
      });

      const taskId = await homeIdOf(DM);

      expect(taskId).not.toBe(ordinary.taskId);
      expect((await loadMetadata(taskId))?.home).toBeDefined();
      // The task it wrongly pointed at is left as it was.
      expect(taskExistsOnDisk(ordinary.taskId)).toBe(true);
      expect((await loadMetadata(ordinary.taskId))?.home).toBeUndefined();
    });

    // The guard that a home is never handed a conversation other than its own, whatever a store file says.
    it('is replaced when it names the home of another conversation', async () => {
      const channelHome = await homeIdOf(CHANNEL);
      await updateChannelStore(DM.id, (store) => {
        store.homeTaskId = channelHome;
      });

      const dmHome = await homeIdOf(DM);

      expect(dmHome).not.toBe(channelHome);
      expect((await loadMetadata(dmHome))?.home_channel?.channel_id).toBe(DM.id);
      expect(await homeIdOf(CHANNEL)).toBe(channelHome);
    });
  });
});
