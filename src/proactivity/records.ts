// SPDX-License-Identifier: AGPL-3.0-or-later
import { z } from 'zod';
import type { GitHubClient } from '../connectors/github/client.js';
import { logger } from '../system/logger.js';

const MAX_REFERENCES = 5;
const LINEAR_ENDPOINT = 'https://api.linear.app/graphql';
const REFERENCE =
  /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)|\b([A-Z][A-Z0-9]{1,9}-\d+)\b/g;

export interface RecordFact {
  ref: string;
  kind: 'pull_request' | 'linear_issue';
  state: string;
  at: string | null;
}

export type RecordLookup = (texts: string[], signal: AbortSignal) => Promise<RecordFact[]>;

type RecordReference =
  | { kind: 'pull_request'; ref: string; repo: string; number: number }
  | { kind: 'linear_issue'; ref: string };

const LinearTeams = z.object({
  data: z.object({ teams: z.object({ nodes: z.array(z.object({ key: z.string() })) }) }),
});

const LinearIssues = z.object({
  data: z
    .record(
      z.string(),
      z
        .object({
          identifier: z.string(),
          state: z.object({ name: z.string(), type: z.string() }),
          completedAt: z.string().nullable(),
          canceledAt: z.string().nullable(),
        })
        .nullable(),
    )
    .nullable(),
});

export function recordReferences(
  text: string,
  enabled: { github: boolean; linearTeams: ReadonlySet<string> },
): RecordReference[] {
  const references = new Map<string, RecordReference>();
  for (const match of text.matchAll(REFERENCE)) {
    const [, repo, number, key] = match;
    if (repo && number && enabled.github) {
      const ref = `${repo}#${number}`;
      references.set(ref, { kind: 'pull_request', ref, repo, number: Number(number) });
    } else if (key && enabled.linearTeams.has(key.slice(0, key.lastIndexOf('-')))) {
      references.set(key, { kind: 'linear_issue', ref: key });
    }
    if (references.size === MAX_REFERENCES) break;
  }
  return [...references.values()];
}

async function pullRequestFacts(
  github: Pick<GitHubClient, 'getPRLifecycle'>,
  references: Extract<RecordReference, { kind: 'pull_request' }>[],
  signal: AbortSignal,
): Promise<RecordFact[]> {
  const facts: RecordFact[] = [];
  for (const { ref, repo, number } of references) {
    try {
      const { state, at } = await github.getPRLifecycle(repo, number, signal);
      facts.push({ ref, kind: 'pull_request', state, at });
    } catch (error) {
      signal.throwIfAborted();
      logger.warn('initiative', `Pull request ${ref} state unavailable`, error);
    }
  }
  return facts;
}

async function linearRequest(apiKey: string, body: object, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(LINEAR_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: apiKey },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) throw new Error(`Linear responded ${response.status}`);
  return response.json();
}

async function linearFacts(
  apiKey: string,
  references: Extract<RecordReference, { kind: 'linear_issue' }>[],
  signal: AbortSignal,
): Promise<RecordFact[]> {
  const variables = Object.fromEntries(references.map(({ ref }, i) => [`k${i}`, ref]));
  const query = `query(${references.map((_, i) => `$k${i}: String!`).join(', ')}) {
    ${references.map((_, i) => `r${i}: issue(id: $k${i}) { identifier state { name type } completedAt canceledAt }`).join('\n')}
  }`;
  try {
    // A missing issue comes back as a null alias plus an error, so partial data is expected.
    const { data } = LinearIssues.parse(await linearRequest(apiKey, { query, variables }, signal));
    return Object.values(data ?? {}).flatMap((issue) =>
      issue
        ? [
            {
              ref: issue.identifier,
              kind: 'linear_issue' as const,
              state: `${issue.state.name} (${issue.state.type})`,
              at: issue.completedAt ?? issue.canceledAt,
            },
          ]
        : [],
    );
  } catch (error) {
    signal.throwIfAborted();
    logger.warn('initiative', 'Linear issue states unavailable', error);
    return [];
  }
}

export function createRecordLookup(config: {
  github: Pick<GitHubClient, 'getPRLifecycle'> | null;
  linearApiKey?: string;
}): RecordLookup | undefined {
  const { github, linearApiKey } = config;
  if (!github && !linearApiKey) return undefined;
  // Only real team prefixes count as issue keys: Sentry short IDs such as REVEAL-BOT-123 look the same.
  let teams: Promise<ReadonlySet<string>> | undefined;
  const linearTeams = (apiKey: string) =>
    (teams ??= linearRequest(
      apiKey,
      { query: '{ teams(first: 250) { nodes { key } } }' },
      AbortSignal.timeout(10_000),
    )
      .then((body) => new Set(LinearTeams.parse(body).data.teams.nodes.map((t) => t.key)))
      .catch((error: unknown) => {
        teams = undefined;
        logger.warn('initiative', 'Linear teams unavailable', error);
        return new Set<string>();
      }));
  return async (texts, signal) => {
    const enabled = {
      github: github !== null,
      linearTeams: linearApiKey ? await linearTeams(linearApiKey) : new Set<string>(),
    };
    const references = recordReferences(texts.join('\n'), enabled);
    const pullRequests = references.filter((r) => r.kind === 'pull_request');
    const issues = references.filter((r) => r.kind === 'linear_issue');
    const facts: RecordFact[] = [];
    if (github && pullRequests.length)
      facts.push(...(await pullRequestFacts(github, pullRequests, signal)));
    if (linearApiKey && issues.length)
      facts.push(...(await linearFacts(linearApiKey, issues, signal)));
    return facts;
  };
}
