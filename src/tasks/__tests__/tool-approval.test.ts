/**
 * Unit tests for the MCP tool-call approval lifecycle on Task:
 * requestToolApproval / consumeToolApproval /
 * handleToolCallApproval / handleToolCallDenial.
 *
 * Calls the real prototype methods on a minimal fake task (no LLM, no SDK,
 * no Slack) — the same harness shape as merge-approval.test.ts. The properties
 * pinned here are the ones the guard depends on: the slot's presence always
 * means "a prompt exists in Slack" (a failed post clears it), one-at-a-time
 * with a 1h age-out, grants are single-use / digest-deduped / TTL-bounded, and
 * a stale or expired click resolves to a no-op instead of minting a grant.
 * The approval window's edit and the console's plain approval go through the
 * same method, so both are pinned here without any Slack shape.
 */

import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';

vi.mock('../persistence.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../persistence.js')>();
  return { ...actual, appendAgentFinding: vi.fn().mockResolvedValue(undefined) };
});

vi.mock('../../system/logger.js', () => ({
  logger: {
    system: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    plain: vi.fn(),
    slack: vi.fn(),
    agentAction: vi.fn(),
    agentFinding: vi.fn(),
    agentToSlack: vi.fn(),
  },
}));

vi.mock('../../system/event-bus.js', () => ({ emitEvent: vi.fn() }));

import type { Application, Request, Response } from 'express';
import { Task } from '../task.js';
import { mountApiRoutes } from '../../connectors/api/routes.js';
import { appendAgentFinding } from '../persistence.js';
import { emitEvent } from '../../system/event-bus.js';
import {
  APPROVAL_TTL_MS,
  PENDING_APPROVAL_TTL_MS,
  callDigest,
  editableToolApproval,
} from '../../agents/tool-approval-gate.js';
import { parseEditedInput } from '../../agents/tool-call-edit.js';
import type { TaskMetadata } from '../../types/task.js';
import { expectDefined } from '../../test-support/assertions.js';

const REQUEST = {
  digest: 'd1'.padEnd(16, '0'),
  server: 'tramline',
  tool: 'retry_workflow_run',
  summary:
    'Re-run this failed CI build\n*Tool:* `tramline:retry_workflow_run`\n*Arguments:* id=`wf-1`',
  heading: 'Re-run this failed CI build',
};
const OTHER_DIGEST = 'd2'.padEnd(16, '0');

type PostedBlock = { type: string; elements?: Array<{ action_id?: string }> };

type FakeTask = {
  taskId: string;
  metadata: Partial<TaskMetadata>;
  agent: {
    clearPendingTeardown: ReturnType<typeof vi.fn>;
    deferTeardown: ReturnType<typeof vi.fn>;
  };
  debouncedSave: ReturnType<typeof vi.fn>;
  save: ReturnType<typeof vi.fn>;
  sendMessage: Mock<(message: string) => Promise<void>>;
  postInteractiveToUser: Mock<(text: string, blocks: PostedBlock[]) => Promise<void>>;
  suspendStatus: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  handleToolCallApproval: Task['handleToolCallApproval'];
  handleToolCallDenial: Task['handleToolCallDenial'];
};

function makeFakeTask(metadata: Partial<TaskMetadata> = {}): FakeTask {
  return {
    taskId: 'task-123',
    metadata,
    agent: { clearPendingTeardown: vi.fn(), deferTeardown: vi.fn() },
    debouncedSave: vi.fn(),
    save: vi.fn().mockResolvedValue(undefined),
    sendMessage: vi.fn<(message: string) => Promise<void>>().mockResolvedValue(undefined),
    postInteractiveToUser: vi
      .fn<(text: string, blocks: PostedBlock[]) => Promise<void>>()
      .mockResolvedValue(undefined),
    suspendStatus: vi.fn(),
    stop: vi.fn(),
    handleToolCallApproval: Task.prototype.handleToolCallApproval,
    handleToolCallDenial: Task.prototype.handleToolCallDenial,
  };
}

const request = (task: FakeTask, req = REQUEST, agent = 'pm-agent') =>
  Task.prototype.requestToolApproval.call(task as unknown as Task, agent, req);
const consume = (task: FakeTask, digest: string) =>
  Task.prototype.consumeToolApproval.call(task as unknown as Task, digest);
const approve = (task: FakeTask, digest: string, approver = { id: 'U1', name: 'Misha' }) =>
  Task.prototype.handleToolCallApproval.call(task as unknown as Task, approver, digest);
