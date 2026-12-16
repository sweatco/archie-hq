/**
 * Tests for the operator trigger surface's handling of `pending` proposals.
 *
 * Two gaps this pins down. (1) `PATCH /api/triggers/:id` did a single load and
 * then wrote, so a user Approve landing mid-flight was undone — the write stamped
 * the file back to `pending` with the operator's prompt, leaving a trigger the
 * scheduler was firing while every listing called it "awaiting approval". The
 * agent path guards this; the operator path did not. (2) A trigger resolution that
 * changed nothing (approving something already enabled, denying a proposal since
 * approved) answered `{ok:true}`, telling the operator the opposite of what
 * happened, while docs/architecture/triggers.md promises the two surfaces resolve
 * equivalently.
 *
 * Drives the real Express handlers captured from the mounted router.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../slack/client.js', () => ({
  initSlackClient: vi.fn(),
  updateMessage: vi.fn().mockResolvedValue(undefined),
  getBotUserId: vi.fn(),
  fetchSlackThread: vi.fn(),
  getBotId: vi.fn(),
  addReaction: vi.fn().mockResolvedValue(undefined),
  setSlackDryRun: vi.fn(),
  getUserInfo: vi.fn(),
  isExternalUser: vi.fn().mockReturnValue(false),
  isChannelShared: vi.fn(),
  postEphemeral: vi.fn(),
  getSlackClient: vi.fn(),
  cleanSlackText: vi.fn((s: string) => s),
}));
vi.mock('../slack/channel-canvas.js', () => ({ ensureChannelCanvas: vi.fn() }));
vi.mock('../slack/title.js', () => ({ setAssistantThreadTitle: vi.fn() }));
vi.mock('../../tasks/title-generator.js', () => ({
  generateTitleAndSync: () => Promise.resolve(),
}));
vi.mock('../../system/shutdown.js', () => ({ getIsShuttingDown: vi.fn().mockReturnValue(false) }));
vi.mock('../../system/event-bus.js', () => ({
  onEvent: vi.fn(),
  offEvent: vi.fn(),
  emitEvent: vi.fn(),
}));
// `trigger-scheduler.js` is loaded for real (importActual below), and its import
// chain now reaches `channel-store.ts`, which reads WORKDIR at module scope.
vi.mock('../../system/workdir.js', () => ({
  SESSIONS_DIR: '/tmp/sessions',
  WORKDIR: '/tmp/workdir',
}));
vi.mock('../../tasks/task.js', () => ({ Task: { get: vi.fn() }, activeTasks: new Map() }));
const { findTaskOnDisk } = vi.hoisted(() => ({
  findTaskOnDisk: vi.fn((id: string) => (id.startsWith('task-') ? id : undefined)),
}));
vi.mock('../../tasks/persistence.js', () => ({
  findTaskByThread: vi.fn(),
  readKnowledgeLog: vi.fn(),
  loadMetadata: vi.fn(),
  appendCliMessage: vi.fn(),
  readEvents: vi.fn(),
  findTaskOnDisk,
}));
vi.mock('../../system/logger.js', () => ({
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
const { cancelReminder } = vi.hoisted(() => ({ cancelReminder: vi.fn() }));
vi.mock('../../system/reminder-scheduler.js', () => ({ cancelReminder }));

const { loadTrigger, saveTrigger, listTriggers, deleteTrigger } = vi.hoisted(() => ({
  loadTrigger: vi.fn<typeof import('../../system/trigger-store.js').loadTrigger>(),
  saveTrigger: vi.fn().mockResolvedValue(undefined),
  listTriggers: vi.fn().mockResolvedValue([]),
  deleteTrigger: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../system/trigger-store.js', () => ({
  loadTrigger,
  saveTrigger,
  listTriggers,
  deleteTrigger,
  // Faithful stand-in for the real store helper: the CAS itself is pinned
  // against the real filesystem in trigger-store-concurrency.test.ts, so what
  // matters here is only that a caller's mutate is applied to what loadTrigger
  // returns and that the three outcomes come back.
  withdrawPendingTrigger: vi.fn(async (id: string) => {
    const t = await loadTrigger(id);
    if (!t) return { outcome: 'gone' };
    if (t.status !== 'pending') return { outcome: 'resolved', status: t.status };
    await deleteTrigger(id);
    return { outcome: 'withdrawn' };
  }),
  updatePendingTrigger: vi.fn(async (id: string, mutate: (t: Trigger) => void) => {
    const t = await loadTrigger(id);
    if (!t) return { outcome: 'gone' };
    if (t.status !== 'pending') return { outcome: 'resolved', status: t.status };
    mutate(t);
    t.updated_at = new Date().toISOString();
    await saveTrigger(t);
    return { outcome: 'updated', trigger: t };
  }),
  updateLiveTrigger: vi.fn(async (id: string, mutate: (t: Trigger) => void) => {
    const t = await loadTrigger(id);
    if (!t || t.status === 'pending') return null;
    mutate(t);
    await saveTrigger(t);
    return t;
  }),
}));

const { announceTriggerChange, indexTrigger, deindexTrigger } = vi.hoisted(() => ({
  announceTriggerChange: vi.fn().mockResolvedValue(undefined),
  indexTrigger: vi.fn(),
  deindexTrigger: vi.fn(),
}));
vi.mock('../../system/trigger-scheduler.js', async (importActual) => {
  const actual = await importActual<typeof import('../../system/trigger-scheduler.js')>();
  return { ...actual, announceTriggerChange, indexTrigger, deindexTrigger };
});

import type { Application, Request, Response } from 'express';
import { mountApiRoutes } from '../api/routes.js';
import { Task } from '../../tasks/task.js';
import { emitEvent } from '../../system/event-bus.js';
import type { Trigger } from '../../types/trigger.js';
import { expectDefined } from '../../test-support/assertions.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setInputServices } from '../../incoming/access.js';
import { IncomingStore } from '../../incoming/store.js';
import type { Input } from '../../incoming/types.js';

const TASK_ID = 'task-1';

type RouteHandler = (req: Request, res: Response) => Promise<void>;

function captureRoute(path: string, method: 'get' | 'post' | 'patch' | 'delete'): RouteHandler {
  const fakeApp = { use: vi.fn() };
  mountApiRoutes(fakeApp as unknown as Application);
  const router = expectDefined(fakeApp.use.mock.calls[0])[1] as {
    stack: Array<{
      route?: {
        path: string;
        methods: Record<string, boolean>;
        stack: Array<{ handle: RouteHandler }>;
      };
    }>;
  };
  const layer = router.stack.find((l) => l.route?.path === path && l.route.methods[method]);
  return expectDefined(layer?.route?.stack[0]).handle;
}

function makeRes() {
  const res = { status: vi.fn(), json: vi.fn() };
  res.status.mockReturnValue(res);
  return res as unknown as Response & {
    status: ReturnType<typeof vi.fn>;
    json: ReturnType<typeof vi.fn>;
  };
}

const TRIGGER_ID = 'trg-20260729-1056-pending';

function pending(over: Partial<Trigger> = {}): Trigger {
  return {
    id: TRIGGER_ID,
    status: 'pending',
    created_by: 'U1',
    created_at: '2026-07-29T10:56:00.000Z',
    proposed_in_task: 'task-1',
    binding: { type: 'channel', channel_id: 'C1', channel_name: 'growth-operations' },
    conditions: [
      { type: 'schedule', tz: 'UTC', next_run_at: '2026-07-30T08:00:00.000Z', cron: '0 9 * * *' },
    ],
    action: { prompt: 'ORIGINAL' },
    ...over,
  } as Trigger;
}

beforeEach(() => {
  vi.clearAllMocks();
  saveTrigger.mockResolvedValue(undefined);
  announceTriggerChange.mockResolvedValue(undefined);
});

describe('PATCH /triggers/:id — pending proposals', () => {
  it("refuses a status change on a proposal — approval is the user's act", async () => {
    loadTrigger.mockResolvedValue(pending());
    const route = captureRoute('/triggers/:id', 'patch');
    const res = makeRes();

    await route(
      { params: { id: TRIGGER_ID }, body: { status: 'enabled' } } as unknown as Request,
      res,
    );

    expect(res.status).toHaveBeenCalledWith(409);
    expect(saveTrigger).not.toHaveBeenCalled();
  });

  it('abandons the edit when the user approves mid-flight, instead of reverting to pending', async () => {
    loadTrigger
      .mockResolvedValueOnce(pending())
      .mockResolvedValueOnce(pending({ status: 'enabled' }));
    const route = captureRoute('/triggers/:id', 'patch');
    const res = makeRes();

    await route(
      {
        params: { id: TRIGGER_ID },
        body: { action_prompt: 'OPERATOR EDIT' },
      } as unknown as Request,
      res,
    );

    expect(saveTrigger).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0]).toMatchObject({ ok: false, stale: true });
  });

  it('applies the edit to the re-read object and renews the GC clock', async () => {
    loadTrigger.mockResolvedValue(pending());
    const route = captureRoute('/triggers/:id', 'patch');
    const res = makeRes();

    await route(
      {
        params: { id: TRIGGER_ID },
        body: { action_prompt: 'OPERATOR EDIT' },
      } as unknown as Request,
      res,
    );

    const saved = saveTrigger.mock.calls[0][0] as Trigger;
    expect(saved.status).toBe('pending');
    expect(saved.action.prompt).toBe('OPERATOR EDIT');
    expect(saved.updated_at).toBeDefined();
    // Not running, so nothing is announced to the bound channel.
    expect(announceTriggerChange).not.toHaveBeenCalled();
  });

  it('reports a withdrawal that lands mid-flight rather than recreating the proposal', async () => {
    // The third outcome of the store helper, and the one that used to be
    // reachable only by writing a record the user had just withdrawn.
    loadTrigger.mockResolvedValueOnce(pending()).mockResolvedValueOnce(null);
    const route = captureRoute('/triggers/:id', 'patch');
    const res = makeRes();

    await route(
      {
        params: { id: TRIGGER_ID },
        body: { action_prompt: 'OPERATOR EDIT' },
      } as unknown as Request,
      res,
    );

    expect(saveTrigger).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0]).toMatchObject({ ok: false, stale: true });
    expect(res.json.mock.calls[0][0]).toHaveProperty('error', expect.stringMatching(/withdrawn/i));
  });

  it('never deindexes on the pending path — a pending trigger is not in the index', async () => {
    // The call that used to sit here ran AFTER an await, so an Approve completing
    // inside that window had already indexed the trigger and this evicted it,
    // silently, until the next restart.
    loadTrigger.mockResolvedValue(pending());
    const route = captureRoute('/triggers/:id', 'patch');
    const res = makeRes();

    await route(
      {
        params: { id: TRIGGER_ID },
        body: { action_prompt: 'OPERATOR EDIT' },
      } as unknown as Request,
      res,
    );

    expect(deindexTrigger).not.toHaveBeenCalled();
  });

  it('DELETE withdraws a pending proposal under the lock, and refuses one approved meanwhile', async () => {
    const route = captureRoute('/triggers/:id', 'delete');
    loadTrigger.mockResolvedValue(pending());
    let res = makeRes();
    await route({ params: { id: TRIGGER_ID } } as unknown as Request, res);
    expect(deleteTrigger).toHaveBeenCalledWith(TRIGGER_ID);
    expect(announceTriggerChange).not.toHaveBeenCalled();

    vi.clearAllMocks();
    loadTrigger
      .mockResolvedValueOnce(pending())
      .mockResolvedValueOnce(pending({ status: 'enabled' }));
    res = makeRes();
    await route({ params: { id: TRIGGER_ID } } as unknown as Request, res);
    expect(deleteTrigger).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
  });

  it('still announces an edit to a live trigger', async () => {
    loadTrigger.mockResolvedValue(pending({ status: 'enabled' }));
    const route = captureRoute('/triggers/:id', 'patch');
    const res = makeRes();

    await route(
      { params: { id: TRIGGER_ID }, body: { action_prompt: 'edit' } } as unknown as Request,
      res,
    );

    expect(saveTrigger).toHaveBeenCalledOnce();
    expect(announceTriggerChange).toHaveBeenCalledOnce();
  });
});

describe('POST /tasks/:id/approve — trigger resolutions report the truth', () => {
  it('answers 409 when a denial was refused because the trigger is already live', async () => {
    const task = {
      handleTriggerDenial: vi
        .fn()
        .mockResolvedValue({ outcome: 'already_live', status: 'enabled' }),
    };
    vi.mocked(Task.get).mockResolvedValue(task as unknown as Task);
    const route = captureRoute('/tasks/:id/approve', 'post');
    const res = makeRes();

    await route(
      {
        params: { id: 'task-1' },
        body: { type: 'trigger', approve: false, ref: TRIGGER_ID },
      } as unknown as Request,
      res,
    );

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0]).toMatchObject({
      ok: false,
      stale: true,
      outcome: 'already_live',
    });
    expect(res.json.mock.calls[0][0]).toHaveProperty(
      'error',
      expect.stringMatching(/running\. Pause or delete it instead/),
    );
  });

  it('does not tell the operator to pause a refused deny on a trigger that is already paused', async () => {
    const task = {
      handleTriggerDenial: vi.fn().mockResolvedValue({ outcome: 'already_live', status: 'paused' }),
    };
    vi.mocked(Task.get).mockResolvedValue(task as unknown as Task);
    const route = captureRoute('/tasks/:id/approve', 'post');
    const res = makeRes();

    await route(
      {
        params: { id: 'task-1' },
        body: { type: 'trigger', approve: false, ref: TRIGGER_ID },
      } as unknown as Request,
      res,
    );

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0]).toHaveProperty(
      'error',
      expect.stringMatching(/currently paused\. Delete it if you want it gone/),
    );
    expect(res.json.mock.calls[0][0]).not.toHaveProperty('error', expect.stringMatching(/Pause/));
  });

  it('answers 409 when an approval enabled nothing', async () => {
    const task = { handleTriggerApproval: vi.fn().mockResolvedValue(null) };
    vi.mocked(Task.get).mockResolvedValue(task as unknown as Task);
    const route = captureRoute('/tasks/:id/approve', 'post');
    const res = makeRes();

    await route(
      {
        params: { id: 'task-1' },
        body: { type: 'trigger', approve: true, ref: TRIGGER_ID },
      } as unknown as Request,
      res,
    );

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0]).toMatchObject({ ok: false, stale: true });
  });

  it('clears the CLI prompt when an approval was settled elsewhere', async () => {
    // The CLI matches only on `approval:resolved`. Returning 409 without it left
    // the prompt in the pending list for the rest of the session, reproducing the
    // same error on every further keypress — on main this path answered ok and
    // cleared.
    vi.mocked(Task.get).mockResolvedValue({
      handleTriggerApproval: vi.fn().mockResolvedValue(null),
    } as unknown as Task);
    loadTrigger.mockResolvedValue(pending({ status: 'enabled' }));
    const route = captureRoute('/tasks/:id/approve', 'post');
    const res = makeRes();

    await route(
      {
        params: { id: TASK_ID },
        body: { type: 'trigger', approve: true, ref: TRIGGER_ID },
      } as unknown as Request,
      res,
    );

    expect(res.status).toHaveBeenCalledWith(409);
    expect(emitEvent).toHaveBeenCalledWith('approval:resolved', TASK_ID, {
      type: 'trigger',
      approve: true,
    });
  });

  it('KEEPS the CLI prompt when the proposal is still pending — the operator can retry', async () => {
    // Opposite of the case above: clearing the prompt would remove the way to approve it later.
    vi.mocked(Task.get).mockResolvedValue({
      handleTriggerApproval: vi.fn().mockResolvedValue(null),
    } as unknown as Task);
    loadTrigger.mockResolvedValue(pending());
    const route = captureRoute('/tasks/:id/approve', 'post');
    const res = makeRes();

    await route(
      {
        params: { id: TASK_ID },
        body: { type: 'trigger', approve: true, ref: TRIGGER_ID },
      } as unknown as Request,
      res,
    );

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0]).toMatchObject({ stillPending: true });
    expect(res.json.mock.calls[0][0]).toHaveProperty(
      'error',
      expect.stringMatching(/could not be confirmed/i),
    );
    expect(emitEvent).not.toHaveBeenCalledWith('approval:resolved', TASK_ID, expect.anything());
  });

  it('clears the CLI prompt when a denial was refused — the question is settled', async () => {
    vi.mocked(Task.get).mockResolvedValue({
      handleTriggerDenial: vi
        .fn()
        .mockResolvedValue({ outcome: 'already_live', status: 'enabled' }),
    } as unknown as Task);
    const route = captureRoute('/tasks/:id/approve', 'post');
    const res = makeRes();

    await route(
      {
        params: { id: TASK_ID },
        body: { type: 'trigger', approve: false, ref: TRIGGER_ID },
      } as unknown as Request,
      res,
    );

    expect(res.status).toHaveBeenCalledWith(409);
    expect(emitEvent).toHaveBeenCalledWith('approval:resolved', TASK_ID, {
      type: 'trigger',
      approve: false,
    });
  });

  it('answers ok when a denial really withdrew the proposal', async () => {
    const task = { handleTriggerDenial: vi.fn().mockResolvedValue({ outcome: 'withdrawn' }) };
    vi.mocked(Task.get).mockResolvedValue(task as unknown as Task);
    const route = captureRoute('/tasks/:id/approve', 'post');
    const res = makeRes();

    await route(
      {
        params: { id: 'task-1' },
        body: { type: 'trigger', approve: false, ref: TRIGGER_ID },
      } as unknown as Request,
      res,
    );

    expect(res.json).toHaveBeenCalledWith({ ok: true });
  });
});

describe('GET /triggers — operator visibility', () => {
  it('returns a pending proposal from the DETAIL endpoint too, not a 404', async () => {
    // The list endpoint and the detail endpoint filtered pending separately, and
    // only the list one was covered. An operator who can see a proposal in the
    // list but 404s on its detail cannot inspect what they are about to withdraw.
    loadTrigger.mockResolvedValue(pending());
    const route = captureRoute('/triggers/:id', 'get');
    const res = makeRes();

    await route({ params: { id: TRIGGER_ID } } as unknown as Request, res);

    expect(res.status).not.toHaveBeenCalledWith(404);
    expect(res.json.mock.calls[0][0]).toMatchObject({ trigger: { status: 'pending' } });
  });

  it('includes pending proposals, so an unapproved one is inspectable from here', async () => {
    listTriggers.mockResolvedValue([pending(), pending({ id: 'trg-live', status: 'enabled' })]);
    const route = captureRoute('/triggers', 'get');
    const res = makeRes();

    await route({ query: {} } as unknown as Request, res);

    const body = res.json.mock.calls[0][0] as {
      triggers: Array<{ id: string; status: string }>;
      total: number;
    };
    expect(body.triggers.map((t) => t.status)).toContain('pending');
    expect(body.total).toBe(2);
  });
});

describe('DELETE /tasks/:id/reminder — the operator off switch', () => {
  it('answers 404 for an unknown task, like GET /tasks/:id — not a 500', async () => {
    // Task.get throws for a missing task, which surfaced as
    // 500 "Failed to cancel reminder" and read as a server fault rather than a bad id.
    findTaskOnDisk.mockReturnValueOnce(undefined);
    const route = captureRoute('/tasks/:id/reminder', 'delete');
    const res = makeRes();

    await route({ params: { id: 'task-does-not-exist' } } as unknown as Request, res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(cancelReminder).not.toHaveBeenCalled();
  });

  it('cancels an armed reminder and reports what it cancelled', async () => {
    const reminder = {
      trigger_at: '2026-08-01T05:00:00.000Z',
      reason: 'r',
      cron: '0 5,17 * * *',
      tz: 'UTC',
    };
    const task = { metadata: { reminder }, save: vi.fn().mockResolvedValue(undefined) };
    vi.mocked(Task.get).mockResolvedValue(task as unknown as Task);
    const route = captureRoute('/tasks/:id/reminder', 'delete');
    const res = makeRes();

    await route({ params: { id: 'task-20261012-1245-5b16k4' } } as unknown as Request, res);

    expect(cancelReminder).toHaveBeenCalledOnce();
    expect(task.save).toHaveBeenCalledWith(true); // flushed, so a restart cannot resurrect it
    expect(res.json).toHaveBeenCalledWith({ ok: true, cancelled: true, reminder });
  });

  it('answers 404 for an id that is not a task id, before touching the filesystem', async () => {
    const route = captureRoute('/tasks/:id/reminder', 'delete');
    const res = makeRes();

    await route({ params: { id: '../../etc' } } as unknown as Request, res);

    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('is idempotent — cancelling nothing is not an error', async () => {
    const task = { metadata: {}, save: vi.fn() };
    vi.mocked(Task.get).mockResolvedValue(task as unknown as Task);
    const route = captureRoute('/tasks/:id/reminder', 'delete');
    const res = makeRes();

    await route({ params: { id: 'task-20261012-1245-5b16k4' } } as unknown as Request, res);

    expect(res.json).toHaveBeenCalledWith({ ok: true, cancelled: false });
    expect(cancelReminder).not.toHaveBeenCalled();
  });
});

describe('POST /tasks/:id/approve — an event routine', () => {
  const REFERENCE = `${TRIGGER_ID}|a1b2c3d4e5f60718293a4b5c6d7e8f90`;

  async function resolve(approve: boolean, task: Record<string, unknown>) {
    vi.mocked(Task.get).mockResolvedValue(task as unknown as Task);
    const res = makeRes();
    await captureRoute('/tasks/:id/approve', 'post')(
      {
        params: { id: TASK_ID },
        body: { type: 'trigger', approve, ref: REFERENCE },
      } as unknown as Request,
      res,
    );
    return res;
  }

  it('approves as the operator, with the digest the reference carried', async () => {
    const task = { approveEventRoutine: vi.fn().mockResolvedValue({ status: 'approved' }) };

    const res = await resolve(true, task);

    expect(task.approveEventRoutine).toHaveBeenCalledWith(
      { kind: 'operator' },
      TRIGGER_ID,
      'a1b2c3d4e5f60718293a4b5c6d7e8f90',
    );
    expect(res.json).toHaveBeenCalledWith({ ok: true });
  });

  it('answers 409 with the reason and keeps the prompt when the approval is refused', async () => {
    const task = {
      approveEventRoutine: vi.fn().mockResolvedValue({ status: 'refused', reason: 'stale_card' }),
    };

    const res = await resolve(true, task);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0]).toMatchObject({ ok: false, stillPending: true });
    expect(res.json.mock.calls[0][0]).toHaveProperty(
      'error',
      expect.stringMatching(/was not enabled — This card is out of date/),
    );
  });

  it('calls a reference out of date when its proposal is pending as another kind of trigger', async () => {
    const task = { approveEventRoutine: vi.fn().mockResolvedValue({ status: 'not_pending' }) };
    loadTrigger.mockResolvedValue(pending());

    const res = await resolve(true, task);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0]).toHaveProperty(
      'error',
      expect.stringMatching(/was not enabled — This card is out of date/),
    );
  });

  it('asks for the reference of the approval event when given the trigger id alone', async () => {
    vi.mocked(Task.get).mockResolvedValue({
      handleTriggerApproval: vi.fn().mockResolvedValue(null),
    } as unknown as Task);
    loadTrigger.mockResolvedValue(
      pending({ conditions: [{ type: 'incoming_event', input_id: 'inp-AAAAAAAAAAAAAAAAAAAAAA' }] }),
    );
    const res = makeRes();

    await captureRoute('/tasks/:id/approve', 'post')(
      {
        params: { id: TASK_ID },
        body: { type: 'trigger', approve: true, ref: TRIGGER_ID },
      } as unknown as Request,
      res,
    );

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0]).toHaveProperty(
      'error',
      expect.stringMatching(/reference from its approval event/),
    );
    expect(res.json.mock.calls[0][0]).toHaveProperty(
      'error',
      expect.not.stringMatching(/limit was reached/),
    );
  });

  it('declines by the trigger id alone', async () => {
    const task = { handleTriggerDenial: vi.fn().mockResolvedValue({ outcome: 'withdrawn' }) };

    await resolve(false, task);

    expect(task.handleTriggerDenial).toHaveBeenCalledWith(TRIGGER_ID);
  });
});

describe('DELETE /triggers/:id — an approved event routine', () => {
  const SLACK_INPUT = 'inp-AAAAAAAAAAAAAAAAAAAAAA';
  const OPERATOR_INPUT = 'inp-CCCCCCCCCCCCCCCCCCCCCC';
  let root: string;
  let store: IncomingStore;

  function input(id: string, owner: string | null): Input {
    return {
      id,
      state: 'enabled',
      auth: 'standard_webhooks',
      secretRefs: [`sec-${id}`],
      filter: [],
      routines: [TRIGGER_ID],
      revision: 1,
      owner,
      purpose: '',
    };
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'archie-route-inputs-'));
    store = new IncomingStore(join(root, 'state.sqlite'));
    store.insertInput(input(SLACK_INPUT, 'U1'), 1000);
    store.insertInput(input(OPERATOR_INPUT, null), 1000);
    setInputServices({
      store,
      secrets: {
        create: () => Promise.reject(new Error('unused')),
        read: () => Promise.reject(new Error('unused')),
        remove: () => Promise.resolve(),
      },
    });
  });
  afterEach(() => {
    setInputServices(null);
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('deletes the inputs set up for it in Slack and keeps the operator-made one', async () => {
    loadTrigger.mockResolvedValue(
      pending({
        status: 'enabled',
        conditions: [
          { type: 'incoming_event', input_id: SLACK_INPUT },
          { type: 'incoming_event', input_id: OPERATOR_INPUT },
        ],
      }),
    );
    const res = makeRes();

    await captureRoute('/triggers/:id', 'delete')(
      { params: { id: TRIGGER_ID } } as unknown as Request,
      res,
    );

    expect(deleteTrigger).toHaveBeenCalledWith(TRIGGER_ID);
    expect(store.input(SLACK_INPUT)?.state).toBe('deleted');
    expect(store.input(OPERATOR_INPUT)?.state).toBe('enabled');
    expect(res.json).toHaveBeenCalledWith({ ok: true });
  });
});
