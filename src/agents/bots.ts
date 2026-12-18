/**
 * Bot definitions — `bots/<key>.md` in the plugins repo.
 *
 * A task belongs to one bot. The master bot has no file: it is the PM's core prompt as is. Every
 * other bot extends or replaces that prompt with its file's body. Files are read on every call,
 * like `pm.md`, so a resumed task sees the current definition.
 */

import { existsSync, readFileSync, readdirSync } from 'fs';
import { basename, join } from 'path';
import matter from 'gray-matter';
import { z } from 'zod';
import type { TaskMetadata } from '../types/task.js';
import { PLUGINS_DIR } from '../system/workdir.js';
import { logger } from '../system/logger.js';

export const MASTER_BOT_KEY = 'master';

const BOT_KEY_PATTERN = /^[a-z][a-z0-9-]*$/;

const botFrontmatterSchema = z.object({
  name: z.string().trim().min(1),
  description: z.string().trim().min(1),
  icon: z.string().optional(),
  prompt: z.enum(['extend', 'replace']).default('extend'),
});

export interface BotDefinition {
  key: string;
  name: string;
  description: string;
  icon?: string;
  prompt: 'extend' | 'replace';
  body: string;
}

/** Thrown by `Task.create` for a bot key with no valid definition. */
export class UnknownBotError extends Error {
  constructor(readonly key: string) {
    super(`Unknown bot "${key}"`);
  }
}

// Bot files are re-read on every spawn; an unchanged problem is reported once per process.
const reportedWarnings = new Set<string>();

function warnOnce(message: string): void {
  if (reportedWarnings.has(message)) return;
  reportedWarnings.add(message);
  logger.warn('bots', message);
}

function readBotFile(path: string): BotDefinition | undefined {
  const file = `bots/${basename(path)}`;
  const key = basename(path, '.md');
  if (!BOT_KEY_PATTERN.test(key)) {
    warnOnce(`${file}: key "${key}" must match ${BOT_KEY_PATTERN} — skipping it`);
    return undefined;
  }
  if (key === MASTER_BOT_KEY) {
    warnOnce(`${file}: "${MASTER_BOT_KEY}" is the built-in bot and has no file — skipping it`);
    return undefined;
  }

  let data: unknown;
  let content: string;
  try {
    const parsed = matter(readFileSync(path, 'utf-8'));
    data = parsed.data;
    content = parsed.content;
  } catch (error) {
    warnOnce(`${file}: could not be read or parsed (${String(error)}) — skipping it`);
    return undefined;
  }

  const frontmatter = botFrontmatterSchema.safeParse(data);
  if (!frontmatter.success) {
    const issue = frontmatter.error.issues[0];
    const field = issue?.path.join('.') || 'frontmatter';
    warnOnce(`${file}: invalid ${field} (${issue?.message ?? 'unknown error'}) — skipping it`);
    return undefined;
  }
  const body = content.trim();
  if (!body) {
    warnOnce(`${file}: body is empty — skipping it`);
    return undefined;
  }

  const { name, description, icon, prompt } = frontmatter.data;
  return { key, name, description, ...(icon ? { icon } : {}), prompt, body };
}

/** Every valid bot in the plugins repo, by key. No `bots/` directory means no bots. */
export function loadBots(): Map<string, BotDefinition> {
  const bots = new Map<string, BotDefinition>();
  const dir = join(PLUGINS_DIR, 'bots');
  if (!existsSync(dir)) return bots;

  const files = readdirSync(dir)
    .filter((entry) => entry.endsWith('.md'))
    .sort();
  const fileByName = new Map<string, string>();
  for (const entry of files) {
    const bot = readBotFile(join(dir, entry));
    if (!bot) continue;
    const kept = fileByName.get(bot.name.toLowerCase());
    if (kept) {
      warnOnce(`bots/${entry}: name "${bot.name}" is already used by bots/${kept} — skipping it`);
      continue;
    }
    fileByName.set(bot.name.toLowerCase(), entry);
    bots.set(bot.key, bot);
  }
  return bots;
}

export function findBot(key: string): BotDefinition | undefined {
  return loadBots().get(key);
}

/** Whether a new task may be created for `key`: master, or a bot with a valid definition. */
export function isKnownBot(key: string): boolean {
  return key === MASTER_BOT_KEY || findBot(key) !== undefined;
}

/** The bot a stored record belongs to. A record made before bots existed has none and is master's. */
export function botKeyOf(key: string | null | undefined): string {
  return key ?? MASTER_BOT_KEY;
}

/** The bot a task belongs to. */
export function taskBotKey(metadata: Pick<TaskMetadata, 'bot'>): string {
  return botKeyOf(metadata.bot);
}

/** The PM's base system prompt for a task's bot, given the core prompt. */
export function applyBotPrompt(corePrompt: string, botKey: string): string {
  if (botKey === MASTER_BOT_KEY) return corePrompt;
  const bot = findBot(botKey);
  if (!bot) {
    logger.warn('bots', `Task bot "${botKey}" has no valid definition — using the core prompt`);
    return corePrompt;
  }
  if (bot.prompt === 'replace') return bot.body;
  return `${corePrompt}\n\n# Bot: ${bot.name}\n\n${bot.body}`;
}
