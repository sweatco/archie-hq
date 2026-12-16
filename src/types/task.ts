/**
 * Task-related type definitions
 */

export type TaskStatus = 'preparing' | 'in_progress' | 'stopped' | 'completed';

export type TaskMemoryScope =
  | { kind: 'public'; channel_id: string }
  | { kind: 'private_channel'; channel_id: string }
  | { kind: 'user'; user_id: string; channel_id: string }
  | { kind: 'none'; channel_id: string };

export type SlackMemoryClassification =
  | { kind: 'public'; channel_id: string }
  | { kind: 'private_channel'; channel_id: string }
  | { kind: 'user'; user_id: string }
  | { kind: 'none' };

export interface TaskMemoryDestination {
  channel_id: string;
}

export type FindingType = 'discovery' | 'decision' | 'completion' | 'blocker' | 'artifact';

/** Tracking record for a Slack thread linked to a task */
export interface SlackThreadRef {
  thread_id: string;
  channel_id: string;
  last_processed_ts: string;
}

/**
 * Resolved Slack user info attached to a message or an attachment.
 *
 * Carries everything needed to classify the user (home-team membership,
 * guest status) without a second lookup. Use `isExternalUser` from the Slack
 * client to evaluate.
 */
export interface SlackAuthor {
  id: string;
  username: string; // @handle
  realName: string; // Full display name
  teamId?: string;
  isRestricted?: boolean;
  isUltraRestricted?: boolean;
  isBot?: boolean;
  isAppUser?: boolean;
}

/** An emoji reaction present on a Slack message (snapshot at fetch time). */
export interface SlackReaction {
  /** Emoji shortcode without colons (e.g. "thumbsup", "eyes"). */
  name: string;
  /** Number of users who reacted with this emoji. */
  count: number;
  /**
   * Display names of the users who reacted, when known. Populated by live reads
   * (`getMessageReactions`); omitted from the ingest snapshot, which only knows
   * counts.
   */
  users?: string[];
}

/** A fully-resolved message from a Slack thread */
export interface SlackThreadMessage {
  user: SlackAuthor;
  /**
   * ONLY the author's own typed text — top-level blocks/text plus file descriptions, mentions already resolved. This is NOT the message body: the body comes from `renderMessageBody` / `messageBody` in `src/connectors/slack/message-body.ts`, which folds in attachment cards, the file list and reactions.
   */
  ownText: string;
  ts: string;
  files?: SlackFile[]; // raw file metadata (not yet downloaded)
  /** Forwarded / unfurled message attachments — each carries its author and text. */
  attachments?: SlackAttachment[];
  /** Emoji reactions present on this message at fetch time. Omitted when none. */
  reactions?: SlackReaction[];
}

/**
 * Full Slack thread context — all API data resolved, ready for task consumption.
 *
 * `shared` is a thread-level signal: when true, the channel is currently
 * shared with one or more external workspaces (Slack Connect). Consumers use
 * `shared && isExternalUser(msg.user)` to decide whether to redact a message
 * when writing it out — the data layer never strips content itself. Redaction covers the whole message body (`ownText` plus attachments, files and reactions), not just `ownText`.
 */
export interface SlackThread {
  threadId: string;
  channel: { id: string; name: string };
  shared: boolean;
  messages: SlackThreadMessage[]; // bot messages excluded, EXCEPT the root when our bot started the thread
  currentMessageTs: string;
  /**
   * True when OUR bot authored the thread's root message. The router uses this
   * to seed a task when a human replies to a thread Archie itself started
   * (a post made via the task-decoupled `post_to_channel` explore tool).
   */
  rootAuthorWasBot: boolean;
}

// ---- Channel types (replace slack_threads) ----

export type ChannelType = 'slack' | 'github' | 'cli';

export interface ChannelBase {
  type: ChannelType;
}

