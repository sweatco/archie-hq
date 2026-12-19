// SPDX-License-Identifier: AGPL-3.0-or-later
/** What people do to an event routine's webhooks: the Slack-made inputs it takes events from. */
import { updateMessage } from '../connectors/slack/client.js';
import { inputServices, routineMayUseInput } from '../incoming/access.js';
import {
  changeConnection,
  createInput,
  deleteInput,
  deleteInputAs,
  discardInput,
  mayManageInput,
  renameInput,
  rotateKey,
  setInputPaused,
  type InputServices,
} from '../incoming/inputs.js';
import {
  inputPurposeSchema,
  type Input,
  type InputActor,
  type InputAuth,
} from '../incoming/types.js';
import type { Trigger, TriggerCondition } from '../types/trigger.js';
import { emitEvent } from './event-bus.js';
import { logger } from './logger.js';
import { deleteRoutineInputs } from './routine-approval.js';
import { isEventRoutine, ROUTINE_WEBHOOKS_MAX } from './routine-review.js';
import { deletedCardBlocks, deletedCardText } from './routine-setup-view.js';
import {
  announceTriggerChange,
  deindexTrigger,
  indexTrigger,
  triggerWhat,
} from './trigger-scheduler.js';
import { deleteTrigger, loadTrigger, updateLiveTrigger } from './trigger-store.js';

const eventInputIds = (conditions: readonly TriggerCondition[]): string[] =>
  conditions.flatMap((c) => (c.type === 'incoming_event' ? [c.input_id] : []));

const isLive = (input: Input | null | undefined): input is Input =>
  !!input && input.state !== 'deleted';

/** Live Slack-made inputs the routine takes events from, in condition order. */
export function routineWebhooks(routine: Trigger): Input[] {
  const store = inputServices()?.store;
  if (!store) return [];
  return eventInputIds(routine.conditions).flatMap((id) => {
    const input = store.input(id);
    return input?.owner && routineMayUseInput(input, routine.id) ? [input] : [];
  });
}

/** True when no other event condition of the routine has a live input. */
export function isOnlyWebhook(routine: Trigger, inputId: string): boolean {
  const store = inputServices()?.store;
  return !eventInputIds(routine.conditions).some(
    (id) => id !== inputId && isLive(store?.input(id)),
  );
}

/** How many of the conditions name a live input. */
function liveInputCount(store: InputServices['store'], conditions: readonly TriggerCondition[]) {
  return eventInputIds(conditions).filter((id) => isLive(store.input(id))).length;
}

type Unavailable = { status: 'gone' } | { status: 'unavailable' };

type RoutineScope = { status: 'ready'; services: InputServices; routine: Trigger } | Unavailable;

/** The inbox and the approved event routine, as they are now. */
async function approvedRoutine(routineId: string): Promise<RoutineScope> {
  const services = inputServices();
  if (!services) return { status: 'unavailable' };
  const routine = await loadTrigger(routineId);
  if (!routine || routine.status === 'pending' || !isEventRoutine(routine))
    return { status: 'gone' };
  return { status: 'ready', services, routine };
}

type WebhookScope =
  { status: 'ready'; services: InputServices; routine: Trigger; input: Input } | Unavailable;

/** A live webhook of the routine that the actor may manage. */
async function managedWebhook(
  routineId: string,
  inputId: string,
  actor: InputActor,
): Promise<WebhookScope> {
  const scope = await approvedRoutine(routineId);
  if (scope.status !== 'ready') return scope;
  const input = routineWebhooks(scope.routine).find((webhook) => webhook.id === inputId);
  if (!input || !mayManageInput(input, actor)) return { status: 'gone' };
  return { ...scope, input };
}

export type RenameError = 'duplicate' | 'invalid';

/** Saves every changed name, or none when one is refused. A name for an input that is no longer a webhook of the routine is skipped. */
export async function renameWebhooks(
  routineId: string,
  names: ReadonlyMap<string, string>,
  actor: InputActor,
): Promise<
  { status: 'done' } | { status: 'refused'; errors: Map<string, RenameError> } | Unavailable
