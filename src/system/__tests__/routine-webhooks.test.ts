// SPDX-License-Identifier: AGPL-3.0-or-later
/** What people do to an event routine's webhooks, against the real inbox file, vault and trigger store. Slack is stubbed. */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const WORK = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const work = mkdtempSync(join(tmpdir(), 'archie-routine-webhooks-'));
  process.env.ARCHIE_WORKDIR = work;
  return work;
});

vi.mock('../logger.js', () => ({
  logger: { system: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
}));
const events = vi.hoisted(() => ({ emitEvent: vi.fn() }));
vi.mock('../event-bus.js', () => events);

const slack = vi.hoisted(() => ({ updateMessage: vi.fn() }));
vi.mock('../../connectors/slack/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../connectors/slack/client.js')>();
  return { ...actual, ...slack };
});

const scheduler = vi.hoisted(() => ({
  indexTrigger: vi.fn(),
  deindexTrigger: vi.fn(),
  announceTriggerChange: vi.fn(),
}));
vi.mock('../trigger-scheduler.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../trigger-scheduler.js')>();
  return { ...actual, ...scheduler };
});

import { setInputServices } from '../../incoming/access.js';
import { createInput, deleteInput } from '../../incoming/inputs.js';
import { vaultInputSecrets, type InputSecrets } from '../../incoming/secrets.js';
import { IncomingStore } from '../../incoming/store.js';
import type { Input, InputActor } from '../../incoming/types.js';
import type { Trigger } from '../../types/trigger.js';
import { logger } from '../logger.js';
import {
  addWebhook,
  changeWebhookConnection,
  deleteDroppedWebhooks,
  deleteRoutine,
  deleteWebhook,
  isOnlyWebhook,
  renameWebhooks,
  retireRoutineCard,
  rotateWebhookKey,
  routineWebhooks,
  setWebhookPaused,
} from '../routine-webhooks.js';
import { ROUTINE_WEBHOOKS_MAX, webhookNames } from '../routine-review.js';
import { loadTrigger, saveTrigger } from '../trigger-store.js';

const DANA: InputActor = { kind: 'slack_user', userId: 'U0DANA' };
const CARD = { channel_id: 'C0BUILDS', ts: '1795530311.467989' };

let root: string;
let store: IncomingStore;
let secrets: InputSecrets;
let routines = 0;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('ARCHIE_SECRETS_KEY', randomBytes(32).toString('base64'));
  slack.updateMessage.mockResolvedValue(undefined);
  scheduler.announceTriggerChange.mockResolvedValue(undefined);
  root = mkdtempSync(join(tmpdir(), 'archie-routine-webhooks-inbox-'));
  store = new IncomingStore(join(root, 'state.sqlite'));
  secrets = vaultInputSecrets(join(root, 'secrets'));
  setInputServices({ store, secrets });
});
afterEach(() => {
  setInputServices(null);
  store.close();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});
afterAll(() => {
  rmSync(WORK, { recursive: true, force: true });
});

/** Saves an approved routine with one Slack-made webhook per name, and returns it with its webhooks. */
async function approved(names: string[], over: Partial<Trigger> = {}) {
  const id = `trg-20261124-0900-hook${String(++routines).padStart(2, '0')}`;
  const webhooks: Input[] = [];
  for (const purpose of names) {
    const { input } = await createInput(
      { store, secrets },
      { owner: 'U0DANA', purpose, routine: id },
    );
    webhooks.push(input);
  }
  const routine: Trigger = {
    id,
    status: 'enabled',
    created_by: 'U0DANA',
    created_at: '2026-11-24T09:00:00.000Z',
    approved_by: 'U0DANA',
    binding: { type: 'channel', channel_id: 'C0BUILDS', channel_name: 'builds' },
    conditions: webhooks.map((input) => ({ type: 'incoming_event', input_id: input.id })),
    action: { prompt: 'Report the build.' },
    summary: 'Build alerts',
    review_card: CARD,
    ...over,
  };
  await saveTrigger(routine);
  return { routine, webhooks };
}

async function operatorInput(routineId: string) {
  const { input } = await createInput({ store, secrets }, { owner: null, routine: routineId });
  return input;
}

const conditionIds = async (routine: Trigger) =>
  ((await loadTrigger(routine.id))?.conditions ?? []).flatMap((c) =>
    c.type === 'incoming_event' ? [c.input_id] : [],
  );

