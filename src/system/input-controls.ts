// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The Slack controls of an input: the Settings window and what its owner does in it.
 * Every click is checked against the input as it is now. A button is drawn for everyone in the conversation, so being able to click one grants nothing.
 */
import type {
  App,
  BlockAction,
  ButtonAction,
  SlackActionMiddlewareArgs,
  StaticSelectAction,
} from '@slack/bolt';
import {
  createFailFastSlackClient,
  fetchMessage,
  getUserInfo,
  isInternalMemoryUser,
  postEphemeral,
  updateMessage,
} from '../connectors/slack/client.js';
import type { SlackRuntime } from '../connectors/slack/runtime.js';
import { inputServices } from '../incoming/access.js';
import {
  connectionStatus,
  deleteInputAs,
  revealKey,
  rotateKey,
  setInputAuth,
  setInputPaused,
  type InputServices,
} from '../incoming/inputs.js';
import { inputCallback } from '../incoming/receiver.js';
import { INPUT_AUTH_WORD, type Input } from '../incoming/types.js';
import {
  chosenAuth,
  deletedNotice,
  INPUT_ACTIONS,
  settingsNoticeView,
  settingsOrigin,
  settingsView,
  withInputDeleted,
  withInputState,
  type SettingsOrigin,
} from './input-panels.js';
import { logger } from './logger.js';

type ButtonClick = SlackActionMiddlewareArgs<BlockAction<ButtonAction>>;
type MenuChoice = SlackActionMiddlewareArgs<BlockAction<StaticSelectAction>>;

/** The input, when this person owns it; otherwise what to tell them. */
function ownedInput(
  userId: string,
  inputId: string,
): { services: InputServices; input: Input } | { refusal: string; gone?: true } {
  const services = inputServices();
  if (!services) return { refusal: 'Incoming events are not available right now.' };
  const input = services.store.input(inputId);
  if (!input || input.state === 'deleted')
    return { refusal: 'This input no longer exists.', gone: true };
  if (input.owner === userId) return { services, input };
  return {
    refusal: input.owner
      ? `Only <@${input.owner}>, who owns this input, can do that.`
      : 'This input is managed by the operator, not from Slack.',
  };
}

/** A person who stopped being a member of the workspace keeps nothing they owned. */
async function isMember(slack: SlackRuntime, userId: string): Promise<boolean> {
  return isInternalMemoryUser(await getUserInfo(slack, userId), slack.identity.teamId);
}

/** Tells the person who clicked, and nobody else, in the thread the card is in. */
async function tell(slack: SlackRuntime, body: BlockAction, text: string): Promise<void> {
  const thread: unknown = body.message?.thread_ts;
  if (body.channel?.id)
    await postEphemeral(
      slack,
      body.channel.id,
      body.user.id,
      text,
      typeof thread === 'string' ? thread : undefined,
    );
}

function clickedMessage(body: ButtonClick['body']): SettingsOrigin | undefined {
  if (!body.channel?.id || !body.message) return undefined;
  const thread: unknown = body.message.thread_ts;
  return {
    channel_id: body.channel.id,
    ts: body.message.ts,
    ...(typeof thread === 'string' ? { thread_ts: thread } : {}),
  };
}

type ViewClick = NonNullable<ButtonClick['body']['view']>;

/** A failure leaves the message stale, and is only logged. */
async function rewriteOrigin(
  slack: SlackRuntime,
  view: ViewClick,
  rewrite: (blocks: unknown[]) => unknown[] | null,
): Promise<void> {
  const from = settingsOrigin(view.private_metadata);
  if (!from) return;
  try {
    const message = await fetchMessage(slack, from.channel_id, from.ts, from.thread_ts);
    const blocks = message && rewrite(message.blocks);
    if (message && blocks)
      await updateMessage(slack, from.channel_id, from.ts, message.text, blocks);
  } catch (error) {
    logger.warn('incoming', 'Could not update the panel a Settings window was opened from', error);
  }
}

async function showNotice(slack: SlackRuntime, view: ViewClick, notice: string): Promise<void> {
  await slack.client.views.update({ view_id: view.id, view: settingsNoticeView(notice) });
}

/** Null once the window has said why not. */
async function inputToChange(
  slack: SlackRuntime,
  userId: string,
  inputId: string,
  view: ViewClick,
): Promise<{ services: InputServices; input: Input } | null> {
  const owned = ownedInput(userId, inputId);
  if (!('refusal' in owned) && (await isMember(slack, userId))) return owned;
  await showNotice(
    slack,
    view,
    'refusal' in owned ? owned.refusal : 'Only the owner of this input can do that.',
  );
  return null;
}

