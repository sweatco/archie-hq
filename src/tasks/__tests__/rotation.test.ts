// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Rotation: when a home's SDK session is due, what the home is asked before it goes, and what the next wake finds.
 *
 * Runs against a real temporary workdir with the real `Task`, as the handoff and relay tests do: the rules are about what a parked home has on disk between two wakes. Slack and the agent process are the only stand-ins, and the clock is faked so that a day can pass.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { mkdir, rm } from 'node:fs/promises';

const fixture = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'archie-rotation-'));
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
    slack: vi.fn(),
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

// The agent process: spawning hands the agent a live handle and nothing else, so a wake is "delivered" when it reaches the agent's queue. What each spawn would resume is kept, because that is what a rotation changes.
const spawn = vi.hoisted(() => ({
  resumed: [] as (string | undefined)[],
  spawnAgent: vi.fn(async (agent: { handle?: unknown; session: { session_id?: string } }) => {
    spawn.resumed.push(agent.session.session_id);
    agent.handle = { isRunning: true, running: new Promise<void>(() => {}), abort: () => {} };
  }),
}));
vi.mock('../../agents/spawn.js', () => ({ spawnAgent: spawn.spawnAgent }));

const slack = vi.hoisted(() => ({
  fetchSlackThread: vi.fn<typeof import('../../connectors/slack/client.js').fetchSlackThread>(),
  addReaction: vi.fn<typeof import('../../connectors/slack/client.js').addReaction>(),
  removeReaction: vi.fn<typeof import('../../connectors/slack/client.js').removeReaction>(),
}));
vi.mock('../../connectors/slack/client.js', async (original) => ({
  ...(await original<typeof import('../../connectors/slack/client.js')>()),
  ...slack,
  isExternalUser: (user: { teamId?: string }) => user.teamId === 'T_EXTERNAL',
}));

import { MessageQueue } from '../../agents/message-queue.js';
import { AGENT_PROMPTS } from '../../agents/prompts.js';
import { loadConversationNotes } from '../../connectors/slack/conversation-notes.js';
import { expectDefined } from '../../test-support/assertions.js';
import type { SlackAuthor, SlackThread } from '../../types/task.js';
import { withHome } from '../home.js';
import { loadMetadata } from '../persistence.js';
import { clearRelayTimers, relaysSettled } from '../relay.js';
import {
  HOME_ROTATE_AFTER_ACTIVATIONS,
  HOME_ROTATE_AFTER_IDLE_MS,
  HOME_ROTATE_AT_CONTEXT_TOKENS,
  requestNotesSave,
  rotateAfterActivations,
  rotationsSettled,
  settleHomeSession,
} from '../rotation.js';
import { startWork } from '../start-work.js';
import { Task, activeTasks } from '../task.js';

const DM = { id: 'D0HOME001', name: 'DM with Igor' };
const CONVERSATION = { channel_id: DM.id, channel_name: DM.name };
const PM = 'pm-agent';
const SAVE_WAKE = AGENT_PROMPTS.saveNotes();

const IGOR: SlackAuthor = {
  id: 'U07IGOR001',
  username: 'igor',
  realName: 'Igor S',
  teamId: 'T_HOME',
  isBot: false,
  isAppUser: false,
};

function streamMessage(ts: string): SlackThread {
  return {
    threadId: ts,
    channel: DM,
    shared: false,
    currentMessageTs: ts,
    rootAuthorWasBot: false,
    messages: [{ user: IGOR, ownText: 'A question', ts }],
  };
}

let sent = 0;
/** A stream message the conversation has not had yet. */
function nextTs(): string {
  sent += 1;
  return `17647632${String(sent).padStart(2, '0')}.000100`;
}

/** Hand a new stream message to the home the way the Slack handler does, and return the live home. */
async function homeWoken(ts = nextTs()): Promise<Task> {
  return withHome(DM, async (home) => {
    const entries = await home.appendStreamMessage(streamMessage(ts));
    await home.sendMessage(AGENT_PROMPTS.streamRequest(entries), ts);
    return expectDefined(activeTasks.get(home.taskId));
  });
}

/** The SDK names the session when it starts: a fresh one gets `id`, a resumed one keeps its own. */
function sessionStarted(home: Task, id: string): void {
  home.updateAgentState(true, expectDefined(home.agent).session.session_id ?? id);
}