describe("a routine's webhooks", () => {
  it('are its live Slack-made inputs, in condition order', async () => {
    const { routine, webhooks } = await approved(['Builds', 'Deploys', 'Tests']);
    const operatorMade = await operatorInput(routine.id);
    routine.conditions.push({ type: 'incoming_event', input_id: operatorMade.id });
    await deleteInput({ store, secrets }, webhooks[1]?.id ?? '');

    expect(routineWebhooks(routine).map((input) => input.purpose)).toEqual(['Builds', 'Tests']);
    expect(isOnlyWebhook(routine, webhooks[0]?.id ?? '')).toBe(false);
  });

  it('are named from the inbox, by id when unnamed', async () => {
    const { routine } = await approved(['Builds']);
    const operatorMade = await operatorInput(routine.id);
    routine.conditions.push({ type: 'incoming_event', input_id: operatorMade.id });

    expect(webhookNames(routine)).toEqual(['Builds', operatorMade.id]);
  });

  it('count only live inputs towards the last one', async () => {
    const { routine, webhooks } = await approved(['Builds', 'Deploys']);
    await deleteInput({ store, secrets }, webhooks[1]?.id ?? '');

    expect(isOnlyWebhook(routine, webhooks[0]?.id ?? '')).toBe(true);
  });
});

describe('adding a webhook', () => {
  it('creates the next unused "Webhook N" for the person and adds its condition', async () => {
    const { routine } = await approved(['webhook 2']);

    const added = await addWebhook(routine.id, DANA);

    if (added.status !== 'done') throw new Error(`Expected done, got ${added.status}`);
    expect(added.input).toMatchObject({
      purpose: 'Webhook 3',
      owner: 'U0DANA',
      routines: [routine.id],
    });
    expect((await conditionIds(routine)).at(-1)).toBe(added.input.id);
    expect(scheduler.indexTrigger).toHaveBeenCalledOnce();
    expect(scheduler.announceTriggerChange).toHaveBeenCalledWith(
      expect.objectContaining({ id: routine.id }),
      'edited',
    );
  });

  it('is refused once the routine has five, and creates nothing', async () => {
    const { routine } = await approved(['A', 'B', 'C', 'D', 'E']);
    const before = store.inputSummaries().length;

    await expect(addWebhook(routine.id, DANA)).resolves.toEqual({ status: 'full' });

    expect(ROUTINE_WEBHOOKS_MAX).toBe(5);
    expect(store.inputSummaries()).toHaveLength(before);
  });

  it('discards the input it made when the routine filled up meanwhile', async () => {
    const { routine } = await approved(['A', 'B', 'C', 'D']);
    const fifth = await operatorInput(routine.id);
    const before = store.inputSummaries().length;
    const create = secrets.create.bind(secrets);
    vi.spyOn(secrets, 'create').mockImplementationOnce(async () => {
      await saveTrigger({
        ...routine,
        conditions: [...routine.conditions, { type: 'incoming_event', input_id: fifth.id }],
      });
      return create();
    });

    await expect(addWebhook(routine.id, DANA)).resolves.toEqual({ status: 'full' });

    expect(store.inputSummaries()).toHaveLength(before);
    expect(await conditionIds(routine)).toHaveLength(ROUTINE_WEBHOOKS_MAX);
  });

  it('does not re-index a paused routine', async () => {
    const { routine } = await approved(['Builds'], { status: 'paused' });

    expect((await addWebhook(routine.id, DANA)).status).toBe('done');
    expect(scheduler.indexTrigger).not.toHaveBeenCalled();
  });

  it('is gone for a proposal or a missing routine, and unavailable while the inbox is closed', async () => {
    const { routine } = await approved(['Builds'], { status: 'pending' });

    await expect(addWebhook(routine.id, DANA)).resolves.toEqual({ status: 'gone' });
    await expect(addWebhook('trg-20261124-0900-nosuch', DANA)).resolves.toEqual({
      status: 'gone',
    });
    setInputServices(null);
    await expect(addWebhook(routine.id, DANA)).resolves.toEqual({ status: 'unavailable' });
  });
});