> {
  const scope = await approvedRoutine(routineId);
  if (scope.status !== 'ready') return scope;
  const webhooks = routineWebhooks(scope.routine).filter((input) => mayManageInput(input, actor));

  const resulting = new Map(webhooks.map((input) => [input.id, input.purpose]));
  const changed = new Map<string, string>();
  const errors = new Map<string, RenameError>();
  for (const [inputId, typed] of names) {
    const input = webhooks.find((webhook) => webhook.id === inputId);
    if (!input) continue;
    const name = typed.trim();
    if (name === input.purpose) continue;
    const parsed = inputPurposeSchema.safeParse(name);
    if (!parsed.success) {
      errors.set(inputId, 'invalid');
      continue;
    }
    changed.set(inputId, parsed.data);
    resulting.set(inputId, parsed.data);
  }
  for (const [inputId, name] of changed) {
    const clash = [...resulting].some(
      ([otherId, other]) => otherId !== inputId && other.toLowerCase() === name.toLowerCase(),
    );
    if (clash) errors.set(inputId, 'duplicate');
  }
  if (errors.size > 0) return { status: 'refused', errors };

  for (const [inputId, name] of changed)
    if (!renameInput(scope.services.store, actor, inputId, name)) return { status: 'gone' };
  return { status: 'done' };
}

/** A new key and a new way to present it. The same `auth` changes nothing. */
export async function changeWebhookConnection(
  routineId: string,
  inputId: string,
  auth: InputAuth,
  actor: InputActor,
): Promise<{ status: 'done' } | Unavailable> {
  const scope = await managedWebhook(routineId, inputId, actor);
  if (scope.status !== 'ready') return scope;
  if (scope.input.auth === auth) return { status: 'done' };
  const changed = await changeConnection(scope.services, actor, inputId, auth);
  return changed ? { status: 'done' } : { status: 'gone' };
}

export async function rotateWebhookKey(
  routineId: string,
  inputId: string,
  actor: InputActor,
): Promise<{ status: 'done' } | Unavailable> {
  const scope = await managedWebhook(routineId, inputId, actor);
  if (scope.status !== 'ready') return scope;
  const rotated = await rotateKey(scope.services, actor, inputId);
  return rotated ? { status: 'done' } : { status: 'gone' };
}

export async function setWebhookPaused(
  routineId: string,
  inputId: string,
  paused: boolean,
  actor: InputActor,
): Promise<{ status: 'done' } | Unavailable> {
  const scope = await managedWebhook(routineId, inputId, actor);
  if (scope.status !== 'ready') return scope;
  const changed = setInputPaused(scope.services.store, actor, inputId, paused);
  return changed ? { status: 'done' } : { status: 'gone' };
}

/** Creates a webhook named "Webhook N" and adds its condition to the routine, up to `ROUTINE_WEBHOOKS_MAX`. */
export async function addWebhook(
  routineId: string,
  actor: InputActor,
): Promise<{ status: 'done'; input: Input } | { status: 'full' } | Unavailable> {
  const scope = await approvedRoutine(routineId);
  if (scope.status !== 'ready') return scope;
  const { services, routine } = scope;
  const count = liveInputCount(services.store, routine.conditions);
  if (count >= ROUTINE_WEBHOOKS_MAX) return { status: 'full' };

  const taken = new Set(
    eventInputIds(routine.conditions).flatMap((id) => {
      const input = services.store.input(id);
      return isLive(input) ? [input.purpose.toLowerCase()] : [];
    }),
  );
  let number = count + 1;
  while (taken.has(`webhook ${number}`)) number++;

  const { input } = await createInput(services, {
    purpose: `Webhook ${number}`,
    owner: actor.kind === 'slack_user' ? actor.userId : null,
    routine: routine.id,
  });
  let added = false;
  const updated = await updateLiveTrigger(routine.id, (stored) => {
    if (liveInputCount(services.store, stored.conditions) >= ROUTINE_WEBHOOKS_MAX) return;
    stored.conditions.push({ type: 'incoming_event', input_id: input.id });
    added = true;
  });
  if (!updated || !added) {
    await discardInput(services, input.id);
    return { status: updated ? 'full' : 'gone' };
  }
  if (updated.status === 'enabled') indexTrigger(updated);
  await announceTriggerChange(updated, 'edited');
  return { status: 'done', input };
}

