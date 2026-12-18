/**
 * Bot definitions — `bots/<key>.md` in the plugins repository — and the prompt each one gives the
 * PM. Invalid files are skipped with a warning naming the file and the field.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { writeFileSync, rmSync, mkdirSync } from 'fs';
import { join } from 'path';

const { PLUGINS_DIR, TEST_ROOT } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = mkdtempSync(join(tmpdir(), 'archie-bots-test-'));
  return { TEST_ROOT: root, PLUGINS_DIR: join(root, 'plugins') };
});

vi.mock('../../system/workdir.js', () => ({ PLUGINS_DIR }));

vi.mock('../../system/logger.js', () => ({
  logger: { warn: vi.fn(), system: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() },
}));

import { logger } from '../../system/logger.js';
import { MASTER_BOT_KEY, applyBotPrompt, findBot, loadBots, taskBotKey } from '../bots.js';

const BOTS_DIR = join(PLUGINS_DIR, 'bots');

function writeBot(file: string, contents: string): void {
  mkdirSync(BOTS_DIR, { recursive: true });
  writeFileSync(join(BOTS_DIR, file), contents);
}

function warnings(): string[] {
  return vi.mocked(logger.warn).mock.calls.map((call) => String(call[1]));
}

beforeEach(() => {
  vi.mocked(logger.warn).mockClear();
  rmSync(PLUGINS_DIR, { recursive: true, force: true });
  mkdirSync(PLUGINS_DIR, { recursive: true });
});

afterAll(() => {
  rmSync(TEST_ROOT, { recursive: true, force: true });
});

describe('bot files', () => {
  it('loads a valid file, keyed by its basename, with prompt defaulting to extend', () => {
    writeBot(
      'engineering.md',
      '---\nname: Engineering\ndescription: Code questions.\nicon: ":gear:"\n---\n\nRead the code.\n',
    );

    expect(findBot('engineering')).toEqual({
      key: 'engineering',
      name: 'Engineering',
      description: 'Code questions.',
      icon: ':gear:',
      prompt: 'extend',
      body: 'Read the code.',
    });
    expect(warnings()).toEqual([]);
  });

  it.each([
    ['no-name.md', '---\ndescription: D\n---\nBody', 'name'],
    ['blank-name.md', '---\nname: "  "\ndescription: D\n---\nBody', 'name'],
    ['no-description.md', '---\nname: N1\n---\nBody', 'description'],
    ['bad-icon.md', '---\nname: N2\ndescription: D\nicon: 3\n---\nBody', 'icon'],
    ['bad-prompt.md', '---\nname: N3\ndescription: D\nprompt: merge\n---\nBody', 'prompt'],
  ])('skips %s with a warning naming the field', (file, contents, field) => {
    writeBot(file, contents);

    expect(loadBots().size).toBe(0);
    expect(warnings()).toEqual([expect.stringMatching(new RegExp(`bots/${file}.*${field}`))]);
  });

  it('skips a file whose key is not a valid bot key', () => {
    writeBot('Sales_Team.md', '---\nname: Sales\ndescription: D\n---\nBody');

    expect(loadBots().size).toBe(0);
    expect(warnings()).toEqual([expect.stringContaining('bots/Sales_Team.md')]);
  });

  it('skips a file with an empty body', () => {
    writeBot('empty-body.md', '---\nname: Empty\ndescription: D\n---\n\n  \n');

    expect(loadBots().size).toBe(0);
    expect(warnings()).toEqual([expect.stringMatching(/bots\/empty-body\.md.*body/)]);
  });

  it('skips bots/master.md, the reserved built-in key', () => {
    writeBot('master.md', '---\nname: Master\ndescription: D\n---\nBody');

    expect(loadBots().size).toBe(0);
    expect(warnings()).toEqual([expect.stringContaining('bots/master.md')]);
  });

  it('keeps the first file by name order when two share a name, warning with both files', () => {
    writeBot('beta.md', '---\nname: support\ndescription: D\n---\nSecond');
    writeBot('alpha.md', '---\nname: Support\ndescription: D\n---\nFirst');

    const bots = loadBots();

    expect([...bots.keys()]).toEqual(['alpha']);
    expect(warnings()).toEqual([expect.stringMatching(/bots\/beta\.md.*bots\/alpha\.md/)]);
  });

  it('reports an unchanged problem once, not on every read', () => {
    writeBot('repeat.md', '---\ndescription: D\n---\nBody');

    loadBots();
    loadBots();

    expect(warnings()).toHaveLength(1);
  });

  it('has no bots and no warning without a bots directory', () => {
    expect(loadBots().size).toBe(0);
    expect(warnings()).toEqual([]);
  });

  it('re-reads the files, so an edit lands without a restart', () => {
    writeBot('ops.md', '---\nname: Ops\ndescription: D\n---\nOld');
    expect(findBot('ops')?.body).toBe('Old');

    writeBot('ops.md', '---\nname: Ops\ndescription: D\n---\nNew');
    expect(findBot('ops')?.body).toBe('New');
  });
});

describe('taskBotKey', () => {
  it('is master for a task created before bots existed', () => {
    expect(taskBotKey({})).toBe(MASTER_BOT_KEY);
  });

  it('is the recorded bot otherwise', () => {
    expect(taskBotKey({ bot: 'engineering' })).toBe('engineering');
  });
});

describe('applyBotPrompt', () => {
  it('leaves the core prompt as is for master', () => {
    expect(applyBotPrompt('CORE', MASTER_BOT_KEY)).toBe('CORE');
  });

  it('appends the body under the bot name for extend', () => {
    writeBot('sales.md', '---\nname: Sales\ndescription: D\n---\n\nTalk about deals.\n');

    expect(applyBotPrompt('CORE', 'sales')).toBe('CORE\n\n# Bot: Sales\n\nTalk about deals.');
  });

  it('uses the body alone for replace', () => {
    writeBot('eng.md', '---\nname: Eng\ndescription: D\nprompt: replace\n---\n\nOnly this.\n');

    expect(applyBotPrompt('CORE', 'eng')).toBe('Only this.');
  });

  it('warns and falls back to the core prompt when the bot has no valid definition', () => {
    expect(applyBotPrompt('CORE', 'gone')).toBe('CORE');
    expect(warnings()).toEqual([expect.stringContaining('"gone"')]);
  });
});