describe('renaming webhooks', () => {
  it('saves the changed names and skips unchanged ones', async () => {
    const { routine, webhooks } = await approved(['Builds', 'Deploys']);
    const [builds, deploys] = webhooks.map((input) => input.id);

    const result = await renameWebhooks(
      routine.id,
      new Map([
        [builds ?? '', '  Build finished '],
        [deploys ?? '', 'Deploys'],
      ]),
      DANA,
    );

    expect(result).toEqual({ status: 'done' });
    expect(webhookNames(routine)).toEqual(['Build finished', 'Deploys']);
  });

  it('saves nothing when one name is invalid or another webhook has it', async () => {
    const { routine, webhooks } = await approved(['Builds', 'Deploys', 'Tests']);
    const [builds, deploys, tests] = webhooks.map((input) => input.id ?? '');

    const result = await renameWebhooks(
      routine.id,
      new Map([
        [builds ?? '', 'Fine'],
        [deploys ?? '', 'TESTS'],
        [tests ?? '', '<b>'],
      ]),
      DANA,
    );

    expect(result).toEqual({
      status: 'refused',
      errors: new Map([
        [deploys, 'duplicate'],
        [tests, 'invalid'],
      ]),
    });
    expect(webhookNames(routine)).toEqual(['Builds', 'Deploys', 'Tests']);
  });

  it('skips a name for an input that is not a webhook of the routine and saves the rest', async () => {
    const { routine, webhooks } = await approved(['Builds']);
    const operatorMade = await operatorInput(routine.id);
    routine.conditions.push({ type: 'incoming_event', input_id: operatorMade.id });

    const result = await renameWebhooks(
      routine.id,
      new Map([
        [operatorMade.id, 'Mine'],
        ['inp-deleted-meanwhile', 'Gone'],
        [webhooks[0]?.id ?? '', 'Build finished'],
      ]),
      DANA,
    );

    expect(result).toEqual({ status: 'done' });
    expect(webhookNames(routine)).toEqual(['Build finished', operatorMade.id]);
  });
});

describe('changing a webhook', () => {
  it('changes the connection with a new key, and nothing when it is the same', async () => {
    const { routine, webhooks } = await approved(['Builds']);
    const [input] = webhooks;
    if (!input) throw new Error('no webhook');

    await changeWebhookConnection(routine.id, input.id, 'standard_webhooks', DANA);
    expect(store.input(input.id)?.secretRefs).toEqual(input.secretRefs);

    await expect(changeWebhookConnection(routine.id, input.id, 'bearer', DANA)).resolves.toEqual({
      status: 'done',
    });
    expect(store.input(input.id)).toMatchObject({ auth: 'bearer' });
    expect(store.input(input.id)?.secretRefs).not.toEqual(input.secretRefs);
  });

  it('rotates the key, pauses and resumes', async () => {
    const { routine, webhooks } = await approved(['Builds']);
    const [input] = webhooks;
    if (!input) throw new Error('no webhook');

    expect((await rotateWebhookKey(routine.id, input.id, DANA)).status).toBe('done');
    expect(store.input(input.id)?.secretRefs).not.toEqual(input.secretRefs);
    expect((await setWebhookPaused(routine.id, input.id, true, DANA)).status).toBe('done');
    expect(store.input(input.id)?.state).toBe('paused');
    expect((await setWebhookPaused(routine.id, input.id, false, DANA)).status).toBe('done');
    expect(store.input(input.id)?.state).toBe('enabled');
  });

  it("is gone for another routine's webhook", async () => {
    const { routine } = await approved(['Builds']);
    const { webhooks } = await approved(['Other']);

    await expect(rotateWebhookKey(routine.id, webhooks[0]?.id ?? '', DANA)).resolves.toEqual({
      status: 'gone',
    });
  });
});