/** Slack channel — wraps a specific thread in a Slack channel */
export interface SlackChannel extends ChannelBase {
  type: 'slack';
  thread_id: string;
  channel_id: string;
  channel_name: string;
  last_processed_ts: string;
  url?: string; // Full Slack URL to the thread (e.g. https://workspace.slack.com/archives/C.../p...)
  muted?: boolean; // When true, messages are not routed to task until next @mention
  /**
   * Timestamp of the message we've currently acked, if any (surfaced to the
   * user as an `:eyes:` reaction). Tracked separately from `last_processed_ts`
   * because the latter advances on every processed message (including
   * non-mention thread replies we never ack), which would otherwise orphan the
   * indicator. Cleared when the ack is removed.
   */
  ack_ts?: string;
  /** Snapshot of last observed Slack-Connect / shared-channel state for this channel. */
  isShared?: boolean;
  /** User IDs already shown the shared-channel ephemeral warning in this thread. */
  warnedUsers?: string[];
  /** User IDs already shown the forward-from-external ephemeral notice in this thread. */
  forwardNotifiedUsers?: string[];
}

/**
 * How a piece of work stands for the person who asked for it: finished, waiting on them, or stopped short of a result.
 */
export type WorkOutcome = 'done' | 'needs_input' | 'failed';

/** A work task's outcome with the one line that says what it is. `at` is the ISO time it was reported and identifies the report. */
export interface WorkOutcomeRecord {
  state: WorkOutcome;
  summary: string;
  at: string;
  /** The task posted this `done` in the main conversation itself, so the home was not told. */
  in_stream?: true;
}

/** Which bound a home's SDK session passed: a number of activations, a context size, or a day without a word. */
export type RotationReason = 'activations' | 'context' | 'idle';

/**
 * What a home keeps about its stream — the counterpart of what a thread task keeps on its `SlackChannel`, for a task that has no thread of its own.
 */
export interface HomeState {
  /** Stream messages already taken in, oldest first and bounded, so a redelivered Slack event is not answered twice. A list and not a watermark: two events can be handled out of order, and a watermark would drop the earlier one. */
  seen_ts: string[];
  /**
   * Stream messages that woke the home and that it has not parked on since: the requests it may start work for. Marked when the message is delivered, emptied on every park and stop, so a wake that no person's message caused finds it empty. Absent on a home written before work could be started from the stream.
   */
  open_ts?: string[];
  /** What the home passed on to running work in this turn, as `<message ts>:<task id>`, so one message reaches one task once. Emptied with `open_ts`. */
  forwarded?: string[];
  /** The stream message currently holding the `:eyes:` acknowledgment. */
  ack_ts?: string;
  /** How many times the home has been activated on its present SDK session. One of the bounds on that session (`src/tasks/rotation.ts`); starts over when the session is dropped. */
  activations?: number;
  /** Present while the home's session is due to be replaced, with what made it due. `saving` once the home has been woken to save its notes: the park that ends that turn drops the session. */
  rotation?: { reason: RotationReason; saving?: boolean };
  /** Snapshot of last observed Slack-Connect / shared-channel state for the conversation. */
  isShared?: boolean;
  /** User IDs already shown the shared-channel ephemeral warning in this conversation's stream. */
  warnedUsers?: string[];
  /** User IDs already shown the forward-from-external ephemeral notice in this conversation's stream. */
  forwardNotifiedUsers?: string[];
  /** What the home's SDK session was last shown of its conversation record and notes (`src/tasks/home-context.ts`). */
  shown?: HomeShown;
}

/** What one SDK session of a home has been shown of its conversation record and notes. Any other session has been shown nothing. */
export interface HomeShown {
  session_id: string;
  /** The newest stream message it was shown. Absent when it was shown none. */
  stream_ts?: string;
  /** The work rows it was shown, as task id → `updatedAt`. */
  work: Record<string, string>;
  /** The `updatedAt` of the notes it was shown, null when it was told there are none, absent when it was shown no notes block. */
  notes_at?: string | null;
}

