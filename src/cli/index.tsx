#!/usr/bin/env node
import React from 'react';
import { render } from 'ink';
import { App } from './App.js';
import { logger } from '../system/logger.js';

// Simple arg parsing — future: add --url, --task flags
const args = process.argv.slice(2);

if (args.includes('--help') || args.includes('-h')) {
  logger.plain(`
Archie CLI — interactive TUI for the Archie agent system

Usage: npm run cli [options]

Options:
  --help, -h    Show this help message
  --bot <key>   Create new tasks for this bot (default: master)

Environment:
  ARCHIE_URL    Server URL (default: http://localhost:3000)

Controls:
  arrows        Navigate task list
  enter         Open task
  n             New task
  tab           Toggle message input (in task view)
  esc           Go back
  q             Quit
`);
  process.exit(0);
}

const botFlag = args.indexOf('--bot');
const bot = botFlag === -1 ? undefined : args[botFlag + 1];
if (botFlag !== -1 && !bot) {
  logger.plain('--bot needs a bot key');
  process.exit(1);
}

// Use alternate screen buffer for clean fullscreen TUI
process.stdout.write('\x1b[?1049h');
process.stdout.write('\x1b[H');

const instance = render(<App bot={bot} />, { exitOnCtrlC: true });

instance
  .waitUntilExit()
  .then(() => {
    // Restore original screen buffer on exit
    process.stdout.write('\x1b[?1049l');
  })
  .catch((error: unknown) => {
    process.stdout.write('\x1b[?1049l');
    logger.error('cli', 'Terminal session failed', error);
    process.exitCode = 1;
  });
