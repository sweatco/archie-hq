/**
 * findTaskBy* scanners — grep-based candidate scan.
 *
 * Regression tests for the needle trust boundary: webhook-controlled
 * inputs (branch names with quotes, semicolons, `$()`) must resolve correctly
 * and never reach a shell; JSON-encoded needles must also match values the
 * old fixed-string grep could not (escaped quotes).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdir, rm, writeFile } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';

vi.mock('../../system/workdir.js', async () => {
  const { tmpdir } = await import('os');
  const { join } = await import('path');
  const dir = join(
    tmpdir(),
    `archie-findtask-test-${process.pid}-${Math.random().toString(36).slice(2)}`,
  );
  return { SESSIONS_DIR: dir, WORKDIR: tmpdir() };
});

vi.mock('../../connectors/slack/client.js', () => ({
  isExternalUser: () => false,
  formatSlackChannelRef: vi.fn(),
  formatSlackChannelDisplay: vi.fn(),
}));

vi.mock('../../system/logger.js', () => ({
  logger: { warn: vi.fn(), system: vi.fn(), error: vi.fn() },
}));

vi.mock('../../system/event-bus.js', () => ({
  emitEvent: vi.fn(),
  onEvent: vi.fn(),
}));

vi.mock('../task.js', () => ({
  activeTasks: new Map(),
  // The lookups read the repositories in their flat shape without migrating —
  // fixtures here are already flat, so the read is the identity.
  readRepositories: (m: { repositories?: unknown }) =>
    Array.isArray(m.repositories) ? (m.repositories as unknown[]) : [],
}));

import {
  findTaskByBranch,
  findTaskByPRNumber,
  findTaskByThread,
  findTaskIdsByStatus,
  isThreadMuted,
} from '../persistence.js';
import { SESSIONS_DIR } from '../../system/workdir.js';
import { activeTasks } from '../active-tasks.js';
import type { Task } from '../task.js';

async function writeTask(taskId: string, metadata: Record<string, unknown>): Promise<void> {
  const dir = join(SESSIONS_DIR, taskId, 'shared');
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, 'metadata.json'),
    JSON.stringify({ task_id: taskId, channels: {}, ...metadata }, null, 2),
    'utf-8',
  );
}

function repoTask(branch: string, prNumber?: number): Record<string, unknown> {
  return {
    status: 'in_progress',
    repositories: [
      {
        github: 'sweatco/api',
        branch,
        branch_states: { [branch]: prNumber !== undefined ? { pr_number: prNumber } : {} },
      },
    ],
  };
}

describe('findTaskBy* scanners', () => {
  beforeEach(async () => {
    await rm(SESSIONS_DIR, { recursive: true, force: true });
    await mkdir(SESSIONS_DIR, { recursive: true });
  });

  it('findTaskByBranch resolves branches containing shell metacharacters', async () => {
    const evil = "qa/it's; touch pwned; $(id) -- ok";
    await writeTask('task-20260703-0001-evil', repoTask(evil));
    await writeTask('task-20260703-0002-other', repoTask('feature/normal'));

    expect(await findTaskByBranch('sweatco/api', evil)).toBe('task-20260703-0001-evil');
  });

  // The scan runs grep under `sh`, so the property that matters is not just
  // "the lookup still works" but "the shell never evaluated the needle". A
  // branch name is webhook-controlled and git ref rules permit $(), backticks
  // and semicolons — 3190d00 removed the previous grep because those reached an
  // execSync string. Passing the needle as $1 is what makes a shell safe here,
  // and this fails loudly if anyone inlines it again.
  it('findTaskByBranch never lets a branch name execute (needle is data, not script)', async () => {
    const sentinel = join(SESSIONS_DIR, 'pwned');
    const evil = `qa/$(touch ${sentinel})\`touch ${sentinel}\`; touch ${sentinel}`;
    await writeTask('task-20260703-0011-inject', repoTask(evil));

    expect(await findTaskByBranch('sweatco/api', evil)).toBe('task-20260703-0011-inject');
    expect(existsSync(sentinel)).toBe(false);
  });

  it('findTaskByBranch resolves branches containing double quotes (old grep false-negative)', async () => {
    const branch = 'rel/say-"hello"';
    await writeTask('task-20260703-0003-quote', repoTask(branch));

    expect(await findTaskByBranch('sweatco/api', branch)).toBe('task-20260703-0003-quote');
  });

  it('findTaskByBranch verifies structurally: repo must match and branch must key branch_states', async () => {
    await writeTask('task-20260703-0004-repo', repoTask('feature/x'));

    expect(await findTaskByBranch('other/repo', 'feature/x')).toBeNull();
    expect(await findTaskByBranch('sweatco/api', 'feature/y')).toBeNull();
  });

  it('findTaskByPRNumber matches repo + pr_number in branch states', async () => {
    await writeTask('task-20260703-0005-pr', repoTask('feature/pr', 41));

    expect(await findTaskByPRNumber('sweatco/api', 41)).toBe('task-20260703-0005-pr');
    expect(await findTaskByPRNumber('sweatco/api', 42)).toBeNull();
    expect(await findTaskByPRNumber('other/repo', 41)).toBeNull();
  });

  it('findTaskByThread finds the task by serialized thread id', async () => {
    await writeTask('task-20260703-0006-thread', {
      status: 'completed',
      channels: { C1: { type: 'slack', channel_id: 'C1', thread_id: '1234567890.123456' } },
    });

    expect(await findTaskByThread('1234567890.123456', 'master')).toBe('task-20260703-0006-thread');
    expect(await findTaskByThread('0000000000.000000', 'master')).toBeNull();
  });

  describe('findTaskByThread is per bot', () => {
    const THREAD = '1234567890.654321';
    const onThread = (bot?: string) => ({
      status: 'completed',
      ...(bot ? { bot } : {}),
      channels: { C1: { type: 'slack', channel_id: 'C1', thread_id: THREAD } },
    });

    it('finds each of two tasks on one thread by its own bot', async () => {
      await writeTask('task-20260703-0201-master', onThread('master'));
      await writeTask('task-20260703-0202-eng', onThread('engineering'));

      expect(await findTaskByThread(THREAD, 'master')).toBe('task-20260703-0201-master');
      expect(await findTaskByThread(THREAD, 'engineering')).toBe('task-20260703-0202-eng');
    });

    it('finds a task without a recorded bot for master only', async () => {
      await writeTask('task-20260703-0203-legacy', onThread());

      expect(await findTaskByThread(THREAD, 'master')).toBe('task-20260703-0203-legacy');
      expect(await findTaskByThread(THREAD, 'engineering')).toBeNull();
    });

    it('skips an active task of another bot', async () => {
      activeTasks.set('task-20260703-0204-active', {
        metadata: { task_id: 'task-20260703-0204-active', ...onThread('engineering') },
      } as unknown as Task);
      try {
        expect(await findTaskByThread(THREAD, 'master')).toBeNull();
        expect(await findTaskByThread(THREAD, 'engineering')).toBe('task-20260703-0204-active');
      } finally {
        activeTasks.clear();
      }
    });
  });

  it('findTaskIdsByStatus returns only the ids of tasks with the exact status', async () => {
    await writeTask('task-20260703-0007-a', { status: 'in_progress' });
    await writeTask('task-20260703-0008-b', { status: 'completed' });

    expect(await findTaskIdsByStatus('in_progress')).toEqual(['task-20260703-0007-a']);
  });

  // The needle is a substring of the serialized metadata, so it can match
  // somewhere other than the status field — a PM's own note quoting the string,
  // for one. The status is re-read before the id is returned, so a boot never
  // hands a completed task to the recovery pickup.
  it('findTaskIdsByStatus rejects a candidate whose substring hit is not the status field', async () => {
    await writeTask('task-20260703-0009-decoy', {
      status: 'completed',
      title: 'the log line said "status": "in_progress" before it stalled',
    });

    expect(await findTaskIdsByStatus('in_progress')).toEqual([]);
  });

  // Needles are JSON-encoded fragments of the serialized metadata, so their form
  // is known: one line, no control characters. The pattern reaches grep on stdin
  // as a `-f -` pattern file where one line is one pattern, so a needle carrying
  // a newline would quietly become an OR of two patterns instead of the
  // substring test callers rely on — and a caller reading that would route a
  // webhook to the wrong task.
  it('a newline in the input cannot split the pattern — encoding keeps the needle one line', async () => {
    await writeTask('task-20260703-0012-form', {
      status: 'completed',
      channels: { C1: { type: 'slack', channel_id: 'C1', thread_id: '111.0' } },
    });

    // JSON.stringify turns the newline into the two characters \ and n, so the
    // needle stays one pattern and matches neither half. A call site that
    // stopped encoding would find the task via the first line instead — and
    // assertNeedleForm throws before it gets that far.
    expect(await findTaskByThread('111.0\n222.0', 'master')).toBeNull();
    expect(await findTaskByBranch('sweatco/api', 'feature/a\nfeature/b')).toBeNull();

    // The encoded form still resolves normally.
    expect(await findTaskByThread('111.0', 'master')).toBe('task-20260703-0012-form');
  });

  // The glob has to cover the whole fleet, not just whatever the first few
  // entries happen to be — a match at either end must resolve.
  it('resolves tasks anywhere in a multi-task fleet', async () => {
    for (let i = 0; i < 40; i++) {
      await writeTask(
        `task-20260703-1${String(i).padStart(3, '0')}-bulk`,
        repoTask(`feature/bulk-${i}`),
      );
    }
    await writeTask('task-20260703-0013-last', repoTask('feature/needle-at-the-end'));

    expect(await findTaskByBranch('sweatco/api', 'feature/needle-at-the-end')).toBe(
      'task-20260703-0013-last',
    );
    expect(await findTaskByBranch('sweatco/api', 'feature/bulk-0')).toBe('task-20260703-1000-bulk');
  });

  it('tolerates session dirs without metadata.json', async () => {
    await mkdir(join(SESSIONS_DIR, 'task-20260703-0009-empty'), { recursive: true });
    await writeTask('task-20260703-0010-real', repoTask('feature/z'));

    expect(await findTaskByBranch('sweatco/api', 'feature/z')).toBe('task-20260703-0010-real');
  });

  // Reads a mute out of a task that is NOT the one about to post — the case a
  // per-task check structurally cannot see.
  describe('isThreadMuted', () => {
    const threadTask = (channelId: string, threadId: string, muted: boolean) => ({
      status: 'completed',
      channels: {
        [`slack:${channelId}:${threadId}`]: {
          type: 'slack',
          channel_id: channelId,
          thread_id: threadId,
          channel_name: 'backend-dev',
          ...(muted ? { muted: true } : {}),
        },
      },
    });

    it('finds a mute recorded on another task', async () => {
      await writeTask('task-20260703-0100-muted', threadTask('C_BD', '999.0', true));

      expect(await isThreadMuted('C_BD', '999.0', 'master')).toBe(true);
    });

    it('applies a mute only to the bot whose task took it', async () => {
      await writeTask('task-20260703-0104-eng', {
        ...threadTask('C_BD', '998.0', true),
        bot: 'engineering',
      });
      await writeTask('task-20260703-0105-master', threadTask('C_BD', '998.0', false));

      expect(await isThreadMuted('C_BD', '998.0', 'engineering')).toBe(true);
      expect(await isThreadMuted('C_BD', '998.0', 'master')).toBe(false);
    });

    it('is false for an unmuted thread, another thread, and an unknown channel', async () => {
      await writeTask('task-20260703-0101-open', threadTask('C_OPEN', '1.0', false));
      await writeTask('task-20260703-0102-other', threadTask('C_OTHER', '2.0', true));

      expect(await isThreadMuted('C_OPEN', '1.0', 'master')).toBe(false);
      expect(await isThreadMuted('C_OTHER', '3.0', 'master')).toBe(false);
      expect(await isThreadMuted('C_NONE', '1.0', 'master')).toBe(false);
    });

    // Muting is routine — ~100 of 2575 prod tasks have muted something, #bugs 16
    // times — so one muted thread must not close its whole channel.
    it('leaves other threads in the same channel open', async () => {
      await writeTask('task-20260703-0103-mixed', {
        status: 'completed',
        channels: {
          'slack:C_BUGS:1.0': {
            type: 'slack',
            channel_id: 'C_BUGS',
            thread_id: '1.0',
            channel_name: 'bugs',
            muted: true,
          },
          'slack:C_BUGS:2.0': {
            type: 'slack',
            channel_id: 'C_BUGS',
            thread_id: '2.0',
            channel_name: 'bugs',
          },
        },
      });

      expect(await isThreadMuted('C_BUGS', '1.0', 'master')).toBe(true);
      expect(await isThreadMuted('C_BUGS', '2.0', 'master')).toBe(false);
    });
  });
});
