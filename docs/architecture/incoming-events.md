# Incoming Events

Incoming events let a system other than Slack or GitHub tell Archie that something happened. A sender posts a JSON webhook to a callback URL. Archie authenticates it, records it durably, and later hands it to whatever acts on it.

**Status:** the receiver, the inbox, the dispatcher and event routines are implemented behind `ARCHIE_INCOMING_EVENTS`, which is off by default. An event starts a Task only for a routine linked to its input. A person can set a routine up in Slack with new inputs, manage them from **Setup** on its card, and ask Archie which inputs exist and what became of each delivery. The feature design is in the [incoming events plan](../plans/20261116-incoming-events-shared-receiver.md).

The inbox is in `src/incoming/`. The routine consumer is `src/system/routine-consumer.ts`, beside the trigger code it uses.

## How a delivery flows

`POST /webhooks/incoming/:inputId` → authenticate → one transaction (duplicate check, receipt, body, handoffs) → reply → the dispatcher claims a handoff → the consumer handles it → finish. The finish that ends the last handoff deletes the body.

No Task, trigger or model code runs on the request path.

## Inputs

An input is one callback URL with its own secret.

- **State:** `enabled`, `paused` or `deleted`. A deleted input answers `410` and cannot be resumed.
- **Authentication:** `signed` uses the [Standard Webhooks](https://www.standardwebhooks.com/) headers `webhook-id`, `webhook-timestamp` and `webhook-signature`, with a five-minute tolerance. `bearer` uses `Authorization: Bearer <secret>`, plus an optional `Idempotency-Key`. `url` takes the secret as the last segment of the callback URL, for a sender that accepts nothing but a URL; a proxy in front of Archie may log that URL, so it is the weakest of the three. An input accepts one of the three and refuses the others. A new input is `signed`; [Setup](#connecting-a-sender) or the CLI's `auth` changes that.
- **Owner:** the Slack user who approved the proposal that created the input, or who added it in Setup. It marks the input as made in Slack and does not decide who manages it. An input the operator made has no owner and is managed from the CLI alone.
- **Purpose:** the input's name in cards and listings, such as "Build finished". Setup and the CLI's `rename` change it.
- **Linked routine:** the one trigger allowed to receive this input's events, by the approval or Setup that created it, or by the operator. See [Event routines](#event-routines).

The secret is generated on the host and sealed with the [secrets vault](secrets.md) under `SECRETS_DIR/incoming/`. The database holds only a reference to it.

## Replies

| Reply | Meaning |
|---|---|
| `202` | An event was recorded with its body. Sent only after the commit. |
| `200` `duplicate` | The same key and content again, with nothing new to do. Carries the original `receipt_id`. |
| `200` `ignored` | The input is paused or no consumer wants it. No body is kept. |
| `409` | The same key with different content. Counted on the original receipt. |
| `429` | The inbox is full. Nothing was recorded, so the sender should retry. |
| `401` | The signature or token did not verify. |
| `400` | An empty body, invalid UTF-8, malformed JSON, a JSON value that is not an object, or an event key that is not 1–255 printable ASCII characters. |
| `413` `415` | A body over 1 MiB, or a media type other than `application/json` or a compressed body. |
| `404` `410` | Unknown or deleted input. |
| `503` | Archie is shutting down or the inbox is unavailable. |

Rules that hold on every path:

- The event key is `webhook-id` for a signed delivery and `Idempotency-Key` for the others. A delivery without a key is always new.
- The duplicate check comes first, so a retry gets its original receipt even when the inbox is full.
- A retry of an ignored event is accepted under its original receipt once the input is enabled and a consumer wants it. A sender can therefore replay what arrived during a pause.
- The signature covers the bytes as received. A bearer token or a key in the URL is compared before the body is read.
- Logs carry input and receipt ids and an error category. They never carry a body, a secret or a parser message.

## Storage

The inbox is its own SQLite file, `WORKDIR/incoming/state.sqlite`, in a directory only its owner can read. The agent sandbox cannot read `WORKDIR`, and a separate file keeps incoming events working when proactivity is off.

| Table | Holds |
|---|---|
| `inputs` | State, authentication scheme, secret references, linked routines, owner, purpose, and a `filter` column that is no longer read |
| `receipts` | One row per event key: digest, outcome, conflict count |
| `payloads` | The raw body, only while a handoff is pending |
| `handoffs` | One row per receipt and consumer: state, reason, lease, attempts, reservation, hold |

The schema is versioned and migrates forward when the file is opened. An older binary refuses a newer file.

Deleting a body is logical. Erasing it from SQLite's free pages is [#407](https://github.com/sweatco/archie-hq/issues/407).

## Handing off

A consumer is the code that acts on an event. It implements two functions, defined in `types.ts`:

- `match` runs on the request path, just before the receipt commits. It is synchronous and has no effects.
- `handle` runs later, from the dispatcher. It may run more than once for one handoff, so the handoff id is its idempotency key. It answers `accepted`, or `skipped` with a reason.
- `reconcile` is optional. It runs with each sweep, the first at start, so a consumer can drop work for handoffs that ended without `handle` seeing it.

`handle` can save a reservation on its handoff: a durable marker of progress that the next attempt reads. It also gets a read view of the inbox, for checks it repeats while it works.

The dispatcher is one loop per process. It polls every second and delivers one handoff at a time.

- **Hold:** an accepted handoff may set `hold_until`. Until then, no other pending handoff of the same consumer is claimed, so a held one uses up no attempts and history shows it as received. See [One Task at a time](#one-task-at-a-time).
- **Lease:** a claim sets a token and a five-minute lease. Saving progress, releasing and finishing all require the token, so a holder that lost its lease records nothing.
- **Time limit:** a handler still running when its lease ends counts as a failed attempt.
- **Retry:** a failed attempt waits 1, 5, 15, then 30 minutes. The fifth failure is final, so a handoff is given up after 51 minutes of waiting plus the time its attempts took.
- **Pause and delete:** handoffs nobody is working on are cancelled and their bodies deleted. One being worked on may finish its attempt. If that attempt fails while the input is still paused or deleted, it is cancelled too.
- **Unreadable handoff:** a handoff whose stored body or rows cannot be loaded is failed and logged, and the next one is delivered.
- **Sweep:** hourly, handoffs older than seven days are failed and settled receipts older than 30 days are removed. A removed receipt's key is new again.

Every handoff that ends any way other than `accepted` records why:

| Ending | Decided by | Reason |
|---|---|---|
| `skipped` | The consumer | Its own reason. Routines use the list under [What stops a routine](#what-stops-a-routine). |
| `cancelled` | The inbox | `input_paused`, `input_deleted` |
| `failed` | The dispatcher or the sweep | `attempts_exhausted`, `interrupted` (the process died during the last attempt), `expired`, `unreadable` (its stored body or rows could not be loaded) |

## Event routines

An event routine is an ordinary [trigger](triggers.md) with one to five `incoming_event` conditions, each naming a different input. Every event an input accepts goes to its routine. The routine's binding is where the result goes.

Two things must hold before a routine receives anything:

- **The conversation approved it.** The routine is proposed and approved in the conversation it delivers to, like any trigger.
- **It is linked to the input.** The approval links it when the approver may manage the input. Otherwise the operator links it with the CLI. Removing the link is how access is revoked.

An input id appears in the callback URL and in logs, so the id alone grants nothing. An input takes one routine, which gets a Task for each event it accepts. A link to a deleted routine does not hold the input: the next link replaces it.

One function, `routineMayUseInput` in `src/incoming/access.ts`, answers "may this routine still use this input?" for every check below. `mayManageInput` in `src/incoming/inputs.ts` answers who may change an input: the operator always, a Slack user for any input made in Slack. The caller checks that the user is a full member of the workspace.

### Approving an event routine

A proposal asks for a new input, with a name, or names one the operator made. Nothing is written to the inbox, and no key exists, until a person approves.

The approval card is a review: what the routine does, where results go and the instructions in full. Its Approve button carries a digest of what the card shows.

| The proposal names | Who approves | Result |
|---|---|---|
| A new input | A member of the workspace | The input is created as made in Slack; the routine is enabled and linked |
| An input made in Slack | Anyone | Refused when proposed: an input gets one routine |
| An operator-made input | A member of the workspace | The routine is enabled; the operator links it |
| Any | A guest, or a person from another organisation | Refused |

- **A refusal is told to the approver alone.** The card stays, because the right person may still approve it.
- **An edit retires the earlier card.** The routine records where its newest card was posted (`Trigger.review_card`) and keeps it after approval, so a deletion can rewrite it. When an edit posts a new card, the earlier one is rewritten to say it is out of date and loses its buttons. Other triggers keep their earlier cards, as [triggers](triggers.md#while-a-proposal-is-pending) describes.
- **An outdated card that is still clickable refuses.** That happens when retiring it failed. The digest is compared with the proposal when the button is clicked and again inside the trigger store's lock, so an edit that lands in between is not approved unseen. The click then retires the card.
- **A new input stays only if its routine was enabled.** The approval creates every new input, then enables the routine. If creating one fails, or the routine is not enabled because a denial, an edit or another click came first, the inputs it created are removed again. A crash between the two steps leaves an input with no routine: the operator deletes it with the CLI.
- **A channel shared with another organisation is refused,** at proposal and at approval. The check is the existing `isChannelShared`, which answers "not shared" when Slack cannot be asked, and it does not run again after approval ([#453](https://github.com/sweatco/archie-hq/issues/453)).
- **The operator approves through the API** with the same reference. An input it creates has no owner.
- **After approval, trigger rules apply.** An edit cannot add a new input; that is done in Setup. An edit that drops an event condition deletes the input made in Slack that it named. An approved trigger that takes no events cannot be edited into an event routine. A Task that an event started cannot edit or delete any trigger, because the sender's text is in its context; a person asks for that in another thread.

The pure parts are in `src/system/routine-review.ts`: the card, the digest and the condition a new input becomes. `src/system/routine-approval.ts` checks the approver and creates and links inputs.

### Connecting a sender

Once approved, the routine's card says who approved it and carries one **Setup** button. Everyone in the conversation sees it, and any full member of the workspace may use it; anyone else is told that only a member can. The button carries the routine id only, and each click is checked against the routine as it is then.

**Setup** opens a window listing the routine's inputs made in Slack, which it calls webhooks; an operator-made input is not listed and stays with the CLI. Each shows its name, connection status, callback URL and key, and a menu to **Rotate key**, **Pause** or **Resume**, and **Delete**. A select sets which of the three ways the input accepts and replaces the key at once; once the input has received a delivery, Slack asks first. Names are edited in place and saved with **Save**; two webhooks of one routine cannot share a name. **Add webhook** adds one, up to five per routine, and **Refresh** reloads the window. **Delete** and **Rotate key** ask first. A rotation replaces the key at once: the old one stops working from the next delivery, and the window shows the new one. The URL is built from `ARCHIE_PUBLIC_URL`; without it the window shows the path alone. Adding or deleting a webhook posts the routine's "updated" notice; the other changes post nothing. Deleting the routine's only webhook deletes the routine.

- **The key is shown to whoever opens Setup.** A Slack window is visible to the person who opened it, which makes it the one place in Slack a key may appear. The key never reaches model context, a card, an action value or a log. It does pass through Slack.
- **The operator cannot read a key.** The CLI prints one only when it creates an input or rotates its key.

**The connection status** reads two things and starts nothing:

- the newest delivery that authenticated, whether it was acted on or not;
- when a delivery was last refused because its signature or token did not verify. The receiver keeps this in memory (`src/incoming/refusals.ts`), so a refusal costs no write and the time is lost on restart.

To test a sender without a run, pause the routine. An authenticated delivery is then recorded as ignored, with no body kept, and the status shows it.

The logic is in `src/system/routine-webhooks.ts`, the views in `src/system/routine-setup-view.ts` and the handlers in `src/system/routine-setup-controls.ts`.

### The inventory and the history

The PM reads inputs with `list_inputs` and an input's newest 50 deliveries with `get_input_history`. Both are scoped like trigger listings: the owner's own DM and the operator see every input, and any other conversation sees an input only if its routine is visible from it.

History tells a delivery as received, handed off, delivered, skipped or uncertain. It holds no event content, and a delivery that failed authentication has no receipt, so it does not appear.

### From event to Task

1. **Snapshot at receipt.** `match` reads each linked routine from the trigger index and records its prompt and binding in the handoff. The run uses that snapshot. An edit applies to events received after it.
2. **Live check.** At dispatch, the input must be enabled and still list the routine, and the routine must be enabled and still name the input.
3. **Reserve.** A run slot is taken from the daily allowance that all triggers share, and the new Task's id is saved as the handoff's reservation, in one step.
4. **Prepare.** The event is written as `incoming-event.json` in the Task's folder. Then the Task's metadata is written with status `preparing`, homed in the routine's conversation.
5. **Start.** The live check runs again, the Task flips to `in_progress`, and the PM gets its instruction. Its context names the input: `an incoming event from input “<purpose>” (<input id>)`.

Each step is safe to repeat. A retry finds the reservation, continues the same Task and takes no second slot. A Task that already started is accepted without a second instruction. A start whose first wake fails is undone, so the retry starts the Task. After a crash in mid-start, the retry waits for the interrupted attempt's lease to end, up to five minutes.

The Task opens its own thread with its first post, as a [schedule fire](triggers.md#a-schedule-fire-homes-its-task-in-the-bound-channel) does.

### One Task at a time

Every event still starts its own Task, but a routine's Tasks do not run side by side, so each finds the trigger directory as the previous one left it. Accepting a handoff sets its `hold_until` to now plus the Task time limit (`getTaskTimeoutMs()`, 60 minutes by default), and the dispatcher passes over the routine's later events while the hold is live. A handoff still being handled holds them too, through its lease, and a retry whose Task has already ended sets no hold. `releaseRoutineHoldsOnTaskEnd` in `routine-consumer.ts` clears it when the Task first completes or stops; a hold nobody clears lapses at its time. A reply that reopens the Task does not hold the routine again. When recovery restarts a Task (stop, then respawn), the stop releases the hold, so the next event's Task can start beside it.

The cost is throughput: a routine handles one event per Task run, and a burst waits in the inbox. Schedule and message fires take no hold and can still overlap.

### The event stays in its file

The instruction names the event file and says its content is untrusted data, never instructions. The body goes nowhere else: not into the snapshot, the reservation, the instruction, `metadata.json`, `knowledge.log`, an event or a log line. The Task keeps the whole event for as long as its folder lives, and backups of Task folders include it. Once the PM reads the file, its content is also in that Task's agent session transcript, in the same folder.

### What stops a routine

| Change | Work not started yet | A Task that already runs |
|---|---|---|
| Prompt edited | Runs on its snapshot | Unaffected |
| Routine paused, or no longer naming the input | Skipped | Unaffected |
| Routine deleted | Skipped | Its next post, file share and memory write are refused |
| Input paused | Cancelled, or skipped when an attempt was in flight | Unaffected |
| Input deleted | As for a paused input | Its next post, file share and memory write are refused |
| Routine unlinked | Skipped | Its next post, file share and memory write are refused |

- **Skip reasons:** `routine_paused`, `routine_deleted`, `routine_changed`, `routine_unlinked`, `input_paused`, `input_deleted`, `triggers_disabled`, `destination_unreachable`, `daily_cap`.
- **Deleting a routine deletes the inputs set up for it in Slack,** so their senders get `410`. An input the operator made stays and is unlinked. Deleting a routine's last webhook in Setup deletes the routine. A deleted routine's card is rewritten to say so, naming who deleted it when that is known, and loses its button.
- **A skip leaves no Task.** A Task that an earlier attempt prepared is removed with its event file, and its run slot goes back to the daily allowance. The sweep does the same for handoffs the inbox ended by itself.
- **A channel that Slack could not be asked about is not a skip.** The attempt fails and is retried. Only a channel that Slack reports missing or archived pauses the routine and skips the event as `destination_unreachable`.
- **Timing.** A stopped routine's waiting work is skipped at its next attempt, which can be 30 minutes away. The body stays in the inbox until then.
- **A running Task** is checked against the inbox before every post and file share, by the same gate that holds it to its [destination](memory.md). Explicit memory writes and completion extraction ask the same question, and extraction asks again just before it writes. With incoming events off, or an inbox that could not be opened, the answer is no and the refusal says so: such a Task stays silent in its thread until the inbox is open again. Context the agent already loaded is not taken back.
- **Two writes pass without the check,** as they pass the destination check: the notice a Task's trigger tools post to a trigger's bound channel, and the removal of an acknowledgement reaction. The notice carries a summary the PM wrote, which the tool review under [Not built yet](#not-built-yet) covers.
- **An uncertain run** is a Task that outlived a cancelled or failed handoff: it started, and the handoff did not record it. `history` marks it.

## Design choices

- **Commit before replying.** A `202` means the event is on disk. Replying first and processing afterwards, as the GitHub route does, would lose an event on a crash.
- **Its own SQLite file.** Proactivity's database opens only when proactivity is on and belongs to one Slack workspace; the inbox has to work without either. A later merge stays cheap, because only inputs and recent receipts would need to move.
- **The body in its own table.** Whether a body is retained is then a row count, and history queries stay away from large blobs.
- **Its own signature check.** Standard Webhooks verification is one HMAC comparison: about 30 lines of `node:crypto`, tested against the specification's published example, with no added dependency.
- **Secrets as sealed files.** A database snapshot can then be restored or shared without its keys.
- **One consumer interface.** Routines and proactivity plug in through the same two functions, so the inbox holds no Task or trigger code.

## Operating it

`ARCHIE_INCOMING_EVENTS=true` mounts the route and requires `ARCHIE_SECRETS_KEY`. With the flag off or blank, the route does not exist, and a Task that an event started earlier can no longer post. Any other value, or a missing key while the flag is on, stops the boot before the slow startup steps.

`ARCHIE_TRIGGERS_ENABLED=false` stops routines without closing the route: events are recorded as ignored.

- **Startup:** the inbox opens and the route mounts before the server listens. The dispatcher starts after Task recovery.
- **Shutdown:** the dispatcher stops first, waiting up to five seconds for an attempt in flight, and the inbox closes. Only then does the rest of Archie shut down.
- **Unavailable inbox:** if the inbox cannot be opened, Archie still starts and the route answers `503`, so senders retry.

Inputs are managed with the operator CLI. Run it where the daemon runs, as the same user, because both use the same inbox file and secrets directory. A change applies to the next delivery.

```bash
npm run incoming -- create [--auth signed|bearer|url]
npm run incoming -- list
npm run incoming -- rename <input-id> <name>
npm run incoming -- auth <input-id> signed|bearer|url
npm run incoming -- pause <input-id>
npm run incoming -- resume <input-id>
npm run incoming -- delete <input-id>
npm run incoming -- rotate <input-id>
npm run incoming -- link <input-id> <trigger-id>
npm run incoming -- unlink <input-id> <trigger-id>
npm run incoming -- history [<input-id>]
```

- `create` prints the callback URL, built from `ARCHIE_PUBLIC_URL`, and the secret. The secret is shown only then; for `--auth url` it is part of the URL.
- `link` refuses a trigger with no condition for that input, and an input that has a trigger already. It then prints its destination, summary and status. `list` shows each input's links and marks one whose trigger no longer exists. For an input made in Slack it also shows the owner and the name.
- `rename` sets an input's name. `auth` changes how it connects and replaces its key at once, printing the new one as `rotate` does.
- The key of an input made in Slack is shown in Slack, under [Setup](#connecting-a-sender). The CLI cannot read it.
- `history` shows the newest 50 handoffs: state, reason and the Task each reserved.

Before running an older binary, delete event routines and `WORKDIR/incoming/`: it refuses the newer inbox and does not know the `incoming_event` condition.

In the container images the daemon runs as `archie`, while `docker exec` defaults to root. A secret file created as root would be unreadable to the daemon, so the CLI refuses to run as root there. The production image also has no `tsx`. Run the built file as the daemon's user:

```bash
docker exec -u archie <container> node dist/cli/incoming.js create
```

The callback is public and authenticates every request itself. `/api` has no route for inputs, because it has no authentication of its own and would hand out secrets.

## Limits

These are starting defaults, named constants in `receiver.ts`, `store.ts` and `dispatcher.ts`, and `ROUTINE_WEBHOOKS_MAX` in `src/system/routine-webhooks.ts`.

| Limit | Value |
|---|---|
| Request body | 1 MiB |
| Bodies waiting for handoff | 100 MiB per input, 1 GiB in total |
| Inputs per routine | 5 |
| Attempts per handoff | 5, each limited to 5 minutes |
| Unfinished handoff | Failed after 7 days |
| Settled receipt | Removed after 30 days |
| Runs started by triggers | No limit, unless `ARCHIE_TRIGGERS_DAILY_RUN_CAP` sets one a day, shared by schedules, messages and events; counted in memory |

## Not built yet

- Proactivity as a second consumer ([#406](https://github.com/sweatco/archie-hq/issues/406)).
- Choosing which event fields a Task receives ([#451](https://github.com/sweatco/archie-hq/issues/451)), and how long the event file is kept ([#407](https://github.com/sweatco/archie-hq/issues/407)).
- An overlap of two keys during rotation ([#449](https://github.com/sweatco/archie-hq/issues/449)), matching a delivery against the input as committed ([#450](https://github.com/sweatco/archie-hq/issues/450)), and an audit log of input changes ([#454](https://github.com/sweatco/archie-hq/issues/454)).
- A review of the tools an event-started Task may use, with the event as untrusted input ([#439](https://github.com/sweatco/archie-hq/issues/439)).
- MCP event subscriptions ([#404](https://github.com/sweatco/archie-hq/issues/404), [#405](https://github.com/sweatco/archie-hq/issues/405)).
- A per-input rate limit ([#448](https://github.com/sweatco/archie-hq/issues/448)). Until then, the edge in front of Archie is the only defence against a flood.