/** The approval window's submission: the plain approval plus what was entered in it. */
const approveEdited = (
  task: FakeTask,
  digest: string,
  input: Record<string, unknown>,
  { mayChange = true, requestedAt = task.metadata.pending_tool_approval?.requested_at ?? '' } = {},
) =>
  Task.prototype.handleToolCallApproval.call(
    task as unknown as Task,
    { id: 'U1', name: 'Misha' },
    digest,
    { input, requestedAt, mayChange },
  );
const editable = (task: FakeTask, digest: string) =>
  editableToolApproval(task.metadata.pending_tool_approval, digest);
const deny = (task: FakeTask, digest: string) =>
  Task.prototype.handleToolCallDenial.call(task as unknown as Task, digest);

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-08-07T12:00:00.000Z'));
});
afterEach(() => vi.useRealTimers());

describe('requestToolApproval', () => {
  it('writes the slot durably, posts, and parks the requesting agent', async () => {
    const task = makeFakeTask();
    expect(await request(task)).toBe('posted');

    expect(task.metadata.pending_tool_approval).toMatchObject({
      digest: REQUEST.digest,
      server: REQUEST.server,
      tool: REQUEST.tool,
      requested_by: 'pm-agent',
    });
    expect(task.save).toHaveBeenCalledWith(true);
    expect(task.postInteractiveToUser).toHaveBeenCalledTimes(1);
    expect(task.suspendStatus).toHaveBeenCalled();
    expect(task.agent.deferTeardown).toHaveBeenCalled();
  });

  // Regression for the review-confirmed deadlock: the slot's presence means "a
  // prompt exists in Slack". A failed post that left it set would make every
  // other action 'already-pending' for an hour, and a same-digest retry would
  // park the task against a button nobody can see.
  it('clears the slot and rethrows when the Slack post fails', async () => {
    const task = makeFakeTask();
    task.postInteractiveToUser.mockRejectedValueOnce(new Error('slack 500'));

    await expect(request(task)).rejects.toThrow('slack 500');
    expect(task.metadata.pending_tool_approval).toBeUndefined();
    // and the task is NOT parked against the nonexistent prompt
    expect(task.suspendStatus).not.toHaveBeenCalled();
    expect(task.agent.deferTeardown).not.toHaveBeenCalled();

    // the next action is not blocked
    task.postInteractiveToUser.mockResolvedValueOnce(undefined);
    expect(await request(task, { ...REQUEST, digest: OTHER_DIGEST })).toBe('posted');
  });

  it('refuses a second, different action while one is pending', async () => {
    const task = makeFakeTask();
    await request(task);
    task.postInteractiveToUser.mockClear();

    expect(await request(task, { ...REQUEST, digest: OTHER_DIGEST })).toBe('already-pending');
    expect(task.postInteractiveToUser).not.toHaveBeenCalled();
  });

  it('re-arms the park on a same-digest retry without re-posting', async () => {
    const task = makeFakeTask();
    await request(task);
    task.postInteractiveToUser.mockClear();
    task.suspendStatus.mockClear();

    expect(await request(task)).toBe('posted');
    expect(task.postInteractiveToUser).not.toHaveBeenCalled(); // no duplicate prompt
    expect(task.suspendStatus).toHaveBeenCalled(); // but the park is re-armed
  });

  // The slot's presence is what the re-arm branch and the one-at-a-time refusal
  // both trust, so a failure anywhere between setting it and the prompt landing
  // has to clear it — not only a failed post.
  it('clears the slot when the durable flush fails, before anything is posted', async () => {
    const task = makeFakeTask();
    task.save.mockRejectedValueOnce(new Error('disk full'));

    await expect(request(task)).rejects.toThrow('disk full');
    expect(task.metadata.pending_tool_approval).toBeUndefined();
    expect(task.postInteractiveToUser).not.toHaveBeenCalled();
    expect(task.suspendStatus).not.toHaveBeenCalled();
  });

  // A grant is bound to the call, not the requester, so the guard still refuses
  // a same-digest request that did not come from whoever holds the slot rather
  // than arming a deferred stop() that resolution would never cancel.
  it('refuses a same-digest request from a different requester instead of parking it', async () => {
    const task = makeFakeTask();
    await request(task);
    vi.clearAllMocks();

    expect(await request(task, REQUEST, 'other-agent')).toBe('already-pending');
    expect(task.agent.deferTeardown).not.toHaveBeenCalled();
    expect(task.suspendStatus).not.toHaveBeenCalled();
  });

  it('ages out a stale pending slot and replaces it', async () => {
    const task = makeFakeTask();
    await request(task);
    vi.advanceTimersByTime(PENDING_APPROVAL_TTL_MS + 1000);

    expect(await request(task, { ...REQUEST, digest: OTHER_DIGEST })).toBe('posted');
    expect(expectDefined(task.metadata.pending_tool_approval).digest).toBe(OTHER_DIGEST);
  });
});

