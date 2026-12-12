// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The deployment flag for the home, on its own so that a module the agent spawn reads can ask without importing `Task` through `home.ts`.
 */

/** Deployment flag, off by default: set ARCHIE_HOME=true to route stream requests to a home. With it off, stream messages route as before and any home left on disk is inert. */
export function isHomeEnabled(): boolean {
  return process.env.ARCHIE_HOME === 'true';
}
