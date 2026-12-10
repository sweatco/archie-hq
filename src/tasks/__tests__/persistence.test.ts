/**
 * Unit tests for the persistence-side rendering helpers, plus metadata round-trip persistence.
 *
 * Body rendering itself now lives in `src/connectors/slack/message-body.ts` and is tested there; what remains here is `renderAttachmentsSuffix` (the OUTBOUND suffix, which has no Slack input) and `renderEditForContext`. The suffix cases below pin how far outbound agreement with the inbound renderer goes — and where it deliberately stops.
 */

import { describe, it, expect, vi, afterAll } from 'vitest';
import { mkdir, writeFile, rm } from 'fs/promises';
import { dirname, join } from 'path';

const SESSIONS_ROOT = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  return mkdtempSync(join(tmpdir(), 'archie-persistence-test-'));
});

vi.mock('../../connectors/slack/client.js', () => ({
  isExternalUser: (user: {
    teamId?: string;
    isRestricted?: boolean;
    isUltraRestricted?: boolean;
  }) => {
    if (user.isRestricted || user.isUltraRestricted) return true;
    if (user.teamId && user.teamId !== 'T_HOME') return true;
    return false;
  },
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

vi.mock('../../system/workdir.js', () => ({
  SESSIONS_DIR: SESSIONS_ROOT,
  // WORKDIR is consumed transitively (channel-store derives SLACK_CHANNELS_DIR
  // from it); provide it so the mock is complete for the module graph.
  WORKDIR: SESSIONS_ROOT,
}));

vi.mock('./task.js', () => ({
  activeTasks: new Map(),
}));

import {
  renderAttachmentsSuffix,
  renderEditForContext,
  loadMetadata,
  getMetadataPath,
  taskExistsOnDisk,
  findTaskOnDisk,
  getTaskPath,
  persistRunnerCard,
  persistTaskMetadata,
} from '../persistence.js';
import { renderMessageBody } from '../../connectors/slack/message-body.js';
import type { SlackFile } from '../../types/index.js';
import type { TaskMetadata } from '../../types/task.js';
import { expectDefined } from '../../test-support/assertions.js';

afterAll(async () => {
  await rm(SESSIONS_ROOT, { recursive: true, force: true });
});

describe('task path boundary', () => {
  it.each([
    '',
    '.',
    '..',
    '../outside',
    'task-one/../../outside',
    'task-one\\outside',
    '/tmp/outside',
  ])('rejects unsafe task ID %j before constructing a path', (taskId) => {
    expect(() => getTaskPath(taskId)).toThrow('Invalid task ID');
  });

  it('preserves canonical and existing single-segment task IDs', () => {
    for (const taskId of ['task-20261110-0215-abc123', 'task-merge-approval-rt']) {
      expect(getTaskPath(taskId)).toBe(join(SESSIONS_ROOT, taskId));
    }
  });
});

/**
 * `renderAttachmentsSuffix` serves the OUTBOUND side (agent → Slack), where every artifact is a real local path, while the inbound suffix serves messages whose files may or may not have been downloaded yet. The two are expected to agree only in the case where that difference vanishes.
 */
describe('renderAttachmentsSuffix — agreement with the inbound [Attachments: …] suffix', () => {
  it('matches the inbound suffix exactly when every file has a localPath', () => {
    const paths = ['/tmp/artifacts/report.pdf', '/tmp/artifacts/chart.png'];
    // Same files, expressed as the inbound shape: name is the basename, localPath the full path — the one case where both renderers have identical information.
    const files: SlackFile[] = paths.map((p, i) => ({
      id: `F${i}`,
      name: p.slice(p.lastIndexOf('/') + 1),
      mimetype: 'application/octet-stream',
      url_private: '',
      localPath: p,
    }));

    const inbound = renderMessageBody({ ownText: 'here you go', files }, { redacted: false });
    const suffix = renderAttachmentsSuffix(paths);

    expect(suffix).toBe(
      '\n  [Attachments: report.pdf (/tmp/artifacts/report.pdf), chart.png (/tmp/artifacts/chart.png)]',
    );
    expect(inbound).toBe(`here you go${suffix}`);
    expect(inbound.endsWith(suffix)).toBe(true);
  });

  it('deliberately diverges from the inbound suffix for a file with no localPath', () => {
    // `SlackFile.localPath` is optional: a message whose files were never downloaded (a redaction-adjacent path, or a download failure) renders the bare name. `renderAttachmentsSuffix` cannot reach this state — it is always given real paths — so the two forms differ by design and neither should be "fixed" to match the other.
    const files: SlackFile[] = [
      { id: 'F1', name: 'report.pdf', mimetype: 'application/pdf', url_private: '' },
    ];

    const inbound = renderMessageBody({ ownText: 'here you go', files }, { redacted: false });

    expect(inbound).toBe('here you go\n  [Attachments: report.pdf]');
    expect(inbound).not.toBe(`here you go${renderAttachmentsSuffix(['report.pdf'])}`);
    expect(renderAttachmentsSuffix(['report.pdf'])).toBe(
      '\n  [Attachments: report.pdf (report.pdf)]',
    );
  });
});

describe('metadata round-trip — pending_merge_approval', () => {
  it('persists and reloads the pending merge-approval slot', async () => {
    const taskId = 'task-merge-approval-rt';
    const slot = {
      github: 'org/backend',
      pr_number: 42,
      requested_by: 'backend-agent',
      requested_at: '2026-07-06T00:00:00.000Z',
    };
    const metadata: TaskMetadata = {
      task_id: taskId,
      channels: {},
      default_channel: null,
      agent_sessions: {},
      repositories: [],
      status: 'in_progress',
      pending_merge_approval: slot,
      created_at: '2026-07-06T00:00:00.000Z',
      updated_at: '2026-07-06T00:00:00.000Z',
    };

    const path = getMetadataPath(taskId);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(metadata, null, 2));

    const loaded = await loadMetadata(taskId);
    expect(loaded).not.toBeNull();
    expect(expectDefined(loaded).pending_merge_approval).toEqual(slot);
  });

  it('is absent after a reload when never set', async () => {
    const taskId = 'task-no-merge-approval';
    const metadata: TaskMetadata = {
      task_id: taskId,
      channels: {},
      default_channel: null,
      agent_sessions: {},
      repositories: [],
      status: 'in_progress',
      created_at: '2026-07-06T00:00:00.000Z',
      updated_at: '2026-07-06T00:00:00.000Z',
    };

    const path = getMetadataPath(taskId);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(metadata, null, 2));

    const loaded = await loadMetadata(taskId);
    expect(expectDefined(loaded).pending_merge_approval).toBeUndefined();
  });
});

describe('Orchard run cards in task metadata', () => {
  const card = (ts: string, final = false) => ({ final, slack: { channel_id: 'C1', ts } });
  const base = (taskId: string): TaskMetadata => ({
    task_id: taskId,
    channels: {},
    default_channel: null,
    agent_sessions: {},
    repositories: [],
    status: 'completed',
    created_at: '2026-11-26T00:00:00.000Z',
    updated_at: '2026-11-26T00:00:00.000Z',
  });

  it('records one card from a stopped instance without touching the rest of the file', async () => {
    const taskId = 'task-20261126-1000-cardone';
    await mkdir(dirname(getMetadataPath(taskId)), { recursive: true });
    await persistTaskMetadata(taskId, { ...base(taskId), runner_cards: { a: card('1.0') } });

    await persistRunnerCard(taskId, 'b', card('2.0'));
    await persistRunnerCard(taskId, 'a', { final: true });

    const loaded = expectDefined(await loadMetadata(taskId));
    expect(loaded.status).toBe('completed');
    expect(loaded.runner_cards).toEqual({ b: card('2.0'), a: card('1.0', true) });
  });

  it('keeps cards another instance stored when a stale copy is saved', async () => {
    const taskId = 'task-20261126-1000-cardtwo';
    await mkdir(dirname(getMetadataPath(taskId)), { recursive: true });
    const stale = base(taskId);
    await persistTaskMetadata(taskId, stale);
    await persistRunnerCard(taskId, 'a', card('1.0'));

    stale.status = 'in_progress';
    await persistTaskMetadata(taskId, stale);

    expect(stale.runner_cards).toEqual({ a: card('1.0') });
    const loaded = expectDefined(await loadMetadata(taskId));
    expect(loaded.status).toBe('in_progress');
    expect(loaded.runner_cards).toEqual({ a: card('1.0') });
  });

  it('leaves a task with no metadata on disk alone', async () => {
    const taskId = 'task-20261126-1000-cardnone';
    await persistRunnerCard(taskId, 'a', card('1.0'));
    expect(await loadMetadata(taskId)).toBeNull();
  });
});

describe('renderEditForContext', () => {
  it('tags the new text as an edit and omits the previous text', () => {
    const out = renderEditForContext('deploy to prod');
    expect(out).toBe('[edited] deploy to prod');
  });

  it('preserves multi-line new text verbatim', () => {
    const out = renderEditForContext('line one\nline two');
    expect(out).toBe('[edited] line one\nline two');
  });
});

describe('taskExistsOnDisk', () => {
  it('rejects an id that is not a plain task id, even when the path it would build exists', async () => {
    // A real metadata.json outside the task folder, reachable only by traversal.
    const escapedRoot = join(SESSIONS_ROOT, '..', 'escaped-task');
    const escaped = join(escapedRoot, 'shared', 'metadata.json');
    await mkdir(dirname(escaped), { recursive: true });
    await writeFile(escaped, '{}');
    try {
      expect(taskExistsOnDisk('../escaped-task')).toBe(false);
      expect(taskExistsOnDisk('')).toBe(false);
      expect(findTaskOnDisk('../escaped-task')).toBeUndefined();
      const real = 'task-20261012-1245-abc123';
      await mkdir(dirname(getMetadataPath(real)), { recursive: true });
      await writeFile(getMetadataPath(real), '{}');
      expect(findTaskOnDisk(real)).toBe(real);
    } finally {
      await rm(escapedRoot, { recursive: true, force: true });
    }
  });
});