/** Deletes a webhook and drops it from the routine. Deleting the routine's only webhook deletes the routine. */
export async function deleteWebhook(
  routineId: string,
  inputId: string,
  actor: InputActor,
): Promise<{ status: 'done' } | { status: 'routine_deleted'; routine: Trigger } | Unavailable> {
  const scope = await managedWebhook(routineId, inputId, actor);
  if (scope.status !== 'ready') return scope;
  const { services, routine } = scope;
  const by = {
    eventSource: routine.id,
    userId: actor.kind === 'slack_user' ? actor.userId : undefined,
  };
  if (isOnlyWebhook(routine, inputId)) {
    await deleteRoutine(routine, by);
    return { status: 'routine_deleted', routine };
  }

  if (!(await deleteInputAs(services, actor, inputId))) return { status: 'gone' };
  // Drops its condition with any other whose input is gone.
  const updated = await updateLiveTrigger(routine.id, (stored) => {
    stored.conditions = stored.conditions.filter(
      (c) => c.type !== 'incoming_event' || isLive(services.store.input(c.input_id)),
    );
  });
  if (!updated) return { status: 'gone' };
  // Another webhook deleted at the same time can leave the routine with none.
  if (liveInputCount(services.store, updated.conditions) === 0) {
    await deleteRoutine(updated, by);
    return { status: 'routine_deleted', routine: updated };
  }
  if (updated.status === 'enabled') indexTrigger(updated);
  await announceTriggerChange(updated, 'edited');
  return { status: 'done' };
}

/** Deletes an approved trigger of any kind: index, record, Slack-made webhooks, event, channel notice, card. */
export async function deleteRoutine(
  routine: Trigger,
  by: { eventSource: string; userId?: string },
): Promise<{ deleted: string[]; alreadyGone: number }> {
  deindexTrigger(routine.id);
  await deleteTrigger(routine.id);
  const inputs = await deleteRoutineInputs(routine);
  emitEvent('trigger:deleted', by.eventSource, { trigger_id: routine.id });
  await announceTriggerChange(routine, 'deleted');
  await retireRoutineCard(routine, by.userId);
  return inputs;
}

/** After an edit of a live event routine: deletes the Slack-made webhooks its conditions no longer name. Returns their names. */
export async function deleteDroppedWebhooks(before: Trigger, after: Trigger): Promise<string[]> {
  const kept = new Set(eventInputIds(after.conditions));
  const dropped = eventInputIds(before.conditions).filter((id) => !kept.has(id));
  if (dropped.length === 0) return [];
  const services = inputServices();
  if (!services) {
    logger.error(
      'routine-webhooks',
      `Routine ${before.id} dropped webhooks while the inbox is closed, so they were left`,
    );
    return [];
  }
  const deleted: string[] = [];
  for (const id of dropped) {
    try {
      const input = services.store.input(id);
      if (!input?.owner || !routineMayUseInput(input, before.id)) continue;
      if (await deleteInput(services, id)) deleted.push(input.purpose || input.id);
    } catch (error) {
      logger.error(
        'routine-webhooks',
        `Could not delete webhook ${id} of routine ${before.id}`,
        error,
      );
    }
  }
  return deleted;
}

/** Rewrites the routine's card (`review_card`) to the deleted line. A failure is logged. */
export async function retireRoutineCard(routine: Trigger, deletedBy?: string): Promise<void> {
  const card = routine.review_card;
  if (!card) return;
  const what = triggerWhat(routine);
  try {
    await updateMessage(
      card.channel_id,
      card.ts,
      deletedCardText(what, deletedBy),
      deletedCardBlocks(what, deletedBy),
    );
  } catch (error) {
    logger.warn(
      'routine-webhooks',
      `Could not rewrite the card of deleted routine ${routine.id}`,
      error,
    );
  }
}
