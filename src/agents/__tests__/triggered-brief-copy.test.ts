// SPDX-License-Identifier: AGPL-3.0-or-later
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setInputServices } from '../../incoming/access.js';
import { vaultInputSecrets } from '../../incoming/secrets.js';
import { IncomingStore } from '../../incoming/store.js';
import type { Input } from '../../incoming/types.js';
import { AGENT_PROMPTS } from '../prompts.js';
import { eventStartLine, triggeredBriefCopy } from '../spawn.js';

it('keeps the event file and the delivery line of a brief with a long prompt', () => {
  const eventFile = AGENT_PROMPTS.incomingEvent('/sessions/task-1/shared/incoming-event.json');
  const delivery = "Your first post_to_user opens this task's own thread in #notes.";
  const brief = AGENT_PROMPTS.triggered(
    `${'Summarise the meeting. '.repeat(600)}\n\n${eventFile}\n\n${delivery}`,
    'an incoming event',
  );

  const copy = triggeredBriefCopy(brief);

  expect(copy.length).toBeLessThan(8100);
  expect(copy).toContain(eventFile);
  expect(copy).toContain(delivery);
  expect(copy.startsWith(brief.slice(0, 200))).toBe(true);
  expect(triggeredBriefCopy('short')).toBe('short');
});

describe('the input an event came from', () => {
  const INPUT_ID = 'inp-AAAAAAAAAAAAAAAAAAAAAA';
  const input = (purpose: string): Input => ({
    id: INPUT_ID,
    state: 'enabled',
    auth: 'bearer',
    secretRefs: [],
    filter: [],
    routines: ['trg-1'],
    revision: 1,
    owner: null,
    purpose,
  });
  let root: string;
  let store: IncomingStore;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'archie-event-start-'));
    store = new IncomingStore(join(root, 'state.sqlite'));
    setInputServices({ store, secrets: vaultInputSecrets(join(root, 'secrets')) });
  });
  afterEach(() => {
    setInputServices(null);
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('is named by its purpose in quotes and its id, or by its id when it has no purpose', () => {
    expect(AGENT_PROMPTS.incomingEventSource(INPUT_ID, 'Build finished')).toBe(
      `an incoming event from input “Build finished” (${INPUT_ID})`,
    );
    expect(AGENT_PROMPTS.incomingEventSource(INPUT_ID, '')).toBe(
      `an incoming event from input ${INPUT_ID}`,
    );
    expect(AGENT_PROMPTS.incomingEventSource(INPUT_ID, 'A” then “B')).toBe(
      `an incoming event from input “A" then "B” (${INPUT_ID})`,
    );
  });

  it('is named the same way in the context of the Task it started', () => {
    store.insertInput(input('Build finished'), Date.now());
    expect(eventStartLine(INPUT_ID, 'trg-1')).toBe(
      `This task was started by an incoming event from input “Build finished” (${INPUT_ID}) for trigger trg-1. Its instruction:`,
    );

    store.insertInput({ ...input(''), id: 'inp-BBBBBBBBBBBBBBBBBBBBBB' }, Date.now());
    expect(eventStartLine('inp-BBBBBBBBBBBBBBBBBBBBBB', 'trg-1')).toContain(
      'by an incoming event from input inp-BBBBBBBBBBBBBBBBBBBBBB for trigger trg-1.',
    );

    setInputServices(null);
    expect(eventStartLine(INPUT_ID, 'trg-1')).toContain(
      `by an incoming event from input ${INPUT_ID} for trigger trg-1.`,
    );
  });
});