/** GitHub channel — a PR conversation */
export interface GitHubChannel extends ChannelBase {
  type: 'github';
  repo: string;
  pr_number: number;
}

/** CLI channel — the REST/SSE surface the CLI tails. One per task at most. */
export interface CliChannel extends ChannelBase {
  type: 'cli';
  id: 'cli:local';
}

export const CLI_CHANNEL_KEY = 'cli:local' as const;

export type Channel = SlackChannel | GitHubChannel | CliChannel;

/**
 * Snapshot of a pull request as shown on its "PR card" — the compact, updating
 * block rendered in Slack and the CLI. Carried verbatim in the `pr_card` event
 * (so every surface renders the same data) and used to build the Slack blocks.
 */
export interface PrCardData {
  repo: string; // 'owner/name'
  prNumber: number;
  url: string; // html_url to the PR
  headRef: string; // head branch name, shown in the card title
  state: 'open' | 'merged' | 'closed';
  head_sha: string;
  ci: 'none' | 'pending' | 'passed' | 'failed'; // rolled-up CI verdict
  ciPassed: number; // checks concluded OK
  ciTotal: number; // total checks (0 = no CI)
}

/**
 * Per-PR card bookkeeping stored on the branch state. `fingerprint` is the
 * channel-agnostic "has this card changed?" gate (see `prCardFingerprint`);
 * `slack` holds the posted message ref so it can be deleted/reposted (resurface)
 * or edited in place. The CLI keeps no server-side state — it folds the
 * `pr_card` event stream client-side.
 */
export interface PrCardState {
  fingerprint: string;
  slack?: { ts: string; channel_id: string; thread_id: string };
}

/** Per-branch state — tracks PR lifecycle and stash */
export interface BranchState {
  base_branch?: string; // PR target branch (e.g. 'main', 'master')
  pr_number?: number; // PR associated with this branch
  last_processed_comment_id?: number; // triage tracking for this branch's PR
  stash_name?: string; // set if dirty work was auto-stashed when leaving
  pr_card?: PrCardState; // PR-card message ref + change-detection fingerprint
  /**
   * Set when the "PR ready — merges on request" notification fired for this
   * branch's PR (non-auto repos only), cleared when a merge check observes the
   * PR no longer ready — so each continuous ready period notifies exactly once.
   */
  merge_ready_notified?: boolean;
  /**
   * Set when the user approved an explicit merge request for this branch's PR
   * but GitHub did not yet report it clean (non-auto repos only): the PR is
   * *armed* for auto-merge. The merge orchestrator merges an armed PR on the
   * next merge-triggering webhook once `mergeableState === 'clean'`, with no
   * Archie-side approval floor. Cleared when the PR is observed merged or
   * closed.
   */
  merge_armed?: boolean;
}

/**
 * One repo mounted into a task.
 *
 * There is exactly one clone per repo per task — the task, not an agent, is the
 * isolation boundary — so `TaskMetadata.repositories` is a flat list keyed by
 * nothing but the `github` identifier it carries. The base-cache path is
 * derivable as `join(REPOS_DIR, github)` and is not stored here.
 */
export interface AttachedRepo {
  /** Github identifier, e.g. 'acme/backend'. */
  github: string;
  /**
   * Task-local shared clone path, e.g. `sessions/<id>/repos/acme/backend`. Set
   * when the clone is created; undefined briefly between the attachment record
   * being created and clone setup finishing. Lives outside the agent's cwd
   * (`sessions/<id>/agents/<agentKey>/`) so workspace and repo state are
   * cleanly separated.
   */
  clone_path?: string;
  /**
   * Absolute path to the base cache this clone borrows from — i.e. the
   * directory the clone's `.git/objects/info/alternates` file points at the
   * parent of. Pinned at clone time and used by the sandbox to grant read
   * access to the borrowed object store, so the clone keeps working even if
   * the layout convention changes underneath it (pre-v30 caches lived at
   * `$ARCHIE_WORKDIR/repos/<short-key>/`; new caches at
   * `$ARCHIE_WORKDIR/repos/<org>/<repo>/`). Migration preserves the legacy
   * `path` here; fresh clones populate it from `getBaseCachePath(github)`.
   */
  base_path?: string;
  /** Branch the agent is on right now (key into `branch_states`). */
  current_branch?: string;
  /** Per-branch state — PR number, base branch, stash, last-processed-comment id. */
  branch_states?: Record<string, BranchState>;
}