async function openSettings(slack: SlackRuntime, { body, action }: ButtonClick): Promise<void> {
  const inputId = action.value ?? '';
  const from = clickedMessage(body);
  const owned = ownedInput(body.user.id, inputId);
  if ('refusal' in owned) {
    const blocks: unknown = body.message?.blocks;
    const retired = owned.gone && Array.isArray(blocks) ? withInputDeleted(blocks, inputId) : null;
    if (from && retired)
      await updateMessage(slack, from.channel_id, from.ts, body.message?.text ?? '', retired);
    return tell(slack, body, owned.refusal);
  }
  const { services, input } = owned;
  // Only what is on this host is read before the window opens: Slack gives a click three seconds.
  await createFailFastSlackClient(slack, 3000).views.open({
    trigger_id: body.trigger_id,
    view: settingsView({
      input,
      callback: inputCallback(input.id),
      status: await connectionStatus(services, input),
      from,
    }),
  });
}

/** Redraws the Settings window in place: with the key when the owner asked for it, masked again otherwise. */
async function redrawSettings(
  slack: SlackRuntime,
  { body, action }: ButtonClick,
  show: 'key' | 'status',
): Promise<void> {
  const view = body.view;
  if (!view) return;
  const owned = ownedInput(body.user.id, action.value ?? '');
  if ('refusal' in owned) return owned.gone ? showNotice(slack, view, owned.refusal) : undefined;
  const { services, input } = owned;

  let key: string | undefined;
  let keyNotice: string | undefined;
  if (show === 'key') {
    const reveal = (await isMember(slack, body.user.id))
      ? await revealKey(services, { kind: 'slack_user', userId: body.user.id }, input.id)
      : null;
    if (reveal?.status === 'revealed') {
      key = reveal.secret;
      logger.system(`Incoming events: input ${input.id} showed its key to its owner`);
    } else {
      keyNotice =
        reveal?.reason === 'unreadable'
          ? 'The key cannot be read on the server. Ask the operator.'
          : 'The key can be shown only to the owner of this input.';
    }
  }
  await slack.client.views.update({
    view_id: view.id,
    hash: view.hash,
    view: settingsView({
      input,
      callback: inputCallback(input.id),
      status: await connectionStatus(services, input),
      key,
      keyNotice,
      from: settingsOrigin(view.private_metadata),
    }),
  });
}

async function changeConnection(slack: SlackRuntime, { body, action }: MenuChoice): Promise<void> {
  const view = body.view;
  const auth = chosenAuth(action.selected_option.value);
  if (!view || !auth) return;
  const owned = await inputToChange(slack, body.user.id, action.block_id, view);
  if (!owned) return;
  const { services } = owned;
  const input = setInputAuth(
    services.store,
    { kind: 'slack_user', userId: body.user.id },
    owned.input.id,
    auth,
  );
  if (!input) return;
  if (input.auth !== owned.input.auth)
    logger.system(
      `Incoming events: input ${input.id} was set to ${INPUT_AUTH_WORD[input.auth]} by its owner`,
    );
  await slack.client.views.update({
    view_id: view.id,
    view: settingsView({
      input,
      callback: inputCallback(input.id),
      status: await connectionStatus(services, input),
      from: settingsOrigin(view.private_metadata),
      note:
        owned.input.auth === 'url' && input.auth !== 'url'
          ? 'The URL used until now held the key. Rotate the key if that URL may be stored or logged anywhere.'
          : undefined,
    }),
  });
}

async function pauseFromSettings(
  slack: SlackRuntime,
  args: ButtonClick,
  paused: boolean,
): Promise<void> {
  const view = args.body.view;
  if (!view) return;
  const owned = await inputToChange(slack, args.body.user.id, args.action.value ?? '', view);
  if (!owned) return;
  const { services } = owned;
  const input = setInputPaused(
    services.store,
    { kind: 'slack_user', userId: args.body.user.id },
    owned.input.id,
    paused,
  );
  if (!input) return;
  logger.system(
    `Incoming events: input ${input.id} was ${paused ? 'paused' : 'resumed'} by its owner`,
  );
  await slack.client.views.update({
    view_id: view.id,
    view: settingsView({
      input,
      callback: inputCallback(input.id),
      status: await connectionStatus(services, input),
      from: settingsOrigin(view.private_metadata),
    }),
  });
  await rewriteOrigin(slack, view, (blocks) => withInputState(blocks, input));
}