describe('handleToolCallApproval', () => {
  it('stores a single grant, clears the slot, and wakes the requesting agent', async () => {
    const task = makeFakeTask();
    await request(task);

    expect(await approve(task, REQUEST.digest)).toBe('resolved');
    expect(task.metadata.pending_tool_approval).toBeUndefined();
    expect(task.metadata.approved_tool_calls).toHaveLength(1);
    expect(expectDefined(task.metadata.approved_tool_calls)[0]).toMatchObject({
      digest: REQUEST.digest,
      approved_by: 'U1',
    });
    expect(task.agent.clearPendingTeardown).toHaveBeenCalled();
    expect(task.sendMessage).toHaveBeenCalledWith(expect.any(String));
  });

  it('leaves approval:resolved to the API route, like every other approval type', async () => {
    // This used to emit here AND unconditionally in the route, so one click
    // produced two events. The route is the single emitter now.
    const task = makeFakeTask();

    await request(task);
    vi.mocked(emitEvent).mockClear();
    expect(await approve(task, REQUEST.digest)).toBe('resolved');
    expect(vi.mocked(emitEvent).mock.calls.map((c) => c[0])).not.toContain('approval:resolved');

    await request(task);
    vi.mocked(emitEvent).mockClear();
    expect(await deny(task, REQUEST.digest)).toBe('resolved');
    expect(vi.mocked(emitEvent).mock.calls.map((c) => c[0])).not.toContain('approval:resolved');
  });

  it('is a stale no-op for a digest that does not match the slot', async () => {
    const task = makeFakeTask();
    await request(task);

    expect(await approve(task, OTHER_DIGEST)).toBe('stale');
    expect(expectDefined(task.metadata.pending_tool_approval).digest).toBe(REQUEST.digest); // untouched
    expect(task.metadata.approved_tool_calls ?? []).toHaveLength(0);
  });

  it('is a stale no-op with no grant for a prompt older than the pending TTL', async () => {
    const task = makeFakeTask();
    await request(task);
    vi.advanceTimersByTime(PENDING_APPROVAL_TTL_MS + 1000);

    expect(await approve(task, REQUEST.digest)).toBe('stale');
    expect(task.metadata.pending_tool_approval).toBeUndefined(); // slot cleared
    expect(task.metadata.approved_tool_calls ?? []).toHaveLength(0); // NO grant minted
    expect(vi.mocked(appendAgentFinding)).toHaveBeenCalledWith(
      'task-123',
      'system',
      expect.stringContaining('expired unspent'),
      'decision',
    );
  });

  it('dedupes grants by digest — two approvals cannot become two spends', async () => {
    const task = makeFakeTask();
    await request(task);
    await approve(task, REQUEST.digest);
    await request(task); // second prompt, same call
    await approve(task, REQUEST.digest);

    expect(task.metadata.approved_tool_calls).toHaveLength(1);
  });
});