/**
 * Legacy per-repo state shape (pre-v30).
 * Retained only to type the lazy migration path in Task.get; new code uses
 * `AttachedRepo` and the flat `metadata.repositories: AttachedRepo[]`.
 */
export interface RepositoryInfo {
  path: string;
  branch?: string;
  base_branch?: string;
  base_sha?: string;
  clone_path?: string;
  feature_branch?: string;
  pr_number?: number;
  last_processed_comment_id?: number;
  current_branch?: string;
  branch_states?: Record<string, BranchState>;
}

/**
 * Per-agent session state — tracks whether each agent is active
 * and preserves session IDs for SDK resume.
 */
export interface AgentSessionState {
  session_id?: string; // undefined = no session yet or cleared (fresh start)
  refusal_recovery?: { prompt_uuid?: string };
  active: boolean; // true = doing work, false = finished turn / crashed
  last_activity?: string; // ISO timestamp
}

export interface TaskMetadata {
  task_id: string;
  approved_start?: {
    correlation: string;
    version: string;
    actor: string;
    budget: 'task';
    phase: 'prepared' | 'ready';
    brief: string;
    owner_reply_delivered?: boolean;
  };
  initiative_origin?: { delivery_id: string; matter_ids: string[] };
  channels: Record<string, Channel>; // Active message delivery targets, keyed by channel ID
  default_channel: string | null; // Channel ID of the originating channel (null for CLI-originated tasks)
  /**
   * The Slack channel a task without a thread is homed in. Written by `fireTrigger`, from the binding on an approved trigger, and by `Task.createHome`, from the conversation the home is for — never from a model input.
   *
   * For a trigger-fired task it answers two questions while no thread exists yet: where the task opens its own thread (its first user-facing agent message becomes that thread's root), and whose standing context applies before then. A home never opens a thread, so for it this is simply the conversation it lives in.
   */
  home_channel?: { channel_id: string; channel_name: string };
  /**
   * Present on a home, and only there. A home is the one long-lived task of the Slack conversation in `home_channel`: it has no thread of its own, is found through the channel store, takes the top-level messages addressed to Archie there and replies in the stream. See `src/tasks/home.ts`.
   */
  home?: HomeState;
  /** Immutable Slack destination. Live memory authorization is never persisted. */
  memory_destination?: TaskMemoryDestination;
  memory_authors?: Record<string, string>;
  memory_message_authors?: Record<string, string>;
  pending_memory_preference?: {
    id: string;
    author_id: string;
    channel_id: string;
    source_message_ts: string;
    content: string;
    requested_at: string;
  };
  /** Author of the Slack message that created the task. */
  requested_by?: { id: string; name: string };
  /**
   * Set on a work task that a conversation's home started with `start_work`, and never on a home. The task's thread is the one under `request_ts`, the stream message that asked for the work. `brief` is what the home understood the person to want; the spawn carries it for the life of the task, so a start interrupted before its first wake, and a session that had to start fresh, still have it. See `src/tasks/start-work.ts`.
   */
  started_by?: {
    /** Task id of the home. */
    home: string;
    /** The stream message that asked for the work, which is the root of this task's thread. */
    request_ts: string;
    /** Slack user id of that message's author. */
    requester: string;
    brief: string;
  };
  /**
   * How this task's work stands, as last told to the conversation's home: set when the task says how a turn ended or the engine parks it, and cleared when anything reaches the task again. Only on a task a home started. See `src/tasks/relay.ts`.
   */
  outcome?: WorkOutcomeRecord;
  /** Excerpt of the last message an agent posted to the user. */
  last_reply?: string;
  title?: string; // AI-generated one-line summary; absent on pre-feature tasks
  slack_title_pending?: string; // channel key of the DM thread whose session has not taken `title` yet
  slack_threads?: SlackThreadRef[]; // Legacy — only present on old tasks loaded from disk, removed after migration
  agent_sessions: Record<string, AgentSessionState | string>; // union handles legacy string values on disk
  /**
   * Repos mounted into this task, one entry per `github`. Flat: the task owns
   * the clone, not an agent.
   *
   * Two legacy on-disk shapes are migrated lazily in `Task.get` (see
   * `migrateRepositoriesShape`): the pre-v30 `Record<repoKey, RepositoryInfo>`
   * keyed by short repo name, and the per-agent `Record<agentId,
   * AttachedRepo[]>` that preceded the flat model.
   */
  repositories: AttachedRepo[];
  /**
   * Channel ids whose standing brief `post_to_channel`'s preflight has already
   * shown on this task. The first attempt to post into a channel with an `Archie…`
   * canvas returns that brief instead of posting; the retry goes through, and every
   * later post to the same channel skips the preflight entirely.
   *
   * Lives in metadata, not on the Agent, because the Agent's lifetime is shorter
   * than the task's: a settled task leaves the active registry, and the next
   * message rebuilds `Task` from disk with a fresh Agent — which would show the
   * same brief again on every re-activation (observed live before this was moved).
   * Once per task means once per task, restarts included.
   */
  briefed_channels?: string[];
  status: TaskStatus;
  /**
   * Which engine generation last wrote this metadata. `2` is the flat single-PM runtime; absent means the folder was written by the pre-flattening multi-agent engine. Stamped on first load by `stampRuntimeVersion` (`src/tasks/task.ts`), set directly by `Task.create`.
   */
  runtime_version?: number;
  /**
   * Set when `stampRuntimeVersion` stamped a legacy task, i.e. one whose PM session transcript is conditioned on the removed multi-agent world. The next wake delivered to the PM is prefixed with the migration notice (`buildMigrationNotice`) and the flag is cleared in the same step, so it fires exactly once per task.
   */
  migration_notice_pending?: boolean;
  /** Set when the wall-clock cap parks the task; the next wake is prefixed with `AGENT_PROMPTS.capPauseNotice` and the flag cleared. */
  cap_pause_notice_pending?: boolean;
  edit_allowed?: boolean; // Has user approved edit mode for this task?
  max_mode?: boolean; // Has user approved "max mode" (per-task model/effort upgrade) for this task?
  /**
   * The human who approved edit mode. Used as the git *author* on every commit
   * the repo agents make for this task (the committer stays the GitHub App bot),
   * so `git blame` and GitHub attribute the change to a person you can ask about
   * it. Absent on pre-feature tasks and on CLI/API approvals with no resolved
   * user — in which case authoring falls back to the bot (the prior behaviour).
   */
  edit_approved_by?: { id: string; name: string; email?: string };
  /**
   * The single pending merge-approval request (written by `merge_pull_request`
   * on a non-auto repo, cleared on every resolution — approve or deny). A
   * request record, not a grant: merge approval is one-shot per PR, not a
   * task-lifetime mode. Survives restart like `edit_allowed`.
   */
  pending_merge_approval?: {
    github: string; // repo of the requested PR
    pr_number: number; // which PR to merge on approval
    requested_by: string; // agent id (always the PM) — to clear its parked teardown on resolution
    requested_at: string; // ISO 8601, for the audit finding
  };
  /**
   * The single pending MCP tool-call approval (written by the PreToolUse gate
   * in `tool-approval-gate.ts`, cleared on resolution, on a failed Slack post,
   * or by ageing out). One at a time by design: a queue of pending approvals
   * invites clearing them in a batch, which is the accident the gate exists to
   * stop.
   */
  pending_tool_approval?: {
    digest: string; // identity of the exact (server, tool, arguments) call
    server: string; // MCP server key, for the audit finding
    tool: string; // bare tool name
    summary: string; // rendered prompt body shown to the approver
    heading: string; // one-line heading (the tool's description, or server:tool)
    requested_by: string; // agent id (always the PM) — woken on approval; park cleared on resolution
    requested_at: string; // ISO 8601
  };
  /**
   * Grants approved but not yet spent. Each is one-shot and bound to a digest
   * of the exact call, so it cannot be redirected to a different call or
   * replayed. Expired entries are pruned on read.
   */
  approved_tool_calls?: ApprovedToolCall[];
  research_budget_extra?: number; // Additional research budget granted via Slack approval (+5 per approval)
  research_request_count?: number; // Persisted research request count (survives stop/reactivate)
  failure_counter?: number; // Consecutive recovery attempts (Stage 3 idle detection)
  reminder?: {
    // Pending self-scheduled reminder (set by agent via set_reminder tool)
    trigger_at: string; // ISO 8601 datetime when the task should be reactivated
    reason: string; // Why — shown to agent when woken
    cron?: string; // Set for a recurring reminder: the runtime re-arms from this instead of clearing it
    tz?: string; // IANA timezone the cron is evaluated in (required alongside cron)
    /** ISO 8601 end for a recurring reminder; the re-arm stops past it. */
    until?: string;
  };
  triggered_by?: string; // Trigger ID that spawned this task (set by fireTrigger). Blocks the task from creating triggers.
  /**
   * Set on a Task started by an incoming event. `origin` is the handoff that owns the start, so a retry finds this Task instead of making another.
   * `prepared` is on disk and inert; `ready` runs, and the spawn carries `brief` until the first wake arrives.
   */
  triggered_start?: {
    origin: string;
    input_id: string;
    phase: 'prepared' | 'ready';
    brief: string;
  };
  /** Set on a Task that an MCP service caller started; only that service may read its status. */
  mcp_service?: { client_id: string; name: string };
  pending_trigger_id?: string; // Trigger ID proposed by this task, awaiting approve/deny (read by handleTriggerApproval/Denial)
  created_at: string;
  updated_at: string;
}