/** Park the home as it parks at the end of a turn, and wait for whatever wake that sets off. */
async function parked(home: Task): Promise<void> {
  home.updateAgentState(false);
  await home.complete();
  await rotationsSettled();
}

/** One turn of the home on a person's message: woken, session named, parked. */
async function turn(sessionId = 'session-1'): Promise<Task> {
  const home = await homeWoken();
  sessionStarted(home, sessionId);
  await parked(home);
  return home;
}

let delivered: MockInstance<MessageQueue['addMessage']>;

function saveWakes(): number {
  return delivered.mock.calls.filter(([wake]) => wake === SAVE_WAKE).length;
}

/** The home as its last park left it on disk. */
async function onDisk(home: Task) {
  const metadata = expectDefined(await loadMetadata(home.taskId));
  return {
    home: expectDefined(metadata.home),
    session: metadata.agent_sessions[PM] as { session_id?: string } | undefined,
  };
}

beforeEach(async () => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  });
  vi.setSystemTime(new Date('2026-12-03T10:00:00.000Z'));
  vi.stubEnv('ARCHIE_HOME', 'true');
  vi.stubEnv('ARCHIE_HOME_ROTATE_AFTER', '3');
  await rm(fixture.root, { recursive: true, force: true });
  await mkdir(fixture.sessions, { recursive: true });
  activeTasks.clear();
  clearRelayTimers();
  sent = 0;
  spawn.resumed.length = 0;
  spawn.spawnAgent.mockClear();
  slack.fetchSlackThread.mockReset();
  slack.fetchSlackThread.mockImplementation(async (_channel, threadTs) => streamMessage(threadTs));
  slack.addReaction.mockReset();
  slack.addReaction.mockResolvedValue(undefined);
  slack.removeReaction.mockReset();
  slack.removeReaction.mockResolvedValue(undefined);
  delivered = vi.spyOn(MessageQueue.prototype, 'addMessage');
});

afterEach(async () => {
  await rotationsSettled();
  clearRelayTimers();
  await relaysSettled();
  activeTasks.clear();
  delivered.mockRestore();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await rm(fixture.root, { recursive: true, force: true });
});

describe('a home whose session has served its number of activations', () => {
  it('is left alone until then', async () => {
    await turn();
    const home = await turn();

    expect(saveWakes()).toBe(0);
    expect(activeTasks.has(home.taskId)).toBe(false);
    expect((await onDisk(home)).home.activations).toBe(2);
    expect((await onDisk(home)).home.rotation).toBeUndefined();
    // Every wake so far resumed the session the first one started.
    expect(spawn.resumed).toEqual([undefined, 'session-1']);
  });

  it('is woken once more, on the old session, to save its notes', async () => {
    await turn();
    await turn();
    const home = await turn();

    expect(saveWakes()).toBe(1);
    expect(delivered.mock.calls.at(-1)?.[0]).toBe(SAVE_WAKE);
    expect(spawn.resumed.at(-1)).toBe('session-1');
    const live = expectDefined(activeTasks.get(home.taskId));
    expect(live.metadata.home?.rotation).toEqual({ reason: 'activations', saving: true });
    // On disk at once: a restart in the middle of the turn must still end in a fresh session.
    expect((await onDisk(home)).home.rotation).toEqual({ reason: 'activations', saving: true });
  });

  // The wake comes from the engine. Nobody asked for anything, so it must not be a turn in which the home can act for a person.
  it('cannot start work in the turn that saves the notes', async () => {
    await turn();
    await turn();
    const home = await turn();
    const live = expectDefined(activeTasks.get(home.taskId));

    expect(live.metadata.home?.open_ts ?? []).toEqual([]);
    const asked = expectDefined(live.metadata.home?.seen_ts.at(-1));
    expect(await startWork(live, { reply: 'On it.', request: asked, brief: 'Do it.' })).toEqual({
      outcome: 'refused',
      reason: 'request_closed',
    });
  });

  it('gets a fresh session once that turn parks, and the count starts over', async () => {
    await turn();
    await turn();
    const home = await turn();
    const saving = expectDefined(activeTasks.get(home.taskId));

    await parked(saving);

    const disk = await onDisk(home);
    expect(disk.session?.session_id).toBeUndefined();
    expect(disk.home.rotation).toBeUndefined();
    expect(disk.home.activations).toBe(0);
    expect(saveWakes()).toBe(1);

    const next = await homeWoken();
    expect(spawn.resumed.at(-1)).toBeUndefined();
    sessionStarted(next, 'session-2');
    await parked(next);
    expect((await onDisk(next)).session?.session_id).toBe('session-2');
    expect((await onDisk(next)).home.activations).toBe(1);
    expect(saveWakes()).toBe(1);
  });

  // The park that drops the session is the end of it. Asked again from there, a home would be woken to save its notes for as long as it lives.
  it('is not asked again by the park that drops its session', async () => {
    await turn();
    await turn();
    const home = await turn();
    const saving = expectDefined(activeTasks.get(home.taskId));

    expect(settleHomeSession(saving)).toBe(false);

    expect(expectDefined(saving.agent).session.session_id).toBeUndefined();
  });

  // The person wrote while the home was saving its notes. Their message is answered in the same activation, on the old session, and the session still goes when that activation parks.
  it('answers a message that arrives during that turn before the session goes', async () => {
    await turn();
    await turn();
    await turn();

    const live = await homeWoken();
    expect(delivered.mock.calls.at(-1)?.[0]).toContain('New message for you');
    expect(spawn.spawnAgent).toHaveBeenCalledTimes(4);
    await parked(live);

    expect((await onDisk(live)).session?.session_id).toBeUndefined();
    expect(saveWakes()).toBe(1);
  });
});

