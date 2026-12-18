/**
 * AC4 integration test: the external-author bail-out fires on the group-DM path
 * exactly as it does for every other channel type.
 *
 * `handleSlackEvent` is the single processor for both the `app_mention` and the
 * `message.mpim` events a group DM produces. Its external-author guard
 * (events.ts, the `isExternalUser(authorInfo)` check) keys only off `event.user`
 * and sits ahead of the ack, the thread fetch, and task creation — so an event
 * from an external/guest author in a group DM must be dropped with no reaction,
 * no thread fetch, and no task, regardless of whether it arrived as an
 * `app_mention` or a `message`, and regardless of whether Slack issued the
 * conversation a `G…` or a `C…` id.
 *
 * This mirrors merge-approval-surfaces.test.ts: it drives the exported
 * `handleSlackEvent` against mocked module boundaries (Slack client + Task).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const HOME_TEAM = 'T_HOME';

vi.mock('../client.js', () => ({
  initSlackClient: vi.fn(),
  updateMessage: vi.fn().mockResolvedValue(undefined),
  fetchSlackThread: vi.fn(),
  addReaction: vi.fn().mockResolvedValue(undefined),
  getUserInfo: vi.fn(),
  // Faithful classification: external iff a guest or a different team_id than
  // home — the same rule as the real isExternalUser, so "getUserInfo returns a
  // user isExternalUser classifies as external" is exercised end-to-end.
  isExternalUser: vi.fn(
    (
      u: { teamId?: string; isRestricted?: boolean; isUltraRestricted?: boolean },
      homeTeamId: string | null,
    ) =>
      Boolean(homeTeamId) &&
      (Boolean(u?.isRestricted) ||
        Boolean(u?.isUltraRestricted) ||
        Boolean(u?.teamId && u.teamId !== homeTeamId)),
  ),
  isChannelShared: vi.fn().mockResolvedValue(false),
  postEphemeral: vi.fn(),
  cleanSlackText: vi.fn((s: string) => s),
}));

vi.mock('../channel-canvas.js', () => ({ ensureChannelCanvas: vi.fn() }));
vi.mock('../channel-pins.js', () => ({ ensureChannelPins: vi.fn() }));
vi.mock('../title.js', () => ({ setAssistantThreadTitle: vi.fn() }));
vi.mock('../../../tasks/title-generator.js', () => ({
  generateTitleAndSync: () => Promise.resolve(),
}));
vi.mock('../../../system/shutdown.js', () => ({
  getIsShuttingDown: vi.fn().mockReturnValue(false),
}));
vi.mock('../../../system/event-bus.js', () => ({
  onEvent: vi.fn(),
  offEvent: vi.fn(),
  emitEvent: vi.fn(),
}));
vi.mock('../../../system/workdir.js', () => ({ SESSIONS_DIR: '/tmp/sessions' }));

vi.mock('../../../tasks/task.js', () => ({
  Task: { get: vi.fn(), create: vi.fn() },
  activeTasks: new Map(),
}));

vi.mock('../../../tasks/persistence.js', () => ({
  findTaskByThread: vi.fn(),
  readKnowledgeLog: vi.fn(),
  loadMetadata: vi.fn(),
  appendCliMessage: vi.fn(),
  readEvents: vi.fn(),
}));

vi.mock('../../../system/logger.js', () => ({
  logger: {
    system: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    plain: vi.fn(),
    server: vi.fn(),
    slack: vi.fn(),
  },
}));

import { handleSlackEvent } from '../events.js';
import { Task } from '../../../tasks/task.js';
import { getUserInfo, isExternalUser, addReaction, fetchSlackThread } from '../client.js';
import { findTaskByThread } from '../../../tasks/persistence.js';
import { logger } from '../../../system/logger.js';
import { fakeSlackRuntime } from '../../../test-support/slack-runtime.js';

// Both id shapes Slack issues for an mpim. `G…` is the documented classic shape;
// `C…` is what a live group DM in the Sweatcoin workspace actually resolves to
// (is_mpim: true, name `mpdm-…`), which is indistinguishable from a channel by
// prefix. The guard keys off `event.user`, so neither shape may change the
// outcome — parametrizing here keeps a future prefix-based shortcut from passing.
const MASTER = fakeSlackRuntime('master', { identity: { teamId: HOME_TEAM } });
const GROUP_DM_IDS = ['G0GROUPDM1', 'C0BM7QRSVS4'];

beforeEach(() => {
  vi.clearAllMocks();
});

describe('mpim external-author bail-out (AC4)', () => {
  // Two shapes of external author on a `G…` conversation: a different-team
  // Slack Connect user, and a single-channel guest. Both classify as external.
  const externalAuthors = [
    {
      label: 'different-team user',
      info: { name: 'ext', realName: 'Ext Ernal', teamId: 'T_OTHER' },
    },
    {
      label: 'single-channel guest',
      info: { name: 'guest', realName: 'A Guest', teamId: HOME_TEAM, isUltraRestricted: true },
    },
  ];

  // Both events a `G…` conversation produces resolve to the same handleSlackEvent.
  const eventTypes: Array<'app_mention' | 'message'> = ['app_mention', 'message'];

  for (const type of eventTypes) {
    for (const { label, info } of externalAuthors) {
      for (const groupDm of GROUP_DM_IDS) {
        it(`${type} from an external author (${label}) on a group DM (${groupDm}) → no task, no reaction, no fetch`, async () => {
          vi.mocked(getUserInfo).mockResolvedValue(info as never);

          await handleSlackEvent(
            MASTER,
            {
              type,
              channel: groupDm,
              user: 'U_EXTERNAL',
              raw: {
                type,
                channel: groupDm,
                user: 'U_EXTERNAL',
                text: 'hey archie',
                ts: '1700000000.000100',
              },
              ts: '1700000000.000100',
            },
            { triggers: false },
          );

          // The author was resolved and classified as external...
          expect(vi.mocked(getUserInfo)).toHaveBeenCalledWith(MASTER, 'U_EXTERNAL');
          expect(vi.mocked(isExternalUser)).toHaveReturnedWith(true);
          expect(isExternalUser).toHaveBeenCalledWith(info, HOME_TEAM);

          // ...so the handler bailed before any side effect: no ack reaction,
          // no thread fetch, no task lookup, no task creation.
          expect(vi.mocked(addReaction)).not.toHaveBeenCalled();
          expect(vi.mocked(fetchSlackThread)).not.toHaveBeenCalled();
          expect(vi.mocked(findTaskByThread)).not.toHaveBeenCalled();
          expect(vi.mocked(Task.create)).not.toHaveBeenCalled();
        });
      }
    }
  }
});

describe('automatic receipt failures', () => {
  it.each([
    { type: 'app_mention', channel: 'C_INTERNAL', botRoot: false },
    { type: 'message', channel: 'D_INTERNAL', botRoot: false },
    { type: 'message', channel: 'C_INTERNAL', botRoot: true },
  ] as const)(
    'still delivers $type on $channel (bot root: $botRoot)',
    async ({ type, channel, botRoot }) => {
      const timestamp = '1700000000.000100';
      const failure = { data: { error: 'missing_scope' } };
      vi.mocked(addReaction).mockRejectedValueOnce(failure);
      vi.mocked(getUserInfo).mockResolvedValue({
        name: 'dev',
        realName: 'A Dev',
        teamId: HOME_TEAM,
      });
      const thread = {
        threadId: timestamp,
        channel: { id: channel, name: 'internal' },
        shared: false,
        currentMessageTs: timestamp,
        rootAuthorWasBot: botRoot,
        messages: [
          {
            user: { id: 'U_INTERNAL', username: 'dev', realName: 'A Dev' },
            ownText: 'Please investigate.',
            ts: timestamp,
          },
        ],
      };
      vi.mocked(fetchSlackThread).mockResolvedValue(thread);
      const task = {
        metadata: {
          task_id: 'task-20261116-1200-receipt',
          title: 'Existing task',
          channels: {},
          default_channel: null,
          agent_sessions: {},
          repositories: [],
          status: 'in_progress',
          created_at: '2026-11-16T12:00:00Z',
          updated_at: '2026-11-16T12:00:00Z',
        },
        append: vi
          .fn<Task['append']>()
          .mockResolvedValue({ linkedNewThread: false, entries: ['New message'] }),
        ackMessage: vi.fn<Task['ackMessage']>(),
        sendMessage: vi.fn<Task['sendMessage']>().mockResolvedValue(undefined),
        debouncedSave: vi.fn<Task['debouncedSave']>(),
      } satisfies Pick<
        Task,
        'metadata' | 'append' | 'ackMessage' | 'sendMessage' | 'debouncedSave'
      >;
      // Only the routing-facing Task surface is exercised by this event handler.
      vi.mocked(Task.get, { partial: true }).mockResolvedValue(task);
      vi.mocked(Task.create, { partial: true }).mockResolvedValue(task);
      vi.mocked(findTaskByThread).mockResolvedValue(botRoot ? null : task.metadata.task_id);

      await handleSlackEvent(
        MASTER,
        {
          type,
          channel,
          user: 'U_INTERNAL',
          ts: timestamp,
          raw: { type, channel, user: 'U_INTERNAL', text: 'Please investigate.', ts: timestamp },
        },
        { triggers: false },
      );

      expect(addReaction).toHaveBeenCalledExactlyOnceWith(MASTER, channel, timestamp, 'eyes');
      expect(vi.mocked(fetchSlackThread).mock.calls[0]?.[0]).toBe(MASTER);
      expect(task.append).toHaveBeenCalledWith(thread);
      expect(task.sendMessage).toHaveBeenCalledOnce();
      expect(task.sendMessage).toHaveBeenCalledWith(expect.stringContaining('New message'));
      expect(logger.warn).toHaveBeenCalledWith('Slack', 'Could not acknowledge message', failure);
    },
  );
});
