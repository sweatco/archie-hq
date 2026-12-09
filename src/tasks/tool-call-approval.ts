// SPDX-License-Identifier: AGPL-3.0-or-later
/** Approving a gated tool call: which call an approval grants, with or without an edit, and recording the grant on the task. */
import { isDeepStrictEqual } from 'util';
import { APPROVAL_TTL_MS, callDigest } from '../agents/tool-approval-gate.js';
import { describeEdits } from '../agents/tool-call-edit.js';
import type { TaskMetadata } from '../types/task.js';

/** What the approval window submits on top of a plain approval. */
export interface ToolCallEdit {
  input: Record<string, unknown>;
  /** `requested_at` of the request the window was opened for. */
  requestedAt: string;
  /** Whether this approver may change values. */
  mayChange: boolean;
}

/** `refused`: the values were changed by an approver who may not change them, so nothing was approved. */
export type ToolCallApprovalOutcome = 'resolved' | 'edited' | 'refused' | 'stale';

type GrantableCall =
  | { edited: false; digest: string }
  | {
      edited: true;
      digest: string;
      input: Record<string, unknown>;
      changes: ReturnType<typeof describeEdits>;
      mayChange: boolean;
    };

/** The call an approval would grant, or undefined when the edit was not made to this request and its arguments. */
export function callToGrant(
  pending: NonNullable<TaskMetadata['pending_tool_approval']>,
  edit: ToolCallEdit | undefined,
): GrantableCall | undefined {
  if (!edit) return { edited: false, digest: pending.digest };
  if (
    !pending.input ||
    pending.requested_at !== edit.requestedAt ||
    !isDeepStrictEqual(Object.keys(pending.input), Object.keys(edit.input))
  ) {
    return undefined;
  }
  const digest = callDigest(pending.server, pending.tool, edit.input);
  // Unchanged values take the plain approval, so they can grant only the call as requested.
  if (digest === pending.digest) return { edited: false, digest };
  const changes = describeEdits(pending.input, edit.input);
  return { edited: true, digest, input: edit.input, changes, mayChange: edit.mayChange };
}

export function grantToolCall(
  metadata: TaskMetadata,
  digest: string,
  call: { server: string; tool: string },
  approver: { id: string } | undefined,
): void {
  // Dedupe on digest so two prompts for the same call cannot become two
  // grants: "cannot be spent twice" has to hold per *call*, not per grant.
  const now = new Date();
  metadata.approved_tool_calls = [
    ...(metadata.approved_tool_calls ?? []).filter((a) => a.digest !== digest),
    {
      digest,
      server: call.server,
      tool: call.tool,
      approved_by: approver?.id,
      approved_at: now.toISOString(),
      expires_at: new Date(now.getTime() + APPROVAL_TTL_MS).toISOString(),
    },
  ];
}