describe('editing a tool call', () => {
  const INPUT = { channel: 'C1', body: 'Ship it on Monday', count: 2 };
  const EDITED = { channel: 'C1', body: 'Ship it on Tuesday', count: 3 };
  const EDITABLE_REQUEST = {
    ...REQUEST,
    tool: 'send_note',
    digest: callDigest('tramline', 'send_note', INPUT),
    input: INPUT,
  };
  const EDITED_DIGEST = callDigest('tramline', 'send_note', EDITED);

  function buttons(task: FakeTask): unknown[] {
    const [, blocks] = expectDefined(task.postInteractiveToUser.mock.calls[0]);
    const actions = expectDefined(blocks.find((b) => b.type === 'actions'));
    return expectDefined(actions.elements).map((e) => e.action_id);
  }

  it('stores the input only for an editable request, and shows Approve and Deny either way', async () => {
    const plain = makeFakeTask();
    await request(plain);
    expect(buttons(plain)).toEqual(['approve_tool_call', 'deny_tool_call']);
    expect(plain.metadata.pending_tool_approval).not.toHaveProperty('input');

    const editableTask = makeFakeTask();
    await request(editableTask, EDITABLE_REQUEST);
    expect(buttons(editableTask)).toEqual(['approve_tool_call', 'deny_tool_call']);
    expect(editableTask.metadata.pending_tool_approval?.input).toEqual(INPUT);
  });

  it('exposes the stored input to the approval window while the slot is live', async () => {
    const task = makeFakeTask();
    await request(task, EDITABLE_REQUEST);
    expect(editable(task, EDITABLE_REQUEST.digest)).toEqual({
      heading: REQUEST.heading,
      input: INPUT,
      requestedAt: expectDefined(task.metadata.pending_tool_approval).requested_at,
    });
    expect(editable(task, OTHER_DIGEST)).toBeUndefined();
    vi.advanceTimersByTime(PENDING_APPROVAL_TTL_MS + 1000);
    expect(editable(task, EDITABLE_REQUEST.digest)).toBeUndefined();
  });

  it('exposes it to a window only for the request that window was opened for', async () => {
    const task = makeFakeTask();
    await request(task, EDITABLE_REQUEST);
    const pending = expectDefined(task.metadata.pending_tool_approval);

    expect(
      editableToolApproval(pending, EDITABLE_REQUEST.digest, pending.requested_at),
    ).toBeDefined();
    expect(
      editableToolApproval(pending, EDITABLE_REQUEST.digest, '2026-08-07T11:00:00.000Z'),
    ).toBeUndefined();
  });

  it('grants the edited call and not the original', async () => {
    const task = makeFakeTask();
    await request(task, EDITABLE_REQUEST);

    expect(await approveEdited(task, EDITABLE_REQUEST.digest, EDITED)).toBe('edited');
    expect(task.metadata.pending_tool_approval).toBeUndefined();
    expect(task.agent.clearPendingTeardown).toHaveBeenCalled();
    expect(task.save).toHaveBeenCalledWith(true);
    expect(consume(task, EDITABLE_REQUEST.digest)).toBe(false);
    expect(await consume(task, EDITED_DIGEST)).toBe(true);
    expect(vi.mocked(emitEvent).mock.calls.map((c) => c[0])).not.toContain('approval:resolved');
  });

  it('records each change, and hands the agent the edited arguments', async () => {
    const task = makeFakeTask();
    await request(task, EDITABLE_REQUEST);
    await approveEdited(task, EDITABLE_REQUEST.digest, EDITED);

    const line =
      'Tool call approved with edits by Misha: tramline:send_note — Re-run this failed CI build ' +
      '(body: edited; count: 2 → 3)';
    expect(vi.mocked(appendAgentFinding)).toHaveBeenCalledWith(
      'task-123',
      'system',
      line,
      'decision',
    );
    const [notice] = expectDefined(task.sendMessage.mock.calls[0]);
    expect(notice).toContain(line);
    expect(notice).toContain('changed `body`, `count`');
    expect(notice).toContain(`<edited_arguments>${JSON.stringify(EDITED)}</edited_arguments>`);
  });

  it.each([
    ['an approver who may change values', true],
    ['an approver who may not', false],
  ])('treats unchanged arguments from %s as the plain approval', async (_case, mayChange) => {
    const task = makeFakeTask();
    await request(task, EDITABLE_REQUEST);

    const outcome = await approveEdited(task, EDITABLE_REQUEST.digest, { ...INPUT }, { mayChange });

    expect(outcome).toBe('resolved');
    expect(await consume(task, EDITABLE_REQUEST.digest)).toBe(true);
    expect(vi.mocked(appendAgentFinding)).toHaveBeenCalledWith(
      'task-123',
      'system',
      expect.stringMatching(/^Tool call approved by Misha:/),
      'decision',
    );
  });

  it('treats a text stored with CR line breaks and entered with LF as the plain approval', async () => {
    const input = { channel: 'C1', body: 'Ship it\r\non Monday' };
    const digest = callDigest('tramline', 'send_note', input);
    const stored = { ...EDITABLE_REQUEST, digest, input };
    const task = makeFakeTask();
    await request(task, stored);
    const entered = new Map([
      ['channel', 'C1'],
      ['body', 'Ship it\non Monday'],
    ]);
    const parsed = parseEditedInput(input, entered);
    if (parsed.status !== 'valid') throw new Error('expected a valid input');

    const outcome = await approveEdited(task, digest, parsed.input, { mayChange: false });

    expect(outcome).toBe('resolved');
    expect(task.metadata.approved_tool_calls?.map((grant) => grant.digest)).toEqual([digest]);
  });

  it('refuses changed arguments from an approver who may not change them, and keeps the request', async () => {
    const task = makeFakeTask();
    await request(task, EDITABLE_REQUEST);
    task.save.mockClear();

    const outcome = await approveEdited(task, EDITABLE_REQUEST.digest, EDITED, {
      mayChange: false,
    });

    expect(outcome).toBe('refused');
    expect(expectDefined(task.metadata.pending_tool_approval).digest).toBe(EDITABLE_REQUEST.digest);
    expect(task.metadata.approved_tool_calls ?? []).toHaveLength(0);
    expect(task.save).not.toHaveBeenCalled();
    expect(task.sendMessage).not.toHaveBeenCalled();
  });

  it('grants nothing for a stale digest', async () => {
    const task = makeFakeTask();
    await request(task, EDITABLE_REQUEST);

    expect(await approveEdited(task, OTHER_DIGEST, EDITED)).toBe('stale');
    expect(task.metadata.pending_tool_approval).toBeDefined();
    expect(task.metadata.approved_tool_calls ?? []).toHaveLength(0);
  });

  it('grants nothing for an expired slot', async () => {
    const task = makeFakeTask();
    await request(task, EDITABLE_REQUEST);
    vi.advanceTimersByTime(PENDING_APPROVAL_TTL_MS + 1000);

    expect(await approveEdited(task, EDITABLE_REQUEST.digest, EDITED)).toBe('stale');
    expect(task.metadata.pending_tool_approval).toBeUndefined();
    expect(task.metadata.approved_tool_calls ?? []).toHaveLength(0);
  });

  it('grants nothing to a window opened for an earlier request of the same call', async () => {
    const task = makeFakeTask();
    await request(task, EDITABLE_REQUEST);

    const outcome = await approveEdited(
      task,
      EDITABLE_REQUEST.digest,
      { ...INPUT },
      { requestedAt: '2026-08-07T11:00:00.000Z' },
    );

    expect(outcome).toBe('stale');
    expect(task.metadata.pending_tool_approval).toBeDefined();
    expect(task.metadata.approved_tool_calls ?? []).toHaveLength(0);
  });

  it('grants nothing for a slot without a stored input', async () => {
    const task = makeFakeTask();
    await request(task);

    expect(await approveEdited(task, REQUEST.digest, { id: 'wf-2' })).toBe('stale');
    expect(editable(task, REQUEST.digest)).toBeUndefined();
    expect(task.metadata.approved_tool_calls ?? []).toHaveLength(0);
  });

  it('grants nothing when the edit adds, drops, renames or reorders arguments', async () => {
    const task = makeFakeTask();
    await request(task, EDITABLE_REQUEST);

    const changed = [
      { ...EDITED, extra: true },
      { channel: 'C1', body: 'x' },
      { channel: 'C1', text: 'Ship it on Tuesday', count: 3 },
      { body: 'Ship it on Tuesday', channel: 'C1', count: 3 },
    ];
    for (const input of changed) {
      expect(await approveEdited(task, EDITABLE_REQUEST.digest, input)).toBe('stale');
    }
    expect(task.metadata.pending_tool_approval).toBeDefined();
    expect(task.metadata.approved_tool_calls ?? []).toHaveLength(0);
  });

  // The order is stale, then unchanged, then who may change: a request that is gone is never called "members only".
  it.each([
    ['a stale digest', async () => OTHER_DIGEST],
    [
      'an expired request',
      async () => {
        vi.advanceTimersByTime(PENDING_APPROVAL_TTL_MS + 1000);
        return EDITABLE_REQUEST.digest;
      },
    ],
  ])('calls %s stale before it asks who may change values', async (_case, arrange) => {
    const task = makeFakeTask();
    await request(task, EDITABLE_REQUEST);
    const digest = await arrange();

    expect(await approveEdited(task, digest, EDITED, { mayChange: false })).toBe('stale');
  });
});