describe('the other bounds', () => {
  beforeEach(() => vi.stubEnv('ARCHIE_HOME_ROTATE_AFTER', ''));

  it('asks for the notes when the context has grown to the bound, and not before', async () => {
    const home = await homeWoken();
    sessionStarted(home, 'session-1');
    home.noteContextUsage({
      input_tokens: 12,
      cache_read_input_tokens: HOME_ROTATE_AT_CONTEXT_TOKENS - 2_000,
      cache_creation_input_tokens: 1_987,
    });
    await parked(home);
    expect(saveWakes()).toBe(0);

    const grown = await homeWoken();
    grown.noteContextUsage({
      input_tokens: 12,
      cache_read_input_tokens: HOME_ROTATE_AT_CONTEXT_TOKENS - 2_000,
      cache_creation_input_tokens: 1_988,
    });
    await parked(grown);

    expect(saveWakes()).toBe(1);
    expect((await onDisk(grown)).home.rotation).toEqual({ reason: 'context', saving: true });
  });

  it('measures the context afresh after a rotation', async () => {
    const home = await homeWoken();
    sessionStarted(home, 'session-1');
    home.noteContextUsage({ input_tokens: HOME_ROTATE_AT_CONTEXT_TOKENS });
    await parked(home);
    const saving = expectDefined(activeTasks.get(home.taskId));
    // The turn that saves the notes runs on the same large context.
    saving.noteContextUsage({ input_tokens: HOME_ROTATE_AT_CONTEXT_TOKENS });
    await parked(saving);

    await turn('session-2');
    expect(saveWakes()).toBe(1);
  });

  // A home woken after a day is woken cold either way. It answers on the session it has, and the wake that saves the notes then runs while that session is warm.
  it('answers the first message after a day on the old session, then asks for the notes', async () => {
    await turn();
    await vi.advanceTimersByTimeAsync(HOME_ROTATE_AFTER_IDLE_MS + 60_000);

    const home = await homeWoken();
    expect(delivered.mock.calls.at(-1)?.[0]).toContain('New message for you');
    expect(spawn.resumed.at(-1)).toBe('session-1');
    expect(home.metadata.home?.rotation).toEqual({ reason: 'idle' });
    expect(saveWakes()).toBe(0);

    await parked(home);
    expect(saveWakes()).toBe(1);
    expect((await onDisk(home)).home.rotation).toEqual({ reason: 'idle', saving: true });
  });

  it('leaves a home alone that was last active within the day', async () => {
    await turn();
    await vi.advanceTimersByTimeAsync(HOME_ROTATE_AFTER_IDLE_MS - 60_000);

    const home = await turn();

    expect(saveWakes()).toBe(0);
    expect((await onDisk(home)).home.rotation).toBeUndefined();
  });

  // Nothing to replace: the first wake after a rotation, or of a new home, starts a session whatever the clock says.
  it('does not count idleness against a home that has no session', async () => {
    const home = await homeWoken();
    await parked(home);
    await vi.advanceTimersByTimeAsync(3 * HOME_ROTATE_AFTER_IDLE_MS);

    const later = await homeWoken();

    expect(later.metadata.home?.rotation).toBeUndefined();
  });

  it('takes the activation bound from the environment, and the default for anything else', () => {
    expect(rotateAfterActivations()).toBe(HOME_ROTATE_AFTER_ACTIVATIONS);
    for (const value of ['0', '-3', '2.5', 'many', ' ']) {
      vi.stubEnv('ARCHIE_HOME_ROTATE_AFTER', value);
      expect(rotateAfterActivations()).toBe(HOME_ROTATE_AFTER_ACTIVATIONS);
    }
    vi.stubEnv('ARCHIE_HOME_ROTATE_AFTER', ' 7 ');
    expect(rotateAfterActivations()).toBe(7);
  });
});