/** Slack's confirmation dialog ran before this click arrives. The new key is shown in the window and nowhere else. */
async function rotateFromSettings(slack: SlackRuntime, args: ButtonClick): Promise<void> {
  const view = args.body.view;
  if (!view) return;
  const owned = await inputToChange(slack, args.body.user.id, args.action.value ?? '', view);
  if (!owned) return;
  const { services } = owned;
  const rotation = await rotateKey(
    services,
    { kind: 'slack_user', userId: args.body.user.id },
    owned.input.id,
  );
  if (!rotation)
    return showNotice(slack, view, 'The key could not be rotated. The input may be gone.');
  const { input } = rotation;
  logger.system(`Incoming events: input ${input.id} had its key rotated by its owner`);
  if (rotation.leftBehind.length > 0)
    logger.warn(
      'incoming',
      `Input ${input.id} has a new key, but an old secret file could not be removed and is unused: ${rotation.leftBehind.join(', ')}`,
    );
  await slack.client.views.update({
    view_id: view.id,
    view: settingsView({
      input,
      callback: inputCallback(input.id),
      status: await connectionStatus(services, input),
      key: rotation.secret,
      from: settingsOrigin(view.private_metadata),
    }),
  });
}

/** Slack's confirmation dialog ran before this click arrives. */
async function deleteFromSettings(slack: SlackRuntime, args: ButtonClick): Promise<void> {
  const view = args.body.view;
  if (!view) return;
  const owned = await inputToChange(slack, args.body.user.id, args.action.value ?? '', view);
  if (!owned) return;
  const { services, input } = owned;

  try {
    const deleted = await deleteInputAs(
      services,
      { kind: 'slack_user', userId: args.body.user.id },
      input.id,
    );
    if (!deleted)
      return showNotice(slack, view, 'This input could not be deleted. It may be gone already.');
  } catch (error) {
    // The input is marked deleted before its secrets go, so a failure after that leaves only a file behind.
    if (services.store.input(input.id)?.state !== 'deleted') throw error;
    logger.warn(
      'incoming',
      `Input ${input.id} is deleted, but a secret file could not be removed. Run \`incoming delete ${input.id}\` to finish`,
      error,
    );
  }
  logger.system(`Incoming events: input ${input.id} was deleted by its owner`);
  await showNotice(slack, view, deletedNotice(input));
  await rewriteOrigin(slack, view, (blocks) => withInputDeleted(blocks, input.id));
}

/** Logs a failed control and says so to the person who clicked: in the window it was clicked in, or under its card. */
function reportFailure(
  slack: SlackRuntime,
  { action, body }: ButtonClick | MenuChoice,
): (error: unknown) => Promise<void> {
  return async (error) => {
    logger.error('incoming', `Input control ${action.action_id} failed`, error);
    const said = 'That could not be done. Please try again.';
    await (body.view ? showNotice(slack, body.view, said) : tell(slack, body, said)).catch(
      (failure: unknown) => logger.warn('incoming', 'Could not report a failed control', failure),
    );
  };
}

/** Registers the buttons. Mounted beside the other approval handlers. */
export function registerInputControlHandlers(
  boltApp: Pick<App, 'action'>,
  slack: SlackRuntime,
): void {
  const onClick = (actionId: string, handle: (args: ButtonClick) => Promise<void>) => {
    boltApp.action<BlockAction<ButtonAction>>(actionId, async (args) => {
      await args.ack();
      await handle(args).catch(reportFailure(slack, args));
    });
  };
  onClick(INPUT_ACTIONS.settings, (args) => openSettings(slack, args));
  onClick(INPUT_ACTIONS.showKey, (args) => redrawSettings(slack, args, 'key'));
  onClick(INPUT_ACTIONS.checkConnection, (args) => redrawSettings(slack, args, 'status'));
  onClick(INPUT_ACTIONS.pause, (args) => pauseFromSettings(slack, args, true));
  onClick(INPUT_ACTIONS.resume, (args) => pauseFromSettings(slack, args, false));
  onClick(INPUT_ACTIONS.rotateKey, (args) => rotateFromSettings(slack, args));
  onClick(INPUT_ACTIONS.delete, (args) => deleteFromSettings(slack, args));
  boltApp.action<BlockAction<StaticSelectAction>>(INPUT_ACTIONS.chooseConnection, async (args) => {
    await args.ack();
    await changeConnection(slack, args).catch(reportFailure(slack, args));
  });
}