describe('the console resolves an editable call without a window', () => {
  const INPUT = { channel: 'C1', body: 'Ship it on Monday' };
  const EDITABLE_REQUEST = {
    ...REQUEST,
    tool: 'send_note',
    digest: callDigest('tramline', 'send_note', INPUT),
    input: INPUT,
  };

  type RouteHandler = (req: Request, res: Response) => Promise<void>;

  /** `POST /api/tasks/:id/approve`, as mounted. */
  function approveRoute(): RouteHandler {
    const app = { use: vi.fn() };
    mountApiRoutes(app as unknown as Application);
    const router = expectDefined(app.use.mock.calls[0])[1] as {
      stack: Array<{
        route?: { path: string; methods: { post?: boolean }; stack: [{ handle: RouteHandler }] };
      }>;
    };
    const layer = router.stack.find(
      (l) => l.route?.path === '/tasks/:id/approve' && l.route.methods.post,
    );
    return expectDefined(layer?.route).stack[0].handle;
  }

  async function resolve(task: FakeTask, approve: boolean) {
    vi.spyOn(Task, 'get').mockResolvedValue(task as unknown as Task);
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
    await approveRoute()(
      {
        params: { id: task.taskId },
        body: { type: 'tool_call', approve, ref: EDITABLE_REQUEST.digest },
      } as unknown as Request,
      res as unknown as Response,
    );
    return res;
  }

  it('approve grants exactly the call as requested', async () => {
    const task = makeFakeTask();
    await request(task, EDITABLE_REQUEST);

    const res = await resolve(task, true);

    expect(res.json).toHaveBeenCalledExactlyOnceWith({ ok: true });
    expect(task.metadata.pending_tool_approval).toBeUndefined();
    expect(task.metadata.approved_tool_calls?.map((grant) => grant.digest)).toEqual([
      EDITABLE_REQUEST.digest,
    ]);
    expect(vi.mocked(appendAgentFinding)).toHaveBeenCalledWith(
      'task-123',
      'system',
      expect.stringMatching(/^Tool call approved: tramline:send_note/),
      'decision',
    );
  });

  it('deny denies it and grants nothing', async () => {
    const task = makeFakeTask();
    await request(task, EDITABLE_REQUEST);

    const res = await resolve(task, false);

    expect(res.json).toHaveBeenCalledExactlyOnceWith({ ok: true });
    expect(task.metadata.pending_tool_approval).toBeUndefined();
    expect(task.metadata.approved_tool_calls ?? []).toHaveLength(0);
  });
});

