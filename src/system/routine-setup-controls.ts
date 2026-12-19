// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The Setup button on an event automation's card and what people do in its window.
 * Every click is checked against the routine as it is now: a button is drawn for everyone in the conversation, so being able to click one grants nothing beyond workspace membership.
 */
import type {
  App,
  BlockAction,
  ButtonAction,
  OverflowAction,
  SlackActionMiddlewareArgs,
  SlackViewMiddlewareArgs,
  StaticSelectAction,
  ViewSubmitAction,
} from '@slack/bolt';
import type { ModalView } from '@slack/web-api';
import {
  createFailFastSlackClient,
  getSlackClient,
  getUserInfo,
  isInternalMemoryUser,
  postEphemeral,
  updateMessage,
} from '../connectors/slack/client.js';
import { inputServices } from '../incoming/access.js';
import { connectionStatus, revealKey } from '../incoming/inputs.js';
import { inputCallback } from '../incoming/receiver.js';
import type { InputActor } from '../incoming/types.js';
import type { SlackMessageRef, Trigger } from '../types/trigger.js';
import { logger } from './logger.js';
import {
  addWebhook,
  changeWebhookConnection,
  deleteWebhook,
  isOnlyWebhook,
  renameWebhooks,
  routineWebhooks,
  retireRoutineCard,
  rotateWebhookKey,
  setWebhookPaused,
} from './routine-webhooks.js';
import {
  confirmMetadata,
  confirmView,
  connectionChoice,
  menuChoice,
  nameBlockId,
  RENAME_ERROR_TEXT,
  SETUP_ACTIONS,
  SETUP_CALLBACKS,
  setupMetadata,
  setupNoticeView,
  setupView,
  typedNames,
  type SetupMetadata,
  type SetupWebhook,
} from './routine-setup-view.js';
import { loadTrigger } from './trigger-store.js';

type ButtonClick = SlackActionMiddlewareArgs<BlockAction<ButtonAction>>;
type SelectClick = SlackActionMiddlewareArgs<BlockAction<StaticSelectAction>>;
type MenuClick = SlackActionMiddlewareArgs<BlockAction<OverflowAction>>;
type AnyClick = ButtonClick | SelectClick | MenuClick;
type Submission = SlackViewMiddlewareArgs<ViewSubmitAction>;

const NOT_MEMBER = 'Only a member of this workspace can use Setup.';
const ROUTINE_GONE = 'This automation no longer exists.';
const UNAVAILABLE = 'Incoming events are not available right now.';
const FAILED = 'That could not be done. Please try again.';

const actorOf = (userId: string): InputActor => ({ kind: 'slack_user', userId });

async function isMember(userId: string): Promise<boolean> {
  return isInternalMemoryUser(await getUserInfo(userId));
}

/** The routine Setup manages: approved, of any status but pending. */
async function liveRoutine(routineId: string): Promise<Trigger | null> {
  const routine = await loadTrigger(routineId);
  return routine && routine.status !== 'pending' ? routine : null;
}

/** What the window shows, read from this host only: Slack gives a click three seconds to open a window. */
async function setupWindow(
  routine: Trigger,
  actor: InputActor,
  card: SlackMessageRef | undefined,
): Promise<ModalView> {
  const services = inputServices();
  if (!services) return setupNoticeView(UNAVAILABLE);
  const webhooks: SetupWebhook[] = [];
  for (const input of routineWebhooks(routine)) {
    const reveal = await revealKey(services, actor, input.id);
    const status = connectionStatus(services, input);
    webhooks.push({
      input,
      callback: inputCallback(input.id),
      key: reveal.status === 'revealed' ? reveal.secret : null,
      lastReceivedAt: status.lastReceivedAt,
      lastRefusedAt: status.lastRefusedAt,
    });
  }
  return setupView({ routine, webhooks, card });
}

/** Tells the person who clicked, and nobody else, in the thread the card is in. */
async function tell(body: BlockAction, text: string): Promise<void> {
  const thread: unknown = body.message?.thread_ts;
  if (body.channel?.id)
    await postEphemeral(
      body.channel.id,
      body.user.id,
      text,
      typeof thread === 'string' ? thread : undefined,
    );
}

function clickedMessage(body: BlockAction): SlackMessageRef | undefined {
  return body.channel?.id && body.message
    ? { channel_id: body.channel.id, ts: body.message.ts }
    : undefined;
}

async function openSetupWindow(
  body: BlockAction,
  routine: Trigger,
  card: SlackMessageRef | undefined,
): Promise<void> {
  const view = await setupWindow(routine, actorOf(body.user.id), card);
  await createFailFastSlackClient(3000).views.open({ trigger_id: body.trigger_id, view });
  logger.system(`Incoming events: Setup of routine ${routine.id} was opened by ${body.user.id}`);
}

