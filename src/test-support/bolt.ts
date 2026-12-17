// SPDX-License-Identifier: AGPL-3.0-or-later
import { vi } from 'vitest';
import { expectDefined } from './assertions.js';

export type WindowValues = Record<
  string,
  Record<string, { value?: string | null; selected_options?: unknown[] }>
>;
export interface ClickBody {
  user: { id: string };
  channel: { id: string };
  message: { ts: string; thread_ts?: string };
  trigger_id: string;
}
type Click = { ack: () => Promise<void>; action: { value?: string }; body: ClickBody };
type Submission = {
  ack: (response?: unknown) => Promise<void>;
  body: { user: { id: string } };
  view: { private_metadata: string; state: { values: WindowValues } };
};

/** A Bolt app that keeps the handlers registered on it, with a click and a window submission to drive them. */
export function fakeBoltApp() {
  const actions = new Map<string, (click: Click) => Promise<unknown>>();
  const views = new Map<string, (submission: Submission) => Promise<unknown>>();
  return {
    actions,
    views,
    app: {
      action: (id: string, handler: (click: Click) => Promise<unknown>) => actions.set(id, handler),
      view: (id: string, handler: (submission: Submission) => Promise<unknown>) =>
        views.set(id, handler),
    },
    /** Clicks a button and gives back the `ack` its handler was handed. */
    async click(actionId: string, value: string | undefined, body: ClickBody) {
      const ack = vi.fn().mockResolvedValue(undefined);
      await expectDefined(actions.get(actionId))({ ack, action: { value }, body });
      return ack;
    },
    /** Submits a window as U_CLICKER and gives back the `ack` its handler was handed. */
    async submit(callbackId: string, privateMetadata: unknown, values: WindowValues) {
      const ack = vi.fn().mockResolvedValue(undefined);
      await expectDefined(views.get(callbackId))({
        ack,
        body: { user: { id: 'U_CLICKER' } },
        view: { private_metadata: JSON.stringify(privateMetadata), state: { values } },
      });
      return ack;
    },
  };
}