describe('handleToolCallDenial', () => {
  it('clears the slot durably and grants nothing', async () => {
    const task = makeFakeTask();
    await request(task);
    task.save.mockClear();

    expect(await deny(task, REQUEST.digest)).toBe('resolved');
    expect(task.metadata.pending_tool_approval).toBeUndefined();
    expect(task.metadata.approved_tool_calls ?? []).toHaveLength(0);
    expect(task.save).toHaveBeenCalledWith(true);
  });

  it('is a stale no-op for a mismatched digest', async () => {
    const task = makeFakeTask();
    await request(task);
    expect(await deny(task, OTHER_DIGEST)).toBe('stale');
    expect(expectDefined(task.metadata.pending_tool_approval).digest).toBe(REQUEST.digest);
  });
});

describe('consumeToolApproval', () => {
  it('spends a grant exactly once, splicing synchronously and awaiting the flush', async () => {
    const task = makeFakeTask();
    await request(task);
    await approve(task, REQUEST.digest);
    task.save.mockClear();

    // The splice must land before this yields: the second call is made without
    // awaiting the first, which is exactly what two gated calls in one turn do.
    const spend = consume(task, REQUEST.digest);
    expect(consume(task, REQUEST.digest)).toBe(false); // single-use, synchronously
    expect(await spend).toBe(true);
    expect(task.metadata.approved_tool_calls).toHaveLength(0);
    expect(task.save).toHaveBeenCalledWith(true); // the spend is durable, not debounced
  });

  // Refusing a call a human approved because a write failed is worse than the
  // replay risk that write protects against.
  it('still spends the grant when the flush fails', async () => {
    const task = makeFakeTask();
    await request(task);
    await approve(task, REQUEST.digest);
    task.save.mockRejectedValueOnce(new Error('disk full'));

    expect(await consume(task, REQUEST.digest)).toBe(true);
  });

  it('refuses an expired grant and prunes it', async () => {
    const task = makeFakeTask();
    await request(task);
    await approve(task, REQUEST.digest);
    vi.advanceTimersByTime(APPROVAL_TTL_MS + 1000);

    expect(consume(task, REQUEST.digest)).toBe(false);
    expect(task.metadata.approved_tool_calls).toHaveLength(0); // pruned
  });

  it('returns false with no grants on file', () => {
    expect(consume(makeFakeTask(), REQUEST.digest)).toBe(false);
  });
});