describe('deleting a webhook', () => {
  it('deletes it and drops its condition with any whose input is gone', async () => {
    const { routine, webhooks } = await approved(['Builds', 'Deploys', 'Tests']);
    const [builds, deploys, tests] = webhooks.map((input) => input.id);
    await deleteInput({ store, secrets }, tests ?? '');

    await expect(deleteWebhook(routine.id, builds ?? '', DANA)).resolves.toEqual({
      status: 'done',
    });

    expect(store.input(builds ?? '')?.state).toBe('deleted');
    expect(await conditionIds(routine)).toEqual([deploys]);
    expect(scheduler.indexTrigger).toHaveBeenCalledOnce();
    expect(scheduler.announceTriggerChange).toHaveBeenCalledWith(
      expect.objectContaining({ id: routine.id }),
      'edited',
    );
  });

  it('deletes the routine with its only webhook and rewrites its card', async () => {
    const { routine, webhooks } = await approved(['Builds']);

    const result = await deleteWebhook(routine.id, webhooks[0]?.id ?? '', DANA);

    expect(result).toMatchObject({ status: 'routine_deleted', routine: { id: routine.id } });
    expect(await loadTrigger(routine.id)).toBeNull();
    expect(store.input(webhooks[0]?.id ?? '')?.state).toBe('deleted');
    expect(scheduler.deindexTrigger).toHaveBeenCalledWith(routine.id);
    expect(events.emitEvent).toHaveBeenCalledWith('trigger:deleted', routine.id, {
      trigger_id: routine.id,
    });
    expect(scheduler.announceTriggerChange).toHaveBeenCalledWith(routine, 'deleted');
    expect(slack.updateMessage).toHaveBeenCalledWith(
      CARD.channel_id,
      CARD.ts,
      '🗑️ *Build alerts* was deleted by <@U0DANA>.',
      expect.any(Array),
    );
  });

  it('deletes the routine when the other webhook was deleted at the same time', async () => {
    const { routine, webhooks } = await approved(['Builds', 'Deploys']);
    const [builds, deploys] = webhooks.map((input) => input.id ?? '');
    const markInputDeleted = store.markInputDeleted.bind(store);
    vi.spyOn(store, 'markInputDeleted').mockImplementationOnce((id) => {
      markInputDeleted(deploys ?? '');
      return markInputDeleted(id);
    });

    const result = await deleteWebhook(routine.id, builds ?? '', DANA);

    expect(result).toMatchObject({ status: 'routine_deleted', routine: { id: routine.id } });
    expect(await loadTrigger(routine.id)).toBeNull();
    expect(scheduler.announceTriggerChange).toHaveBeenCalledWith(
      expect.objectContaining({ id: routine.id }),
      'deleted',
    );
    expect(slack.updateMessage).toHaveBeenCalledWith(
      CARD.channel_id,
      CARD.ts,
      '🗑️ *Build alerts* was deleted by <@U0DANA>.',
      expect.any(Array),
    );
  });
});

describe('deleting a routine', () => {
  it('deletes its other webhooks and the routine when one cannot be deleted', async () => {
    const { routine, webhooks } = await approved(['Builds', 'Deploys']);
    const [builds, deploys] = webhooks;
    if (!builds || !deploys) throw new Error('no webhooks');
    const remove = secrets.remove.bind(secrets);
    vi.spyOn(secrets, 'remove').mockImplementation((ref) =>
      builds.secretRefs.includes(ref) ? Promise.reject(new Error('disk full')) : remove(ref),
    );

    await expect(deleteRoutine(routine, { eventSource: routine.id })).resolves.toEqual({
      deleted: ['Deploys'],
      alreadyGone: 0,
    });

    expect(store.input(deploys.id)?.state).toBe('deleted');
    expect(await loadTrigger(routine.id)).toBeNull();
    expect(logger.error).toHaveBeenCalled();
    expect(scheduler.announceTriggerChange).toHaveBeenCalledWith(routine, 'deleted');
  });
});

describe('after an edit', () => {
  it('deletes the Slack-made webhooks the routine no longer names, and keeps operator-made ones', async () => {
    const { routine: before, webhooks } = await approved(['Builds', 'Deploys']);
    const operatorMade = await operatorInput(before.id);
    before.conditions.push({ type: 'incoming_event', input_id: operatorMade.id });
    const after: Trigger = { ...before, conditions: before.conditions.slice(0, 1) };

    await expect(deleteDroppedWebhooks(before, after)).resolves.toEqual(['Deploys']);

    expect(store.input(webhooks[0]?.id ?? '')?.state).toBe('enabled');
    expect(store.input(webhooks[1]?.id ?? '')?.state).toBe('deleted');
    expect(store.input(operatorMade.id)?.state).toBe('enabled');
  });
});

describe("retiring a routine's card", () => {
  it('does nothing without a card, and logs a failed rewrite', async () => {
    const { routine } = await approved(['Builds'], { review_card: undefined });
    await retireRoutineCard(routine);
    expect(slack.updateMessage).not.toHaveBeenCalled();

    slack.updateMessage.mockRejectedValueOnce(new Error('message_not_found'));
    await retireRoutineCard({ ...routine, review_card: CARD });

    expect(slack.updateMessage).toHaveBeenCalledWith(
      CARD.channel_id,
      CARD.ts,
      '🗑️ *Build alerts* was deleted.',
      expect.any(Array),
    );
    expect(logger.warn).toHaveBeenCalled();
  });
});
