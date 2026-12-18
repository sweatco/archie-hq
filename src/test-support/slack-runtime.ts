import { WebClient } from '@slack/web-api';
import {
  createSlackCaches,
  type SlackIdentity,
  type SlackRuntime,
} from '../connectors/slack/runtime.js';

/** A Slack app's runtime for tests. Its identity is unknown unless given; its client sends nothing until a test stubs it. */
export function fakeSlackRuntime(
  key = 'master',
  {
    identity = {},
    dryRun = false,
    client = new WebClient(`xoxb-${key}`),
  }: { identity?: Partial<SlackIdentity>; dryRun?: boolean; client?: WebClient } = {},
): SlackRuntime {
  return {
    key,
    client,
    identity: { botUserId: null, botId: null, teamId: null, workspaceUrl: null, ...identity },
    dryRun,
    caches: createSlackCaches(),
  };
}
