/**
 * Title Generator
 *
 * Generates a concise, AI-authored title for a task from its initial Slack
 * thread. Single Haiku call via the Claude Agent SDK with structured JSON
 * output. Returns null on any failure (logged, not thrown) — caller treats
 * absence of a title as a benign fallback to channel_name.
 */

import { query } from '@anthropic-ai/claude-agent-sdk';
import { z, toJSONSchema } from 'zod';
import type { SlackThread } from '../types/index.js';
import type { Task } from './task.js';
import {
  messageBody,
  shouldRedact,
  REDACTION_PLACEHOLDER,
} from '../connectors/slack/message-body.js';
import { logger } from '../system/logger.js';

const TitleSchema = z.object({
  title: z.string(),
});
const rawTitleSchema = toJSONSchema(TitleSchema) as Record<string, unknown>;
// Strip JSON Schema dialect URL — some SDK validators reject it.
const titleJsonSchema = rawTitleSchema;
delete titleJsonSchema.$schema;

const SYSTEM_PROMPT = `You generate a concise title for a task based on the initial conversation that started it.

Rules:
- Maximum 60 characters
- Free-form style (imperative, noun phrase, question — whatever fits)
- No quotes, no trailing punctuation
- Letters, digits, spaces and simple punctuation only; spell out any symbol (2+2 → 2 plus 2, 50% → 50 percent, C# → C sharp)
- Match the conversation's primary language
- Capture the actual subject, not generic phrases

Respond with JSON only.`;

/**
 * Render the thread as a transcript for the title generator. Per-message redaction matches what the agent sees in knowledge.log — parity comes from sharing `messageBody`, which applies the same redaction policy and the same body rendering as ingestion, rather than from this file re-deriving either.
 */
function buildTranscript(thread: SlackThread): { transcript: string; hasUsableContent: boolean } {
  const lines: string[] = [];
  let hasUsableContent = false;

  for (const msg of thread.messages) {
    const redacted = shouldRedact(msg, thread);
    const body = messageBody(msg, thread);
    const author = redacted ? 'external' : msg.user.realName;
    lines.push(`[${author}]: ${body}`);
    if (!redacted && body.trim() !== '' && body !== REDACTION_PLACEHOLDER) {
      hasUsableContent = true;
    }
  }

  return { transcript: lines.join('\n'), hasUsableContent };
}

// Slack's agents.sessions.rename rejects other symbols (e.g. : / # @ * $) with invalid_name.
const RENAME_UNSAFE = /[^\p{L}\p{M}\p{N}\s.,'"&|_!=?()\-–—‘’“”…«»]/gu;

function cleanTitle(raw: string): string | null {
  let t = raw.trim();
  if (!t) return null;
  // Strip surrounding matching quotes (single, double, or smart)
  const quotePairs: Array<[string, string]> = [
    ['"', '"'],
    ["'", "'"],
    ['“', '”'],
    ['‘', '’'],
  ];
  for (const [open, close] of quotePairs) {
    if (t.startsWith(open) && t.endsWith(close) && t.length >= 2) {
      t = t.slice(1, -1).trim();
      break;
    }
  }
  t = t.replace(RENAME_UNSAFE, ' ').replace(/\s+/g, ' ').trim();
  // Strip trailing punctuation
  t = t.replace(/[.!?…]+$/u, '').trim();
  if (!t) return null;
  if (t.length > 60) t = t.slice(0, 60).trim();
  return t || null;
}

/**
 * Generate a title for a task from its initial Slack thread.
 * Returns null on any failure (network error, malformed output, empty result,
 * fully-redacted input).
 */
export async function generateTaskTitle(thread: SlackThread): Promise<string | null> {
  try {
    const { transcript, hasUsableContent } = buildTranscript(thread);
    if (!hasUsableContent) {
      return null;
    }

    let result: z.infer<typeof TitleSchema> | null = null;

    const prompt = `Generate a concise title for the following conversation.

${transcript}

Respond with JSON only.`;

    for await (const event of query({
      prompt,
      options: {
        model: 'haiku',
        systemPrompt: SYSTEM_PROMPT,
        executable: 'node',
        env: {
          NODE_ENV: process.env.NODE_ENV || 'development',
          ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
          // Forward CA-trust to the spawned CLI (TLS-intercepting proxy); no-op when unset.
          ...(process.env.NODE_USE_SYSTEM_CA
            ? { NODE_USE_SYSTEM_CA: process.env.NODE_USE_SYSTEM_CA }
            : {}),
          ...(process.env.NODE_EXTRA_CA_CERTS
            ? { NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS }
            : {}),
          PATH: process.env.PATH,
        },
        tools: [],
        maxTurns: 2,
        outputFormat: {
          type: 'json_schema',
          schema: titleJsonSchema,
        },
      },
    })) {
      if (event.type !== 'result') continue;
      if (event.subtype === 'success') {
        const parsed = TitleSchema.safeParse(event.structured_output);
        if (parsed.success) {
          result = parsed.data;
        } else {
          logger.warn('title-generator', `schema validation failed: ${parsed.error.message}`);
        }
      } else {
        logger.warn('title-generator', `haiku call failed: ${event.subtype}`);
      }
    }

    if (!result) return null;
    return cleanTitle(result.title);
  } catch (err) {
    logger.warn('title-generator', `unexpected failure: ${err}`);
    return null;
  }
}

/**
 * Fire-and-forget title generation + Slack sync.
 *
 * Generates a Haiku-authored title for the task and persists it on metadata.
 * For DM-originated tasks, also pushes the title to Slack via
 * `agents.sessions.rename` so the bot's DM list shows a meaningful name.
 *
 * Errors are swallowed by the called helpers — title is best-effort.
 */
export async function generateTitleAndSync(task: Task, thread: SlackThread): Promise<void> {
  const title = await generateTaskTitle(thread);
  if (!title) return;

  task.metadata.title = title;
  task.debouncedSave();
  logger.system(`Task ${task.taskId} title set: "${title}"`);

  if (thread.channel.id.startsWith('D')) {
    await task.sendSlackTitle(thread.channel.id, thread.threadId);
  }
}