/**
 * A human-approved, single-use permission to run one gated MCP tool call.
 * Bound to `digest` — a hash of the server, tool and every argument — so it is
 * spendable on that call and no other.
 */
export interface ApprovedToolCall {
  digest: string;
  server: string;
  tool: string;
  approved_by?: string; // Slack user id of the approver, for the audit finding
  approved_at: string; // ISO 8601
  expires_at: string; // ISO 8601 — unspent grants go stale (APPROVAL_TTL_MS)
}

export interface LogEntry {
  timestamp: string;
  source: string;
  type?: FindingType;
  message: string;
}

/** File metadata from Slack */
export interface SlackFile {
  id: string;
  name: string;
  mimetype: string;
  url_private: string;
  /** URL for downloading with Bearer token (preferred for API downloads) */
  url_private_download?: string;
  /** Local path after download (set by task processing) */
  localPath?: string;
}

/**
 * A simplified attachment on a Slack message.
 *
 * Slack attachments cover several use cases (forwarded messages, permalink
 * unfurls, link previews). We collapse them into a single shape: each entry
 * has its own text and, when known, the original author resolved to a
 * SlackAuthor. This keeps the author + content correlation that flat parallel
 * fields would lose.
 */
export interface SlackAttachment {
  /** Resolved author info, when the attachment carries an author (forwards / message unfurls). */
  author?: SlackAuthor;
  /** Text content of the attachment (forwarded message body, unfurled preview, etc.). */
  text: string;
}