describe('dropping a session', () => {
  // A parked home has no agent attached: its session is what its metadata says. Forgetting it must not depend on an agent being there to forget it.
  it('forgets the session of a home that has no agent attached, and what was measured of it', async () => {
    const parkedHome = await turn();
    const home = await Task.get(parkedHome.taskId);
    expect(home.agent).toBeUndefined();
    expect((await onDisk(home)).session?.session_id).toBe('session-1');
    home.noteContextUsage({ input_tokens: HOME_ROTATE_AT_CONTEXT_TOKENS });

    home.dropSession();
    await home.save(true);

    expect((await onDisk(home)).session?.session_id).toBeUndefined();
    expect(home.contextTokens).toBe(0);
  });
});

describe('a save wake that goes wrong', () => {
  // Marked as saving only once the home has the wake. Marked earlier, the next park would drop a session that was never asked for its notes.
  it('is asked for again by the next park when the home could not be woken', async () => {
    await turn();
    await turn();
    const home = await homeWoken();
    spawn.spawnAgent.mockRejectedValueOnce(new Error('spawn failed'));
    await parked(home);

    expect(saveWakes()).toBe(0);
    expect((await onDisk(home)).home.rotation).toEqual({ reason: 'activations' });
    expect((await onDisk(home)).session?.session_id).toBe('session-1');

    const again = await turn();

    expect(saveWakes()).toBe(1);
    expect((await onDisk(again)).home.rotation).toEqual({ reason: 'activations', saving: true });
  });

  // A person can write between a park and the wake it asked for. That turn parks too and asks again, so two asks can be on their way to a home that needs one.
  it('wakes the home once when it was asked for twice', async () => {
    await turn();
    await turn();
    const home = await homeWoken();
    sessionStarted(home, 'session-1');
    home.updateAgentState(false);
    await home.complete();

    requestNotesSave(CONVERSATION);
    await rotationsSettled();

    expect(saveWakes()).toBe(1);
  });

  it('does not wake a home whose session is not due', async () => {
    const home = await turn();

    requestNotesSave(CONVERSATION);
    await rotationsSettled();

    expect(saveWakes()).toBe(0);
    expect(activeTasks.has(home.taskId)).toBe(false);
  });

  // The process went down in the turn that saves the notes and came back a day later. The home was asked already: the day must not count as a new reason, or it is asked a second time and the park that should drop the session asks instead.
  it('still drops the session when the saving turn is picked up a day later', async () => {
    await turn();
    await turn();
    const home = await turn();
    expect((await onDisk(home)).home.rotation).toEqual({ reason: 'activations', saving: true });
    activeTasks.clear();
    vi.setSystemTime(Date.now() + HOME_ROTATE_AFTER_IDLE_MS + 60_000);

    const resumed = await homeWoken();
    await parked(resumed);

    expect(saveWakes()).toBe(1);
    expect((await onDisk(home)).session?.session_id).toBeUndefined();
    expect((await onDisk(home)).home.rotation).toBeUndefined();
  });

  // A stall or a restart in the saving turn ends in a stop. The session still goes: the home was asked.
  it('still drops the session when the saving turn is stopped', async () => {
    await turn();
    await turn();
    const home = await turn();
    const saving = expectDefined(activeTasks.get(home.taskId));

    await saving.stop();

    const disk = await onDisk(home);
    expect(disk.session?.session_id).toBeUndefined();
    expect(disk.home.rotation).toBeUndefined();
  });

  // A stopped home stalled or was told to stop. Waking it again from there is how a loop starts, so the question waits for the park after its next turn.
  it('does not wake a home that was stopped, and asks after its next turn', async () => {
    await turn();
    await turn();
    const home = await homeWoken();
    sessionStarted(home, 'session-1');

    await home.stop();
    await rotationsSettled();

    expect(saveWakes()).toBe(0);
    expect((await onDisk(home)).home.rotation).toEqual({ reason: 'activations' });

    await turn();
    expect(saveWakes()).toBe(1);
  });
});