async function openFromCard({ body, action }: ButtonClick): Promise<void> {
  if (!(await isMember(body.user.id))) return tell(body, NOT_MEMBER);
  const routine = await liveRoutine(action.value ?? '');
  if (!routine) {
    // The card's text is its line, so without blocks it keeps the line and loses the button.
    const card = clickedMessage(body);
    const text = body.message?.text;
    if (card && text) await updateMessage(card.channel_id, card.ts, text, []);
    return tell(body, ROUTINE_GONE);
  }
  await openSetupWindow(body, routine, clickedMessage(body));
}

/** A Settings button on a card from before Setup names an input; it opens Setup of the routine that input serves. */
async function openFromLegacyCard({ body, action }: ButtonClick): Promise<void> {
  if (!(await isMember(body.user.id))) return tell(body, NOT_MEMBER);
  const services = inputServices();
  if (!services) return tell(body, UNAVAILABLE);
  const input = services.store.input(action.value ?? '');
  for (const routineId of input && input.state !== 'deleted' ? input.routines : []) {
    const routine = await liveRoutine(routineId);
    if (routine) return openSetupWindow(body, routine, clickedMessage(body));
  }
  await tell(body, 'This webhook no longer exists.');
}

async function showNotice(viewId: string, text: string): Promise<void> {
  await getSlackClient().views.update({ view_id: viewId, view: setupNoticeView(text) });
}

/** Draws the window again from the routine as it is now. No `hash`: the newest drawing is the right one, and a conflict between two quick clicks would replace the window with an error. */
async function redraw(
  view: { id: string },
  metadata: SetupMetadata,
  userId: string,
): Promise<void> {
  const routine = await liveRoutine(metadata.routine);
  if (!routine) return showNotice(view.id, ROUTINE_GONE);
  await getSlackClient().views.update({
    view_id: view.id,
    view: await setupWindow(routine, actorOf(userId), metadata.card),
  });
}

type ChangeOutcome = { status: string };

/** Runs a change asked for in the Setup window and redraws it. Null `change` only redraws. */
async function changeInWindow(
  body: BlockAction,
  change: ((routineId: string, actor: InputActor) => Promise<ChangeOutcome>) | null,
): Promise<void> {
  const view = body.view;
  const metadata = view && setupMetadata(view.private_metadata);
  if (!view || !metadata) return;
  if (!(await isMember(body.user.id))) return showNotice(view.id, NOT_MEMBER);
  const outcome = change ? await change(metadata.routine, actorOf(body.user.id)) : null;
  if (outcome?.status === 'unavailable') return showNotice(view.id, UNAVAILABLE);
  // `full` and `gone` need no words of their own: the redrawn window shows five of five, or that the routine is gone.
  await redraw(view, metadata, body.user.id);
}

async function chooseConnection({ body, action }: SelectClick): Promise<void> {
  const choice = connectionChoice(action.block_id, action.selected_option.value);
  if (!choice) return;
  await changeInWindow(body, (routineId, actor) =>
    changeWebhookConnection(routineId, choice.inputId, choice.auth, actor),
  );
}

async function chooseFromMenu({ body, action }: MenuClick): Promise<void> {
  const choice = menuChoice(action.selected_option.value);
  if (!choice) return;
  if (choice.action === 'pause' || choice.action === 'resume') {
    const paused = choice.action === 'pause';
    return changeInWindow(body, (routineId, actor) =>
      setWebhookPaused(routineId, choice.inputId, paused, actor),
    );
  }

  const view = body.view;
  const metadata = view && setupMetadata(view.private_metadata);
  if (!view || !metadata) return;
  if (!(await isMember(body.user.id))) return showNotice(view.id, NOT_MEMBER);
  const routine = await liveRoutine(metadata.routine);
  const input = routine && routineWebhooks(routine).find(({ id }) => id === choice.inputId);
  if (!routine || !input) return redraw(view, metadata, body.user.id);
  await createFailFastSlackClient(3000).views.push({
    trigger_id: body.trigger_id,
    view: confirmView({
      routine,
      input,
      action: choice.action,
      only: isOnlyWebhook(routine, input.id),
      card: metadata.card,
    }),
  });
}

/** Save: the names are checked before the window closes, so a refused one is marked beside its field. */
async function saveNames({ ack, body, view }: Submission): Promise<void> {
  const metadata = setupMetadata(view.private_metadata);
  if (!metadata) return ack();
  if (!(await isMember(body.user.id)))
    return ack({ response_action: 'update', view: setupNoticeView(NOT_MEMBER) });
  const result = await renameWebhooks(
    metadata.routine,
    typedNames(view.state.values),
    actorOf(body.user.id),
  );
  if (result.status === 'gone' || result.status === 'unavailable') {
    const text = result.status === 'gone' ? ROUTINE_GONE : UNAVAILABLE;
    return ack({ response_action: 'update', view: setupNoticeView(text) });
  }
  if (result.status !== 'refused') return ack();
  const errors: Record<string, string> = {};
  for (const [inputId, error] of result.errors)
    errors[nameBlockId(inputId)] = RENAME_ERROR_TEXT[error];
  await ack({ response_action: 'errors', errors });
}

