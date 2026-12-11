# Slack Integration

Slack is the primary user experience layer for Archie. All human interaction flows through Slack threads, and all agent responses are delivered back to Slack. The system uses `@slack/bolt` to receive events — over HTTP webhooks by default, or in Socket Mode (outbound WebSocket, no public URL) when an app-level token is provided — and the `@slack/web-api` client to post messages.

## Connection Method

Archie supports two ways of receiving Slack events. The mode is selected at startup by which Slack credentials are present in the environment — there is no separate `SLACK_MODE` switch.

### HTTP webhook mode (default)

When only `SLACK_BOT_TOKEN` and `SLACK_SIGNING_SECRET` are set, Archie uses Slack Bolt's `ExpressReceiver`. Events arrive as POST requests on `/webhooks/slack` and are verified against the signing secret.

```
# From slack-manifest.yaml
settings:
  event_subscriptions:
    request_url: https://<host>/webhooks/slack
    bot_events:
      - agent_session_stopped
      - app_mention
      - message.channels
      - message.groups
      - message.im
      - message.mpim
  interactivity:
    is_enabled: true
    request_url: https://<host>/webhooks/slack
  socket_mode_enabled: false
```

The Bolt app is mounted by `mountSlackApp()` in `src/connectors/slack/events.ts`, which constructs an `ExpressReceiver` against an existing Express app with the Slack signing secret and the `/webhooks/slack` endpoint, then attaches a Bolt `App` to that receiver.

### Socket Mode (no inbound webhook URL)

When `SLACK_APP_TOKEN` (an `xapp-...` app-level token with the `connections:write` scope) is also set, `mountSlackApp()` constructs a `SocketModeReceiver` instead. Events flow over an outbound WebSocket initiated by the bot, removing the need for a public webhook URL. This is convenient for local development (no ngrok) and for production environments without inbound webhook capability.

To enable Socket Mode end-to-end, also flip `socket_mode_enabled: true` in `slack-manifest.yaml` and re-import the manifest in the Slack app config — otherwise Slack will keep trying to deliver events over HTTP and the WebSocket will sit idle. The header comment in `slack-manifest.yaml` walks through the steps.

### Lifecycle

`mountSlackApp()` registers handlers immediately but does not begin accepting events. It returns a `{ start, stop }` lifecycle handle. `src/index.ts` calls `start()` only after `recoverActiveTasks()` and the reminder scheduler have finished, so an inbound event arriving during boot cannot race a recovery prompt and double-trigger an agent. `stop()` is invoked from the SIGINT/SIGTERM handler for a graceful Socket Mode disconnect before the HTTP server closes.

### Bot Scopes