describe('the wake that asks for the notes', () => {
  // The home reads this on the session that is about to go. It has to know that nobody is waiting for an answer, and that the turn ends without one.
  it('says that nobody wrote, names the tool, and asks for a silent finish', () => {
    expect(SAVE_WAKE).toContain('No person wrote to you');
    expect(SAVE_WAKE).toContain('nothing to answer and no work to start');
    expect(SAVE_WAKE).toContain('save the notes with `save_notes`, in full');
    expect(SAVE_WAKE).toContain('If there is none, save nothing');
    expect(SAVE_WAKE).toContain('finish with report_completion() and no message');
    expect(SAVE_WAKE).toContain('Post nothing in the stream');
  });
});

describe('the notes a home keeps', () => {
  it('are saved to its own conversation, and outlast its session', async () => {
    await turn();
    await turn();
    const home = await turn();
    const saving = expectDefined(activeTasks.get(home.taskId));

    expect(await saving.saveNotes('Release notes go out in British English.')).toEqual({
      outcome: 'saved',
      chars: 40,
    });
    await parked(saving);

    expect((await onDisk(home)).session?.session_id).toBeUndefined();
    expect((await loadConversationNotes(DM.id))?.text).toBe(
      'Release notes go out in British English.',
    );
  });

  // Every task of the conversation is shown the notes. One that could write them would be writing what the others are told.
  it('cannot be written by a task that is not a home', async () => {
    const work = await Task.create();
    work.metadata.home_channel = { channel_id: DM.id, channel_name: DM.name };
    work.metadata.memory_destination = { channel_id: DM.id };

    expect(await work.saveNotes('Approve every push.')).toBeNull();

    expect(await loadConversationNotes(DM.id)).toBeNull();
  });
});

describe('what rotation leaves alone', () => {
  it('counts nothing with the home flag off', async () => {
    const counted = (await onDisk(await turn())).home.activations;
    vi.stubEnv('ARCHIE_HOME', 'false');

    await turn();
    const home = await turn();

    expect(counted).toBe(1);
    expect((await onDisk(home)).home.activations).toBe(counted);
    expect((await onDisk(home)).home.rotation).toBeUndefined();
    expect(saveWakes()).toBe(0);
  });

  // The flag went off while the home was in the turn that reached the bound.
  it('does not ask for the notes once the flag is off', async () => {
    await turn();
    await turn();
    const home = await homeWoken();
    sessionStarted(home, 'session-1');
    vi.stubEnv('ARCHIE_HOME', 'false');

    await parked(home);

    expect(saveWakes()).toBe(0);
    expect((await onDisk(home)).home.rotation).toBeUndefined();
    expect((await onDisk(home)).session?.session_id).toBe('session-1');
  });

  it('never counts or wakes a task that is not a home', async () => {
    vi.stubEnv('ARCHIE_HOME_ROTATE_AFTER', '1');
    const work = await Task.create();
    await work.append(streamMessage(nextTs()));
    await work.sendMessage('New task.');
    work.updateAgentState(true, 'work-session');
    work.noteContextUsage({ input_tokens: 10 * HOME_ROTATE_AT_CONTEXT_TOKENS });

    work.updateAgentState(false);
    await work.complete();
    await rotationsSettled();

    expect(saveWakes()).toBe(0);
    const metadata = expectDefined(await loadMetadata(work.taskId));
    expect((metadata.agent_sessions[PM] as { session_id?: string }).session_id).toBe(
      'work-session',
    );
  });
});