async function confirmed({ ack, body, view }: Submission): Promise<void> {
  const metadata = confirmMetadata(view.private_metadata);
  if (!metadata) return ack();
  const userId = body.user.id;
  if (!(await isMember(userId)))
    return ack({ response_action: 'update', view: setupNoticeView(NOT_MEMBER) });
  const actor = actorOf(userId);
  const root = { id: view.root_view_id ?? view.id };

  if (metadata.action === 'rotate') {
    await ack();
    const result = await rotateWebhookKey(metadata.routine, metadata.input, actor);
    if (result.status === 'unavailable') return showNotice(root.id, UNAVAILABLE);
    return redraw(root, metadata, userId);
  }

  // Decided before the slow work: Slack gives a submission three seconds, and deleting the routine closes every window.
  const routine = await liveRoutine(metadata.routine);
  const only = routine !== null && isOnlyWebhook(routine, metadata.input);
  await ack(only ? { response_action: 'clear' } : undefined);
  const result = await deleteWebhook(metadata.routine, metadata.input, actor);
  if (result.status === 'routine_deleted') {
    await retireOpenedCard(metadata.card, result.routine, userId);
    if (!only) await showNotice(root.id, ROUTINE_GONE);
    return;
  }
  if (only) return;
  if (result.status === 'unavailable') return showNotice(root.id, UNAVAILABLE);
  await redraw(root, metadata, userId);
}

/** The routine's own card is rewritten with its deletion; a card from before Setup that opened the window is not that card. */
async function retireOpenedCard(
  card: SlackMessageRef | undefined,
  routine: Trigger,
  userId: string,
): Promise<void> {
  const own = routine.review_card;
  if (!card || (own && own.channel_id === card.channel_id && own.ts === card.ts)) return;
  await retireRoutineCard({ ...routine, review_card: card }, userId);
}

/** Logs a failed control and says so to the person who clicked: in the window it was clicked in, or under its card. */
function reportFailure(controlId: string, body: BlockAction | ViewSubmitAction) {
  return async (error: unknown): Promise<void> => {
    logger.error('incoming', `Setup control ${controlId} failed`, error);
    const view = body.view;
    const said =
      body.type === 'view_submission'
        ? showNotice(view?.root_view_id ?? view?.id ?? '', FAILED)
        : view
          ? showNotice(view.id, FAILED)
          : tell(body, FAILED);
    await said.catch((failure: unknown) =>
      logger.warn('incoming', 'Could not report a failed Setup control', failure),
    );
  };
}

/** Acks first, then handles the click; a failure is reported to the person who clicked. */
function control<Click extends AnyClick>(
  handle: (args: Click) => Promise<void>,
): (args: Click) => Promise<void> {
  return async (args) => {
    await args.ack();
    await handle(args).catch(reportFailure(args.action.action_id, args.body));
  };
}

/** A submission is answered by its handler; one that failed before answering is answered here, or Slack shows its own error. */
function submission(
  callbackId: string,
  handle: (args: Submission) => Promise<void>,
): (args: Submission) => Promise<void> {
  return async (args) => {
    let acked = false;
    const ack: Submission['ack'] = async (response) => {
      acked = true;
      await args.ack(response);
    };
    await handle({ ...args, ack }).catch(async (error: unknown) => {
      if (acked) return reportFailure(callbackId, args.body)(error);
      logger.error('incoming', `Setup control ${callbackId} failed`, error);
      await args.ack({ response_action: 'update', view: setupNoticeView(FAILED) });
    });
  };
}

export function registerRoutineSetupHandlers(boltApp: Pick<App, 'action' | 'view'>): void {
  boltApp.action<BlockAction<ButtonAction>>(SETUP_ACTIONS.open, control(openFromCard));
  boltApp.action<BlockAction<ButtonAction>>(
    SETUP_ACTIONS.legacySettings,
    control(openFromLegacyCard),
  );
  boltApp.action<BlockAction<ButtonAction>>(
    SETUP_ACTIONS.refresh,
    control<ButtonClick>(({ body }) => changeInWindow(body, null)),
  );
  boltApp.action<BlockAction<ButtonAction>>(
    SETUP_ACTIONS.add,
    control<ButtonClick>(({ body }) => changeInWindow(body, addWebhook)),
  );
  boltApp.action<BlockAction<StaticSelectAction>>(
    SETUP_ACTIONS.connection,
    control(chooseConnection),
  );
  boltApp.action<BlockAction<OverflowAction>>(SETUP_ACTIONS.menu, control(chooseFromMenu));
  boltApp.view<ViewSubmitAction>(
    SETUP_CALLBACKS.setup,
    submission(SETUP_CALLBACKS.setup, saveNames),
  );
  boltApp.view<ViewSubmitAction>(
    SETUP_CALLBACKS.confirm,
    submission(SETUP_CALLBACKS.confirm, confirmed),
  );
}