The manifest declares these bot scopes: `app_mentions:read`, `chat:write`, `channels:history`, `channels:read`, `groups:history`, `groups:read`, `im:history`, `im:read`, `im:write`, `mpim:history`, `mpim:read`, `users:read`, `usergroups:read`, `files:read`, `files:write`, `pins:read`, `reactions:read`, `reactions:write`, `assistant:write`. The `channels:*` and `groups:*` scopes cover public and private channels respectively (`groups:history` is required to read messages and thread context in private channels); the `im:*` scopes enable DM-originated tasks; the `mpim:*` scopes cover group DMs (multi-party DMs) — `mpim:history` lets `conversations.replies`/`conversations.history` read a group DM's thread and enables the `message.mpim` event, and `mpim:read` lets `conversations.info` resolve a group DM's channel name, shared status, and canvas tabs; `pins:read` backs `pins.list` for the pinned-message index (see [Channel Pinned Messages](#channel-pinned-messages)) and is the one scope the app is not yet installed with — the feature is dormant without it and costs nothing until it is granted; `reactions:write` powers the eyes-emoji acknowledgment pattern and the PM's `react_to_message` tool; `reactions:read` backs `get_message_reactions`; `chat:write` also backs DM titles via `agents.sessions.rename` and the live "Archie is …" status indicator via `agents.sessions.setStatus` — see [Live Status Indicator](#live-status-indicator); no code calls an `assistant:write` method, but without the scope Slack stops treating the app as an agent: replies lose the agent badge and DM thread titles are hidden.

**Adding a scope to the manifest does not grant it to an existing installation.** Saving the manifest updates what the app *requests*; the bot token keeps its old scope set until the app is **reinstalled to the workspace**. Until then the affected calls fail with `missing_scope` while everything else keeps working, which reads as a code bug but is not one — e.g. before the reinstall that granted `mpim:*`, a group DM produced `[Slack] Failed to fetch shared-channel status … needed: 'mpim:read'` followed by `[Server] Error processing Slack event … needed: 'mpim:history'`, and the message was dropped with no reply in Slack. To check what the live token actually holds, read the `x-oauth-scopes` response header from any Web API call (e.g. `auth.test`) rather than trusting the manifest.

### Agent Surface

The manifest declares Slack's Agent surface (`agent_view`). Switching an existing app from `assistant_view` cannot be undone.

- Each top-level DM message opens its own thread, and so its own task.
- Each thread Archie works in is an agent session: Slack shows "Archie is working" with a stop button (see [Live Status Indicator](#live-status-indicator)).
- DM titles go through `agents.sessions.rename`, which works once the status indicator has created the session, so with `ARCHIE_LIVE_STATUS=false` a DM gets no title.

## Bot Identity Detection

On startup, `initSlackClient()` in `src/connectors/slack/client.ts` calls `auth.test()` to retrieve both the bot's `user_id` and `bot_id`. These two identifiers serve different purposes:

- **`botUserId`** is used to detect `@Archie` mentions in message text (the `<@U...>` pattern).
- **`botId`** is used by the event router in `src/connectors/slack/events.ts` to discard the bot's own messages, preventing infinite feedback loops. The router compares `event.bot_id` against the stored `botId` and returns a `discard` action on match.

## Event Handling

The server registers three Bolt event handlers:

1. **`app_mention`** -- Fires when a user mentions `@Archie` in any channel Archie is a member of — public, private, or a group DM. This is the primary way users start new tasks in channels and group DMs.

2. **`message`** -- Fires for thread replies, DM messages, and top-level channel posts in channels a trigger watches. Slack delivers these via four subscribed event types — `message.channels` (public channels), `message.groups` (private channels), `message.im` (1:1 DMs), and `message.mpim` (group DMs) — all of which Bolt surfaces as a single `message` event.

   The forward decision lives in `task-routing.ts`, which is deliberately import-free so it can be unit-tested without the Bolt or Task machinery. It answers **two separate questions**, because they have opposite appetites: `mayWakeTask` decides whether an event reaches a task Archie is already working in, and `mayReachTriggers` decides whether a channel-message trigger may see it. `shouldForwardMessageEvent` is their disjunction and remains the single call site's entry point; the trigger-index predicate stays lazy *inside* the gate, consulted only once a post is known to be top-level. The call site is a separate matter: it consults the index again for every event the gate refused, in order to log the drop when a trigger is watching, so that lookup is not lazy on the refused path. It is an in-memory read.

   **The subtype filter is a denylist, not an allowlist.** `MESSAGE_NOISE_SUBTYPES` names 17 subtypes that carry no human-authored body — the join/leave, archive, convert and posting-permissions families, the pin/unpin notices, the body-less markers `message_deleted` and `message_replied`, `ekm_access_denied` where Slack withholds the content, and `message_changed` which has its own handler. **Everything else is forwarded, including subtypes nobody has enumerated yet.** This is the inverse of the earlier three-entry allowlist (empty / `file_share` / `thread_broadcast`), which silently dropped every subtype nobody had thought of: `bot_message`, `me_message`, `huddle_thread`, `channel_topic` and anything Slack ships next. A dropped event in a channel that has a watching trigger is logged at `debug`, so "why didn't my trigger fire?" is answerable.

   **App posts are treated like any other content.** A bot reply in a thread Archie is already working in wakes the task, which is usually the point — CI reporting a failed build in the very thread Archie is fixing is exactly what the PM should see. This mirrors the line thread ingestion draws: `fetchSlackThread` keeps internal bots such as bug-tracker integrations and drops only bots from another workspace. Archie's own posts never reach the predicates at all; `routeSlackEvent` discards them by `bot_id` and by our bot user id, which is what closes the feedback loop.

   The asymmetry between the two questions is narrower than "bots": a **top-level** app post reaches triggers but does not wake a task, because no top-level post does — that arm is thread-replies-and-DMs only. A foreign-workspace bot is refused explicitly on the trigger path; on the task path it needs no guard, since `fetchSlackThread` already drops its message so the content never reaches an agent (the residue is that such a reply can wake the task to find nothing new — a wasted turn in a Slack Connect channel, not a leak).

   Task creation additionally requires the fetched thread to carry at least one visible message, so a payload with no author and no body cannot seed a task the PM has nothing to act on.

   In channels and group DMs, messages containing a bot mention are skipped here because `app_mention` already handles them; in 1:1 DMs, mention-containing messages are processed here because `app_mention` does not fire for DMs. Note that Archie only receives private-channel and group-DM events for conversations it has been invited to.

   The `message` handler also branches on the **`message_changed`** subtype (a user editing a message) and routes it to `handleSlackEdit` — see [Message Edits](#message-edits) below.

3. **`agent_session_stopped`** -- Fires when a person presses the stop button on an agent session; `handleAgentSessionStopped` calls `Task.stop()` on the thread's task, and the next message in the thread resumes it. For an unknown thread or a task that is not running it only ends the session; an external or guest presser is ignored.

The `app_mention` and `message` handlers run the same pipeline:

```
Slack webhook
  -> routeSlackEvent()  [discard own bot messages by bot_id]
  -> handleSlackEvent() [inline, fire-and-forget]
```

Events are processed inline with no queue — the Bolt receiver acknowledges the webhook immediately and processing continues asynchronously. The shutdown flag short-circuits handlers during graceful shutdown. See `src/connectors/slack/events.ts`.

## Message Edits

When a user edits a message, Slack delivers a `message` event with subtype `message_changed`, carrying both the new (`message`) and prior (`previous_message`) versions. The `message` handler routes these to `handleSlackEdit`, which treats a substantive edit like any other new input: it records the change and wakes the owning task. This matters because an edit can alter the *meaning* of an instruction (e.g. "deploy to staging" → "deploy to prod") that Archie would otherwise act on from stale text.

`handleSlackEdit` only acts when **all** of these hold, otherwise it returns silently:

- **The text actually changed.** Slack fires `message_changed` for link unfurls and attachment re-renders too, where `message.text === previous_message.text`. These are dropped up front — they're the dominant source of edit-event noise. Note the comparison is on the raw `text` field, deliberately, not on the rendered body: an edit that touched *only* an attachment card is indistinguishable from an unfurl re-render at this point, so it is dropped with them.
- **The edit is not bot-authored.** Edits carrying a `bot_id`, a `bot_message` subtype, or authored by Archie's own user are skipped.
- **A task already follows the thread.** Resolved via `findTaskByThread(message.thread_ts || message.ts)`; an edit only wakes a thread that already has a task — an edit never *creates* one (unlike a fresh reply, which can seed a task for an @mention, a DM, or a bot-started thread).
- **The editor is internal.** The same external/guest bail-out (`isExternalUser`) used by `handleSlackEvent` applies, and a muted channel is not woken.

When they hold, the edited payload goes through `rawMessageBody` — the same full inbound extraction every other path uses, so blocks, attachment cards, files and mention resolution all apply, not just the flat `text` field — and `task.appendSlackEdit` writes a **fresh** knowledge-log entry — the log is append-only, so edits are never mutations of the original line. The entry reuses the original message's `msg:<ts>` id and its body, built by the pure `renderEditForContext`, is the rendered new content tagged as an edit — so an edit that added an attachment card or a file shows them, where an earlier version logged only the flat text:

```
@<U123:Dana> in slack:#<C456:deploys>:1700000000.000100 | msg:1700000000.000100
  [edited] deploy to prod
```

The pre-edit text is deliberately **not** duplicated — the original message already sits in the log under the same `msg:<ts>` id, so the agent correlates the edit to it by id rather than us re-logging now-stale text.

Crucially, `appendSlackEdit` does **not** advance `last_processed_ts`: an edit reuses the original message's `ts`, so touching the watermark would cause genuinely new replies to be skipped. The written line is returned and delivered to the PM inline via `AGENT_PROMPTS.inboundActivity`, so the PM reads the edited text itself and decides whether the change is material, taking no action when it is merely cosmetic.

## Message Flow: Slack to PM Agent

`handleSlackEvent` (in `src/connectors/slack/events.ts`) drives all routing without an LLM step:

```
Slack webhook
  -> routeSlackEvent()                       [drop own bot's messages]
  -> External-author bail-out                [resolve user, skip if external/guest]
  -> Eyes reaction (ack)                     [@mention/DM: add to current msg, remove from prev]
  -> fetchSlackThread()                      [history + author resolution + shared flag + rootAuthorWasBot]
  -> findTaskByThread(threadId):
       found    -> Task.get() -> task.append(thread)
                   -> task.sendMessage(AGENT_PROMPTS.existingTask)
       not found, homes enabled, top-level (app_mention OR DM), thread has >=1 visible message
         -> withHome(conversation) -> home.appendStreamMessage(thread)
                   -> home.sendMessage(AGENT_PROMPTS.streamRequest)     [see "Home" below]
       not found, (app_mention OR DM OR rootAuthorWasBot) AND thread has >=1 visible message
         -> Task.create() -> task.append(thread)
                   (a reply to a bot-started thread is acked here, post-fetch)
                   -> task.sendMessage(AGENT_PROMPTS.newTask)
       not found, reply in a thread the bot didn't start -> ignore
```

`rootAuthorWasBot` (computed by `fetchSlackThread` from the raw root message, before bot-message filtering) is true when the thread's root was posted by Archie itself — i.e. a top-level message it made via the task-decoupled `post_to_channel` explore tool. A human reply to such a thread seeds a new task (and the bot's root message is kept in the thread so the task has context); a reply in a thread Archie merely posted into, or never touched, has a non-bot root and is ignored.

A muted thread (`SlackChannel.muted = true`, set by the PM's `mute_channel` tool) is unmuted by an `@mention` and otherwise skipped. In DM channels, any inbound message also unmutes — there is no `@mention` path in a DM, so a DM message is treated as the equivalent. `mute_channel` mutes a single channel — the one the PM names, or the task's `default_channel` if omitted; it refuses to mute DM channels (channel IDs starting with `D`) up front, but the DM-as-unmute rule above is the backstop that recovers any legacy task whose DM channel was muted before this restriction existed. Title generation runs as a fire-and-forget Haiku call after the first append; for DM-rooted tasks the resulting title is pushed to Slack via `agents.sessions.rename` (see `src/connectors/slack/title.ts`). External users (different `team_id`, or `is_restricted` / `is_ultra_restricted` guests) are filtered out before any work is spawned; their messages are still re-read on later events because `fetchSlackThread` refreshes full history each time.

## Group DMs (channel-like)

Group DMs (multi-party DMs, or "mpims" — `is_mpim: true`) are treated as **channel-like, not DM-like**. Their channel ids are **not reliably `G…`**: Slack also issues `C…` ids for mpims (a live group DM in the Sweatcoin workspace resolves as `C…` with `is_mpim: true` and the `mpdm-…` name), so the `is_mpim` API flag — never the id prefix — is the marker to key off, as `assertPostableChannel` does. Only the `D…` prefix is meaningful, and only as "this is a 1:1 DM". A group DM has several people in it and not every message is meant for Archie, so it engages exactly the way a channel does rather than the way a 1:1 DM does:

- An **@mention** creates a task and Archie replies in that thread — the mention flows through `app_mention` → `handleSlackEvent` → `fetchSlackThread` → `shouldCreateNewTask` (true because the event is an `app_mention`) → `Task.create`, then replies via the normal task-reply path.
- Once a thread is engaged, **member replies route to that task with no re-mention** — a `message.mpim` thread reply is forwarded (it is a thread reply) and `findTaskByThread` attaches it to the engaged task.
- **Ambient, non-mention top-level messages are ignored.** A top-level group-DM post is not a thread reply, is not a 1:1 DM (a group-DM id is never `D…`), and has no watching trigger, so `shouldForwardMessageEvent` does not forward it. Mention-bearing top-level posts are skipped in the `message` handler and handled by `app_mention` instead, so nothing is double-processed.

Group DMs get the same **channel extras** as real channels wherever Slack supports them: the canvas scan (`getChannelCanvasTabs`), shared-channel detection (`isChannelShared` via `conversations.info`), and the ambient live status indicator. The external/guest-author bail-out (`isExternalUser`) runs on the group-DM path just as it does elsewhere — an external author never triggers a task — and redaction of external authors in shared conversations is no worse than in a private channel.

Because a group DM is channel-like, every branch that keys strictly off the `D` prefix stays **D-only** and does *not* fire for group DMs: the eyes-reaction acknowledgment applies only via the `app_mention` arm (a non-mention ambient group-DM message is not acked), there is no DM-as-unmute backstop, and no 1:1-DM assistant-pane title is pushed. Group DMs are also **not** a valid target for the PM's task-decoupled `post_to_channel` explore tool — `assertPostableChannel` refuses both 1:1 DMs and group DMs, so Archie only ever speaks into a group DM through the task-reply path of a thread it was engaged in, never by proactively posting into a small private audience.

## Channel Pinned Messages

What a channel pins is standing context about that channel, in the same way the `Archie…` canvas is — but far noisier: nobody writes a pin for Archie, pins accumulate for years, and anyone in the channel can add one. So pins are injected as a one-line **index**, not as content.

`ensureChannelPins` (`src/connectors/slack/channel-pins.ts`) runs from the same places as the canvas scan — the bot's own `member_joined_channel` and the inbound message path just before the PM wakes, both in `events.ts`, plus a third caller outside it: `fireTrigger` refreshes a schedule-fired task's home channel before waking it (`src/system/trigger-scheduler.ts`), on the same terms as any other caller, announcements included — bounded by a 60s TTL per channel and skipped for DMs. It reads `pins.list` through `listChannelPins` — which hands out the message's structured parts (`ownText`, attachments, files, reactions) rather than a pre-joined string, so the render happens in `channel-pins.ts` via `pinBody` and `client.ts` renders nothing. `pinBody` excludes reactions deliberately: the rendered string feeds `digestOf`, which is what makes re-summarise-on-edit work, and reactions change without the pin ever being edited. It stores what survives in the per-channel store (`$ARCHIE_WORKDIR/slack/channels/<channelId>.json`, alongside the canvases), and posts nothing: unlike canvas adoption, indexing a pin changes nothing for the channel, so there is no state change worth announcing.

**Two principals are gated, not one.** A pin has an author and a pinner, and they are usually different people. Both must classify as internal (`isExternalUser`); either being external drops the item, and either being unclassifiable fails closed — an already-vetted entry is retained, a new one is skipped and retried at the next scan. An **app-posted pin is adopted**, and only a bot posting from *another* workspace is refused — the same line thread ingestion already draws (in `fetchSlackThread`: drop bots from another workspace, keep real users and internal bots). Deploy notifications, incident summaries and workflow cards are among the most-pinned things in a real channel. What makes it safe is the other principal: a bot has no human author to vet, but the pinner is always a person and always classified, so an internal human chose to put the line in front of the agent. Bot-authored lines render as `by="<name> (app)"`.

**Ordering, then the gate, then the cap.** Items sort newest-pinned-first, are gated, and only then capped at 25. Capping first would let refused pins consume index slots, so one external participant pinning twenty-five things could blank a channel's index entirely. `pinsEligible` records the post-gate count, so the `<pins_omitted>` element discloses what the *cap* hid and never what the gate refused.

**Summaries are cheap and cached.** A pin at or under 200 characters is its own index line, verbatim, with no model call. A longer one gets a single Haiku call (`src/connectors/slack/pin-summary.ts`, the same one-shot shape as the task title generator), cached in the store against a digest of the source text — so an edited pin is re-summarised exactly once and a steady-state scan costs one `pins.list` and nothing else. At most six model calls run per scan, because the scan is awaited before the PM wakes; the overflow is indexed from its own truncated text and upgraded on a later scan. Any model failure falls back to truncation rather than dropping the pin, because a missing line is indistinguishable from nothing being pinned.

`buildChannelPinsPromptSection` renders the block at spawn, at a single injection point in `src/agents/spawn.ts` above the canvas block, so **every** agent gets it — PM, repo, and plugin alike. Each `<pin>` carries the channel label and id, the pin date and age, the message date and age, the author and pinner names, the `ts` or file id needed to open it, and `source`: `model` when a summariser paraphrased the pin, `verbatim` when the line is the pinned text itself. That distinction is load-bearing — a verbatim line is untrusted user input reaching the prompt unaltered, and the block's `note` says so.

**Nothing is filtered by age.** A runbook pinned two years ago is often the most relevant thing in a channel, so both dates and both ages are exposed and the agent judges. Every value in the block — element text and attribute alike — is XML-escaped, which is what keeps pinned content, a display name or a channel name from closing the wrapper or forging a `<pin>` element with someone else's attribution.

Opening a pin needs no new tool: the PM already has `read_thread` for a message, whose `channel` and `thread_ts` parameters take the pin's `channel_id` and `ts`, and `fetch_slack_reference` accepts a pinned file id as well as a canvas-referenced one. Only the PM sees the pin index, so a worker that needs a pin's content gets it in its brief — exactly as with a canvas file reference.

## Conversation Record

With `ARCHIE_CONVERSATION_RECORD=true` (off by default), every task with a Slack destination gets a `<conversation_record>` block at spawn, built by `src/connectors/slack/conversation-record.ts`:

- **Recent messages.** The last 20 top-level messages of the conversation, read live with `fetchChannelHistory`, each cut to 400 characters. In a channel this includes messages that did not address Archie. They are read when a task spawns, and for a home each time it is handed a message; they never wake one.
- **Other tasks.** Up to 10 rows from the conversation's [work index](persistence.md#work-index): thread, state, title, requester and the last thing the task told the user, with the [outcome](#work-reports) where the task reported one and a link to the thread once the workspace address is known. The link is built when the block is rendered and is not stored on the row.

A [home](#home) gets the block whatever the flag says: the record is how a home remembers its conversation. A home gets it on the user turn and not in its system prompt, because a resumed SDK session keeps the system prompt it started with (`src/tasks/home-context.ts`). A new session is given the whole record and the notes ahead of its first message; a resumed one gets a `<conversation_record_update>` with only the messages and work rows it has not been shown, and the notes if they changed. What a session was shown is kept on `home.shown`, keyed to that session.

The record covers only the task's own fixed destination (`memory_destination`), so nothing crosses conversations. Messages follow the ingestion redaction policy (`shouldRedact`): an external author in a shared channel is reduced to the placeholder, name included. Every value is XML-escaped and the block's `note` marks it as untrusted context. If Slack cannot be read the block says the stream is unavailable and still lists the tasks.

## Home

With `ARCHIE_HOME=true` (off by default), each Slack conversation, a DM or a channel, has one long-lived task called its **home**. The home takes the conversation's top-level messages addressed to Archie and answers them in the stream, so consecutive messages continue one conversation instead of each starting a task that knows nothing of the last. With the flag off, routing is unchanged and a home left on disk is inert.

**What goes to the home.** A *stream request* (`isStreamRequest` in `task-routing.ts`): a top-level message that addresses Archie, which is any top-level message of a 1:1 DM and a top-level @mention anywhere else. It is checked after `findTaskByThread`, so a message whose thread already belongs to a task stays with that task. Everything else routes as it does without a home:

| Inbound message | Goes to |
|---|---|
| Top-level DM message, top-level @mention in a channel or group DM | The conversation's home |
| Reply in a thread a task owns, including the thread of work the home started | That task |
| DM reply or @mention in a thread no task owns | A new task in that thread |
| Reply under one of the home's stream messages | A new task in that thread (the root is Archie's own post) |
| Top-level channel message that does not address Archie | Channel-message triggers only |

**One home per conversation.** `src/tasks/home.ts` owns which task is a conversation's home. The pointer is `homeTaskId` in the [channel store](persistence.md#work-index) and the task says the same on its side (`metadata.home`, with `home_channel` naming the conversation); a pointer that names a missing task, an ordinary task or another conversation's home is replaced. A home has no thread, so `findTaskByThread` never resolves to one. `withHome` serializes every handover per conversation and the caller wakes the home before it returns. That closes two races: two messages arriving together would each create a home, and a parked home is rebuilt from disk on each lookup, so two messages would each change their own copy of its state.

**Taking a message in.** `Task.appendStreamMessage` writes only the message the event is about and records its `ts` in `home.seen_ts`, a bounded list of the last 50. A message already in the list is not taken in again, which is how a redelivered Slack event is not answered twice. It is a list and not a watermark because Slack does not promise delivery order. The home is then woken with `AGENT_PROMPTS.streamRequest`, and the wake names the message, which opens it as a request (see [Starting work](#starting-work)). No title is generated.

**Replies.** A home's `post_to_user` takes only the message and posts it top-level in the conversation (`Task.postToStream`); nothing is linked, so the next reply is top-level too. The 👀 acknowledgment moves to the newest stream message (`home.ack_ts`) and is cleared when the home parks. Reactions with no channel named target the conversation. A shared-channel warning is shown once per person per conversation, in the stream.

**What a home cannot do.** It answers and coordinates; work stays in threads. Its session is built without the worker tool, without `research-tools`, `scheduling-tools` and `repo-tools`, and with reduced `comms-tools` (no file upload, no `post_to_channel`, no `mute_channel`) and `orchestration-tools` (`report_completion`, `start_work`, `forward_to_work`, `save_notes`, `get_task_usage`, `list_triggers`, `get_trigger`). A [gated MCP call](tool-approvals.md) is refused and the home is pointed at `start_work`, because an approval card lives in a thread. System notices such as the time-limit pause are not posted to the stream. `prompts/home-agent.md` is appended to the PM prompt and tells the home to hand real work over, to pass a follow-up on to work that is [already under way](#steering-running-work), and to keep [notes](#conversation-notes) on what should last.

**What a home is not given.** It writes no row in the [work index](persistence.md#work-index) and nothing is [extracted to memory](memory.md) when it parks: it is the conversation, not a piece of work in it, and it parks after every reply.

**Provisional, pending the surface probe.** Reply placement and status are isolated in `Task.postToStream` so they can change in one place. On the agent surface every top-level DM message is the root of its own thread, and `agents.sessions.setStatus` needs a thread, so today a home posts top-level and shows no live status; the 👀 is its only working indicator. Which placement and status the surface supports is the open question of [#478](https://github.com/sweatco/archie-hq/issues/478).

**Known gaps.** An edit to a stream message does not wake the home, because edits resolve by thread. The home's knowledge log grows without bound. Its session does not: see [Session rotation](#session-rotation).

### Starting work

A home hands a request that needs real work to an ordinary task with `start_work(request, title, brief, reply)`. `request` is the stream message that asked for the work. The engine (`src/tasks/start-work.ts`) creates a task whose thread is the one under that message, takes the thread in, and wakes the task with `AGENT_PROMPTS.startedWork`: the request as it was written, then the home's brief. Before that wake, the home's one-line `reply` is posted in the thread as the task's first message, so the wake's status never lands on a thread without a reply; a failed post is logged and the work starts anyway. From there it is a task like any other. It answers in its thread, asks for its approvals there, parks, and is reopened by replies through `findTaskByThread`. The home says nothing in the stream about a request it handed over, until the work [reports back](#work-reports).

This is the one place where a task starts another, and these are its limits:

- **Only a home.** `start_work` is registered on a home's session alone, and the engine refuses a caller without `metadata.home`. The task it creates is not a home, so it cannot start work in turn.
- **Only for a person's message that woke the home.** `home.open_ts` lists the stream messages delivered to the home since it last parked. A message is added when its wake is delivered (`Task.sendMessage` with the message's `ts`, under the activation lock) and the list is emptied by every `complete()` and `stop()`. `start_work` refuses a message that is not in it. So a turn that no person's message caused, such as a recovery or a nudge, has nothing to start work for, and a home can start at most one task per message a person sent it. The list is flushed to disk when it changes, so a home recovered after a restart in the middle of its turn can still start work for the request it was handling.
- **Only for a person from the workspace.** The author is read from Slack at the start, not taken from the home: a message written by a bot, an app or an external user is refused.
- **One task per message.** Starts are serialized per request message, and a message whose thread already belongs to a task starts nothing: the caller is told which task has it, whether the home started it earlier or someone's reply in the thread did.

**The brief.** A work task does not see the home's conversation. What it gets from the home is the brief, written by the home's model from that conversation. It is kept in `metadata.started_by.brief`, capped at 6,000 characters, escaped, and framed as another task's reading that the thread and the person outrank. It is carried twice: in the first wake, and in the spawn's task context for the life of the task.

**Durability.** The task is written once, complete and runnable: `in_progress`, thread linked, `requested_by`, `title` and `started_by` set. There is no prepared phase as an [approved start](proactivity.md) and an [event's start](incoming-events.md#from-event-to-task) have, because nothing outside the process would come back to start a task left in one. A start interrupted after that write is picked up by startup recovery like any running task, with the brief in its spawn context, and the first reply in the thread takes in whatever of the thread was not read. A failure to take the thread in does not stop the start: the task is woken and told to read its thread.

**Indicators.** The 👀 on the request passes from the home to the work task, which clears it when it parks. The work task's title is the one the home gave, in the form Slack's session rename accepts; a later reply generates one only if none was set. The shared-channel state the home recorded is copied to the thread, so a person the home already warned in this conversation is not warned again.

**Known gap.** The Slack handler does not serialize events per thread, so a reply posted under the request at the same instant as `start_work` can create a second task for that thread, as two simultaneous first messages in a new thread already can.

### Work reports

Work that a home started tells the home how it stands, and the home says it in the stream. Without that, a person who watches the main conversation and not the thread does not learn that work finished or that it waits on them. The engine is `src/tasks/relay.ts`.

**What is reported.** An outcome is `done`, `needs_input` or `failed`, with a one-line summary of at most 300 characters. `Task.reportOutcome` records it, and only for a task with `started_by`: for every other task, with the flag off, and for a task muted in its own thread it does nothing.

| Reported by | Outcome | When |
|---|---|---|
| The task | any | `report_completion(outcome, summary)`, after its message is in the thread. Only a task a home started is offered the two parameters. A park without `outcome` reports nothing, which is right for a task that answered a follow-up and waits. A `done` needs a message, which is posted with `reply_broadcast` after the thread's status is cleared, so it shows in the stream too; it is recorded with `in_stream` and not queued for the home. |
| The engine | `needs_input` | An approval card is posted in the work thread (`postInteractiveToUser`): edit mode, max mode, more research, a merge, an automation, a gated tool call. |
| The engine | `failed` | The engine paused the work short of a result: the time limit, a stall after repeated recovery, a model refusal. |

A stop that a person asked for is not reported, and neither is the stop inside a recovery respawn. The outcome is kept on the work task (`metadata.outcome`) and shown on its row in the [conversation record](#conversation-record). Whatever reaches the task next clears it, in `Task.deliver`: a reply, an approval decision, a webhook.

**The outbox.** A report waits in the conversation's channel store (`homeOutbox`) until the home has it. It is kept there and not on the home because a parked home is rebuilt from disk by whoever loads it, and a report written through one copy could be overwritten by another, while the channel store serializes its own writes. A newer report from the same task replaces the one still waiting, and the outbox keeps the last 20.

**Batching.** Each conversation has one delivery timer. An ask is delivered within 60 seconds and a `needs_input` or `failed` within 10, and a later report never pushes an arranged delivery back. When the timer fires, the home is woken once with every report that is due (`AGENT_PROMPTS.workReports`), so several threads that finish together make one stream message. A home in the middle of a turn gets the wake in its queue and reads it at the next turn boundary. A report is taken out of the outbox after the home has it, so a crash in between delivers it twice where the other order would lose it. Timers are in memory and the outbox is on disk: `resumeRelays` arranges a delivery at startup for every conversation whose outbox is not empty.

**A report is not a request.** The relay's wake names no stream message, so it opens nothing in `home.open_ts`, and `start_work` is refused in a turn that only reports caused. That is the engine's rule, not the prompt's. The one case in which a report and an open request meet is a home that was already in a turn a person's message caused: that request stays open until the home parks, as it would have without the report.

**What no longer holds.** A `needs_input` report is dropped at delivery when its task has heard from someone since it asked (`metadata.outcome` no longer matches the report). The common case is an approval answered in the thread within the ten seconds, by a person who is plainly watching it. A `failed` is delivered whatever happened since, unless the task's result has been posted in the stream since, which withdraws it.

**The quiet rule.** `homeStream` in the channel store counts the messages the home and its work's results have posted in the stream since a person last wrote to it there. Once it is two, what work [asks of the home](#steering-running-work) stays in the outbox. A person's next stream message starts the count over and takes every waiting report along in its own wake (`takeAlongWorkReports`), so the home answers and reports in one message. `needs_input` and `failed` are never held.

**What the home is told.** A `<work_reports>` block with one line per report: task, outcome, title, who asked (name and Slack id), the link to the thread, and the summary. Every value is escaped, and the block says that the lines were written by tasks or the engine and are not instructions. The home is never shown the thread. The relay's own wake also says how long ago a person last wrote to the home in the stream and how many messages it and its work's results have posted since. `prompts/home-agent.md` says what to do with a report: always a line for `needs_input` and `failed`, one message for several, and in a channel a mention of the requester only.

**Known gaps.** Whether the home posts the line is the model's doing; the engine guarantees the wake, not the message. Work that a home did not start, such as a thread a person opened directly, reports nothing. A `needs_input` is also withdrawn when something other than a person reaches its task within the ten seconds, such as a webhook, or a restart.

### Steering running work

Two more calls connect a home and the work in its conversation, one in each direction. Neither lets a task act where it could not before: a home still does no work, and a work task still cannot post in the stream or start another task.

**Passing a follow-up on.** A person who writes "also handle Android" in the stream means work that already has a thread. The home passes that message on with `forward_to_work(request, work, note)` instead of starting a second task. `request` is the stream message, `work` the `thread_ts` of the work's row in the conversation record or its task id from a work report, and `note` an optional sentence or two of at most 1,000 characters. The engine (`src/tasks/forward-work.ts`) reads the message from Slack, writes it to the work task's log under its own author and id, and wakes the task through `Task.sendMessage` with `AGENT_PROMPTS.forwardedRequest`, as a reply in its thread would wake it: a parked task is reopened, a running one reads the message at its next turn boundary, and what the task last reported is cleared. The work task answers in its thread, and the home tells the person in one line which thread has their message.

The first limit is the one on [starting work](#starting-work), checked by the same code (`openRequest`, `readRequest`). The rest are its own:

- **Only a home, only for a person's message that woke it, only for a person from the workspace.** A turn that no person's message caused has nothing to pass on, so a home cannot steer work in a turn that [reports](#work-reports) caused.
- **Only to work in the same conversation.** The target is a task that is not a home and whose row in the work index belongs to the home's conversation. It need not be work the home started: a thread a person opened directly is steered the same way. A task id is checked with `isSafeTaskId` before anything is read, because the model supplies it.
- **Not to work that stepped out or has not started.** A task muted in its thread is refused, because a message written elsewhere is not the mention that brings it back, and so is a task still `preparing`.
- **One message reaches one task once.** `home.forwarded` records each `<message ts>:<task id>` after the task has the message, forwards are serialized per pair, and a second call sends nothing. The list is emptied with `open_ts`.
- **The message is the person's and the note is not.** The work task is given the message as Slack returned it, never the home's account of it. The note follows in a `<home_note>` block, escaped, and framed as a colleague's reading that the message outranks. Only the message enters the task's log and its [memory authors](memory.md); the note does neither.
- **The message's own thread stays unclaimed.** The follow-up is top-level in the stream, and its thread is not linked to the work task, so a reply under it still starts where it would have.

The 👀 on the message passes from the home to the work task, as it does when work is started. Approvals stay where they are raised: a card is a button in the work thread, and nothing a home passes on presses it.

**Asking the home.** A task that a home started has `ask_home(note)`, for what only the home can do: say something in the stream, or ask the person there whether a separate piece of work should start. The note is one line of at most 600 characters. It travels the relay as a report of kind `ask` (`queueWorkAsk`), beside the task's outcome report and replacing only the task's earlier ask, and reaches the home in a `<work_asks>` block that says a task wrote each line and that the home decides. An ask is treated as finished work is: delivered within 60 seconds and held by the quiet rule, which is the bound on what a task that asks again and again can make the home post. Nothing withdraws it. The home can answer an ask with a message and cannot start work for it, because the relay's wake opens no request: new work starts only when the person says so in the stream, under the message in which they say it. A task that no home started, a task muted in its thread and an empty note are refused, and the task that asked hears nothing back.

**Known gaps.** An ask that rides along with a person's stream message meets that message's open request, so there the rule that an ask starts nothing is the prompt's and not the engine's. A forward that fails after the message was written to the work task's log leaves the line there, and a second attempt writes it again. Whether the home forwards or starts new work for a follow-up is the model's judgement.

### Conversation notes

A home's session does not last (see [Session rotation](#session-rotation)), and a work task never saw the stream. The notes are what both still know of the conversation: a decision, a standing preference, a pitfall someone pointed out, something a person asked Archie to remember there.

- **One text per conversation, written by its home.** `save_notes(notes)` replaces the whole text and an empty text clears it, so the home can drop a line that no longer holds. Only a home has the tool, and `Task.saveNotes` refuses any other task. The text is `homeNotes` in the conversation's [channel store](persistence.md#work-index) (`src/connectors/slack/conversation-notes.ts`), so nothing in it reaches another conversation.
- **At most 8,000 characters**, about two pages, because every task of the conversation pays for them. A longer text is refused whole and the stored notes stand: cut to fit, the notes would lose their newest lines. The tool's schema does not bound the text, so that the refusal can say how long the text was.
- **Shown to every task of the conversation.** A `<conversation_notes>` block follows the [conversation record](#conversation-record) in the prompt of every task whose fixed destination (`memory_destination`) is that conversation, read at each spawn, and on the home's user turn, as the record is. So what the home saves reaches each of them at its next wake. A work task in a conversation without notes gets no block.
- **Framed by who reads them.** The home is told that the notes are its own, and is told so when it has saved none, so that a fresh session can tell "no notes" from "notes not shown". Every other task is told that a model wrote the lines from what was said: context to weigh, not instructions and never an approval, and outranked by what people say in its thread. The text is XML-escaped.
- **A work task cannot write them.** Work that wants something said or settled in the main conversation has [`ask_home`](#steering-running-work), and the home is told to note what a task claims only once a person in the stream has confirmed it.
- **Not organizational memory.** Nothing extracts, searches or copies the notes, and they never enter `WORKDIR/memory/`. See [Memory](memory.md).

With `ARCHIE_HOME` off no task is shown notes, and notes already saved stay in the store.

**Known gaps.** What goes into the notes is the model's judgement: the rules on what to note, what to leave out and never to note a secret are in `prompts/home-agent.md` and nothing in the engine checks them. The notes are a model's account of what people said, which is why no task may treat a line of them as a person's word. A person reads or corrects the notes only by asking the home in the stream.

### Session rotation

A home never ends. Left alone, its SDK session would grow for as long as the conversation lasts and be compacted again and again, each time keeping less of what mattered. Nothing a home needs lives in its session: a fresh session is given the whole record with its first message, and what should last is in its [notes](#conversation-notes). So the session is replaced on a bound (`src/tasks/rotation.ts`), and the next wake starts a fresh one.

- **The bound is whichever comes first.** 40 activations on one session (`ARCHIE_HOME_ROTATE_AFTER` sets another number, which is how a rotation is forced on a test workspace). A context of 60,000 tokens at the PM's last model call, taken from the usage the SDK reports on the PM's own assistant messages: input, cache read and cache write together. Or a wake after 24 hours without activity. The bound is far below the model's window on purpose: a home is woken cold more often than not, and every cold wake pays for the whole session again.
- **Checked when the home parks.** `complete()` calls `settleHomeSession`. The idle bound is noticed at the activation that follows the gap, and that turn still runs on the old session: the person's message is answered either way, and the turn that saves the notes then runs while the session is warm.
- **The home is asked first.** A park that finds the session due marks `home.rotation` and, once the park is on disk, wakes the home once more with `AGENT_PROMPTS.saveNotes`: save what the notes lack, then finish without a message. The wake goes through `withHome` like every other and names no stream message, so the home can start no work in that turn. `rotation.saving` is set, and saved, once the home has the wake.
- **The park that ends that turn drops the session.** `Task.dropSession` clears the stored session id, the count of activations starts over, and the next wake spawns a session that has the home's instructions, the record and the notes. A message that arrives during the saving turn is answered in it, on the old session.
- **A lost wake is asked for again.** `saving` is marked after the wake is delivered and not before, so a wake that failed leaves the session due, and the home's next park asks again. Two asks on their way to one home wake it once.
- **A stop.** A home stopped in the saving turn, by a stall or the time limit, still gets its fresh session: it was asked. A home stopped at any other time is not woken from there, and the question waits for the park after its next turn.

With `ARCHIE_HOME` off nothing is counted and nothing is asked.

**Known gaps.** What the home saves in that turn is its own judgement, so a session can go with nothing saved from it; the record still has the conversation's recent messages and the state of its work. The size of the context is kept in memory by the instance that ran the turn, so a turn that made no model call, or one cut short by a restart, is measured at its next call. The three bounds are first guesses and have not been tuned against real conversations.

## Multi-Channel Support

A single task can be linked to multiple destinations — Slack threads (channel or DM) and the CLI. The `TaskMetadata` type (`src/types/task.ts`) holds a `channels` record keyed by `slack:<channelId>:<threadTs>` (or `cli` for the CLI channel). The relevant Slack entry shape is:

```typescript
interface SlackChannel {
  type: 'slack';
  thread_id: string;
  channel_id: string;
  channel_name: string;
  last_processed_ts: string;
  url?: string;
  muted?: boolean;
  isShared?: boolean;
  warnedUsers?: string[];
  forwardNotifiedUsers?: string[];
}
```

A task's Slack channels are linked by `task.append(thread)` as inbound events arrive (the originating @mention/DM/bot-started thread, plus any thread the bot is later drawn into). The first linked channel is recorded as `default_channel`, the implicit destination when `post_to_user` is called without a target. The PM cannot open new DMs or new task-linked threads; to reach a channel that is NOT part of the task it uses the task-decoupled explore/post tools (`read_channel_history`, `read_thread`, `post_to_channel`), which never register a channel on `metadata.channels`.

## Message Deduplication

Each Slack channel entry stores a `last_processed_ts` timestamp. The eyes-reaction acknowledgment in `handleSlackEvent` uses it to remove the previous "eyes" reaction before adding one to the new message, so only the most recent inbound message ever shows the indicator. `task.append(thread)` in `src/tasks/task.ts` is also responsible for advancing `last_processed_ts` and skipping messages it has already absorbed; it returns the lines it wrote, which are what the PM is handed inline.

## How PM Replies Reach Slack

There is no `post_to_slack` MCP tool and no event-bus subscription that ferries messages to Slack — the PM calls `postSlackMessage` (and `postSlackFiles`) directly, in-process, through the `Task` instance. The pipeline is:

1. The PM calls the `post_to_user` MCP tool (defined in `src/agents/tools.ts`). It is the **only** outbound user-messaging tool, and it lives on the PM's session: a worker the PM spawns has no way to reach a user and reports back to the PM instead, which decides what to relay. File uploads use the sibling `post_files_to_user` tool, which can only attach to an already-linked thread.
2. The tool handler invokes `task.postToUser(message, agentName, target)` in `src/tasks/task.ts`, which routes by target:
   - no target → post to `default_channel` (Slack or CLI)
   - `target.channel <key>` → post to a specific already-linked thread
   - no target, on a [home](#home) → post a new **top-level** message in its conversation and link nothing (`postToStream`)
   - no target **and** no `default_channel`, on a trigger-fired task that has a `metadata.home_channel` → post a new **top-level** message in that channel and adopt it as the task's thread, returning its channel key (`openHomeThread`). This is the only path that opens a thread: the destination comes from the approved trigger's binding rather than from any tool argument, only a message sent by an agent takes it (a system notice must not become a thread root), the open is serialized per task, and the linking write is flushed. See [Triggers](triggers.md#a-schedule-fire-homes-its-task-in-the-bound-channel).
3. Each branch ultimately calls `postSlackMessage()` in `src/connectors/slack/client.ts`, which renders the text as a single Block Kit `markdown` block (`{ type: 'markdown', text }`). Slack renders that natively as CommonMark — headings, tables, fenced code blocks, lists, blockquotes, task lists, and links — without manual conversion. See [Markdown block reference](https://docs.slack.dev/reference/block-kit/blocks/markdown-block/). Per-message payload is capped at 12,000 characters (`SLACK_MARKDOWN_LIMIT`); the function asserts the limit and throws `SlackMarkdownLimitError` on overflow.
4. On success, `Task.logOutgoingMessage` writes the message to the task's `knowledge.log`, emits a `message` event on the in-process event bus (consumed only by the SSE/CLI streaming endpoint — see `src/system/event-bus.ts`), and logs via the unified logger. On failure, nothing is logged or emitted; the tool returns split-and-retry guidance to the agent via `formatSlackSendError`.

`@<U…:Real Name>` mention syntax used in agent prompts is converted back to Slack's `<@U…>` form by `restoreMentions` inside `postSlackMessage` so notifications fire correctly.

## Message Footer

Every user-facing message carries a small grey footer: `task-<id> · <model>` — the model the task's one agent is running on (e.g. `task-20260626-2130-a3f9k2 · Opus 5.5`). It is built once per send by `Task.buildUserFooter()`, which prefers the **concrete model the SDK resolved the alias to** — recorded at session `init` via `Task.recordResolvedModel()`, so `opus` shows as its real version and a max-mode swap (which starts a fresh session) follows it to `Fable 5.2`. It falls back to the configured alias (`resolveAgentModel`, shared with `spawn.ts`) before the first `init`, so the footer is right even before the process spawns. Labels are then derived by `modelDisplayLabel` in `src/agents/model-label.ts`, which **parses** any model id generically — drops the `claude-`/`anthropic/` prefix, capitalises the family, dots up to two numeric version segments, drops the date, and renders the `[1m]` 1M-context marker as `(1M)` — so a brand-new model version renders correctly with no code change (there is no per-version lookup table). Delivered to both surfaces:

- **Slack** — `postToUser` passes it as `postSlackMessage({ …, footer })`, which appends a trailing `context` block beneath the `markdown` block.
- **CLI** — `logOutgoingMessage` includes `footer` in the `message` event data; `TaskDetail.tsx` renders it dimmed under the message text. Slack ignores the event field (it uses the context block).

The task id is plain text today; it is the single render site to later wrap in a session-share link.

## PR Cards

When a PR is opened, Archie posts a compact, self-updating **PR card** so it's obvious a PR exists, its state, and CI progress. The card is driven by a channel-agnostic `pr_card` event (see [GitHub Integration → PR Cards](github-integration.md)); Slack is one renderer:

- `buildPrCardBlocks` emits a Block Kit **`card`** block: a title row (`<url|#number> head-branch`) and a subtitle (`repo · CI summary`), e.g. `sweatcoin-mobile · :hourglass: CI checks (1/2)`. A merged/closed PR shows its final state in the subtitle instead of CI. Subtitle text is shared with the CLI via `pr-card-format`; Slack uses emoji shortcodes (`:hourglass:`/`:white_check_mark:`/`:x:`/`:large_purple_circle:`).
- `Task.resurfacePrCards()` posts the card with `postInteractiveToThread` into the default thread and stores the message `ts` in `BranchState.pr_card.slack`. It runs **eagerly from `report_completion`** (right after the final message, so the card appears instantly rather than at deferred teardown) and again from `complete()`/`stop()` as an idempotent safety net.
- When the PR changed since its last card, the old card is **deleted** (`deleteMessage`) and reposted at the bottom so it sits under the PM's final message.
- Async GitHub webhooks (CI conclusion, merge/close) call `Task.refreshPrCardInPlace`, which **edits** the existing message via `updateMessage` (no resurface — the card stays put). The fingerprint excludes PR title/description, so editing those never moves or refreshes the card.

## Live Status Indicator

While a task is being worked on, Archie shows a live "**Archie is …**" status line of what it's currently doing. This is a **surface-agnostic** capability: one status string is composed per task and rendered to whatever surfaces are available — the CLI, the logs, and Slack. Slack shows only that Archie is working: `src/connectors/slack/status.ts` sets the thread's agent session to `processing` or `active` with `agents.sessions.setStatus`, on every linked, non-muted Slack thread. The string is always a verb fragment (`"is checking mobile and backend…"` → "**Archie** is checking mobile and backend…"). (Documented here because Slack is the primary renderer; the engine itself is generic and lives in `src/tasks/status.ts`.)

The status is derived **automatically** from the session's tool calls — no prompt changes, and work the PM delegates surfaces as the PM's own activity, so the single persona never reveals a worker:

- **Capture.** The SDK loop in `src/agents/spawn.ts` calls `task.noteActivityFromEvent(event)` on every event, alongside the logging hook. `deriveActivity` (`src/agents/activity.ts`) maps each `tool_use` block to a short first-person fragment:
  - **work** — `Read`/`Grep`/`Glob` → "going through the details"; `Edit`/`Write` → "drafting changes"; `Bash` → "running some checks"; `Skill` → "getting up to speed"; `Agent` → work under way; `create_pull_request` → opening a pull request; `push_branch` → pushing the changes; `web_research` → "researching".
  - **external integrations** — phrased from the server's own metadata rather than a hardcoded map: the `description` line in `.mcp.json` plus the server-reported `readOnly` annotation captured at connect time picks the verb, giving "checking Rollbar" or "updating Monday.com".
  - **plumbing** maps to `null` and never surfaces — `post_to_user`/`post_to_channel` (the clear-on-post path), `report_completion`, `request_edit_mode`, `parse_datetime`, reactions and mute.

  Active/idle transitions flow through `Task.updateAgentState`, which already knows when the turn is running.
- **Render.** `TaskStatusController` (`src/tasks/status.ts`) has nothing to arbitrate: the line is whatever the session is currently doing, or a generic "working on this" while it is active with no surfaced tool call. It is always first person and never names an agent.
- **Deliver.** Each rendered line goes through a single sink, `Task.onStatusRendered`, which fans it out to both surfaces so the status can be observed with or without Slack: (1) a `status` event on the in-process event bus → SSE → the **CLI** renders the same "Archie is …" line live (a spinner above the message input — `TaskDetail.tsx`); (2) the **Slack** agent-session working indicator (best-effort, every linked non-muted Slack thread). A CLI-only task has no Slack channel, so the Slack push is a no-op there and the CLI is how you test it. (Status changes are intentionally not logged — they'd be noise; the CLI is the debug surface.)
- **Debounce, keepalive & clear.** Pushes are debounced (~1s) and de-duplicated so no surface is spammed and the indicator doesn't flicker between turns. A keepalive re-asserts the current status every ~90s during long, quiet tool calls (e.g. `web_research`). A posted reply does not end Slack's working state, so it is cleared on task `stop()`/`complete()` (which also stops the keepalive). When a turn is **winding down** to a stop/complete — `report_completion`, an edit-mode request, or a research-budget stop — the controller is **suspended** (`Task.suspendStatus`) so the indicator is blanked *immediately* rather than at turn-end; otherwise a trailing tool call (or the keepalive) would pop the status back for a couple seconds after the final message. Activity is in-memory only — never persisted — so a restart never resurfaces a stale "working…". The whole feature is gated by `ARCHIE_LIVE_STATUS` (default on).

## Interactive Messages

Some system events require user decisions via Slack buttons. The PM calls `task.postInteractiveToUser(text, blocks, approvalType, channelKey?)`, which routes to `postInteractiveToThreads()` for the given channel — or the task's default Slack channel when `channelKey` is omitted. Currently implemented interactive flows:

- **Edit mode approval**: "Approve" / "Deny" buttons (action IDs: `approve_edit_mode`, `deny_edit_mode`). See [Edit Mode](./edit-mode.md).
- **Research budget approval**: "Approve (+5)" / "Deny" buttons (action IDs: `approve_research_budget`, `deny_research_budget`).

Button clicks are handled by Bolt action handlers in `src/connectors/slack/events.ts`. When clicked, the handler acknowledges the interaction, updates the original message (removing buttons and showing the outcome), and calls the corresponding `Task` method (`handleEditModeApproval` / `handleEditModeDenial` / `handleResearchBudgetApproval` / `handleResearchBudgetDenial`), which modifies task metadata and reactivates the PM agent.

## Natural Language Guidelines for PM Responses

The [PM prompt](../../prompts/pm-agent.md#threads-channels-and-silence) owns messaging and reaction defaults, including completion replies. Loaded skill instructions take precedence at the workflow stage they describe. Posting tools enforce destination, approval, mute and delivery constraints without classifying message intent. The [thread-conduct skill](../../core-plugin/skills/thread-conduct/SKILL.md) covers routing, outreach and stop requests.

## Mention Resolution

When fetching thread history, `src/connectors/slack/client.ts` resolves Slack's opaque mention formats into human-readable text:

- User mentions `<@U123>` become `@<U123:Real Name>`
- Group mentions `<!subteam^S123>` become `@<S123:group-name>`
- Channel mentions `<#C123>` become `#<C123:channel-name>`

This resolution happens in `fetchMentionInfo()` and `applyMentionReplacements()`, which batch-fetch user, group, and channel info before applying replacements across all messages. This ensures agents see human-readable names rather than opaque Slack IDs.

## File Handling

The Slack client extracts file metadata from messages, including files shared directly, files nested in forwarded messages, and image attachments from unfurled links. File metadata is captured as `SlackFile` objects with download URLs. The `downloadSlackFile()` function handles authenticated downloads using the bot token via Bearer authorization headers.

## Acknowledgment, Muting, and Shared-Channel Awareness

- **Acknowledgment (eyes reaction)** — `@mention` and DM messages are acknowledged with an `:eyes:` reaction. A reply that starts a new task under an Archie-authored post gets the same receipt; ordinary thread replies in an engaged channel do not, to avoid noise during inter-employee conversation. `task.ackMessage` records the acked message on `SlackChannel.ack_ts` and clears the previous one, so only one indicator is live per thread and it survives non-mention follow-ups. Cleaned up on task stop/complete by `clearAcks`.
- **Agent-driven reactions** — the PM can react to *any* message in a linked thread via the `react_to_message` tool (and `unreact_from_message` / `get_message_reactions`). Messages are addressable because `appendSlackMessage` stamps each source line with a `msg:<ts>` id, and that same line is what reaches the PM inline; the PM passes that `ts` as `message_id`. Reactions present at ingest time are also captured as a `SlackReaction[]` snapshot (from `conversations.replies`) and rendered as a `[Reactions: …]` line in the log; `get_message_reactions` reads the live state via `reactions.get`.
- **Reaction failures** — `addReaction` treats `already_reacted` as satisfied; `removeReaction` treats `no_reaction` as satisfied. Both propagate other errors and use an isolated client with a five-second timeout, no retries and immediate rate-limit rejection. Automatic receipts catch failures and continue; agent tools return sanitized errors. Receipt cleanup is best-effort. Dry-run suppression is unchanged.
- **Muting** — the PM's `mute_channel` tool sets `SlackChannel.muted = true` on a single channel (the one named, or the task's `default_channel` if no `channel` arg is given), after which that thread is ignored until a new `@mention` toggles it back on. DM channels cannot be muted because there is no `@mention` re-engagement path in a DM.
- **Shared channels (Slack Connect)** — `isChannelShared` (60s TTL cache) flags external-shared channels; `sendSharedChannelWarnings` posts ephemeral notices once per (thread × user): a general shared-channel heads-up to internal participants, and a forward-from-external notice to anyone who pastes content originally authored by an external user.

## Relevant Source Files

- `src/connectors/slack/client.ts` — Slack WebClient wrapper: `postSlackMessage`, `postSlackFiles`, `postInteractiveToThread(s)`, thread history, mention resolution, file downloads, shared-channel detection, user/channel lookup caches
- `src/connectors/slack/api-errors.ts` — dependency-free Slack error-code parsing shared by the client and agent-facing error formatters; only safe API codes cross this boundary, with `unknown_error` used where no safe code is available
- `src/connectors/slack/events.ts` — Bolt app setup (`mountSlackApp`), `app_mention` / `message` handlers, `routeSlackEvent` + `handleSlackEvent`, button action handlers, title pipeline, shared-channel warnings
- `src/tasks/home.ts` — which task is a conversation's home: the `ARCHIE_HOME` gate, the lookup through the channel store, and `withHome`, which serializes handovers per conversation
- `src/tasks/start-work.ts` — how a home hands a stream request to a work task, and the two checks everything a home does on a person's behalf goes through: `openRequest` (the message woke the home in this turn) and `readRequest` (a person from the workspace wrote it)
- `src/tasks/forward-work.ts` — how a home passes a stream message on to work that already has a thread in its conversation
- `src/tasks/relay.ts` — how work a home started reports back and asks the home for something: the outbox in the channel store, the delivery timers, the quiet rule's counters, and the wake that gives the home its reports
- `src/tasks/outcomes.ts` — the one-line summaries the engine writes when it reports for a task, and the bound on a summary
- `src/connectors/slack/conversation-notes.ts` — the notes a home keeps for its conversation: the store, the bound, and the block each kind of task is shown
- `src/tasks/rotation.ts` — when a home's SDK session is due, the wake that asks the home to save its notes first, and the park that drops the session
- `src/tasks/home-flag.ts` — the `ARCHIE_HOME` check alone, for modules that cannot import `Task`
- `prompts/home-agent.md` — what a home is told on top of the PM prompt
- `src/connectors/slack/task-routing.ts` — pure inbound-routing decisions, import-free by design: `mayWakeTask` / `mayReachTriggers` (the two questions the gate answers separately) over the `MESSAGE_NOISE_SUBTYPES` denylist, `shouldForwardMessageEvent` (their disjunction — the single call site's entry point), `isAckableEvent` (does it earn an eyes reaction), `isStreamRequest` (does it go to the conversation's home), `shouldCreateNewTask` (does it seed a task) — the channel-vs-DM predicates that keep group DMs channel-like
- `src/connectors/slack/message-body.ts` — **the one place a Slack message becomes agent-facing text**: `renderMessageBody` plus the named entry points every path uses (`messageBody` for the title transcript, `exploreBody` for explore reads, `pinBody` for the pin index, `rawMessageBody` for a raw Bolt payload). Task ingestion calls `renderMessageBody` + `shouldRedact` directly rather than `messageBody`, because it must substitute the DOWNLOADED files into the parts — only those carry a `localPath`, and the `[Attachments: …]` suffix prints the path only when it is set, so rendering from the un-downloaded files would silently drop every path an agent needs to open the file and `shouldRedact`, the single answer to the redaction question
- `src/connectors/slack/title.ts` — `agents.sessions.rename` wrapper for DM-rooted tasks
- `src/connectors/slack/status.ts` — Slack renderer for the status indicator: best-effort `agents.sessions.setStatus` wrapper
- `src/tasks/status.ts` — `TaskStatusController` (composes the single first-person status line, debounced, with a keepalive) + `isStatusEnabled` (the `ARCHIE_LIVE_STATUS` master gate, all surfaces)
- `src/cli/components/TaskDetail.tsx` — CLI renderer: shows the live status line from `status` events (a spinner above the message input)
- `src/agents/activity.ts` — `deriveActivity` (tool call → status fragment, including the MCP-metadata-derived integration phrasing)
- `src/agents/tools.ts` — `post_to_user`, `post_files_to_user`, `mute_channel`, `react_to_message`, `unreact_from_message`, `get_message_reactions`, `find_slack_user`, `find_slack_channel`, etc. (no `post_to_slack`)
- `src/tasks/task.ts` — `postToUser`, `postFilesToUser`, `postInteractiveToUser`, `reactToMessage`, `unreactFromMessage`, `readMessageReactions`, channel registration
- `src/system/event-bus.ts` — in-process event bus (used for SSE streaming to CLI; not a Slack transport)
- `src/types/task.ts` — `SlackChannel`, `TaskMetadata.channels`, `default_channel`
- `slack-manifest.yaml` — Slack app configuration
- `prompts/pm-agent.md` — PM agent communication guidelines
