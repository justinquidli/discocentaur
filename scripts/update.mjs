#!/usr/bin/env node
// Update this bot to the newest release (a vX.Y.Z tag), safely.
//   npm run update               install the newest release, then restart the bot yourself
//   npm run update -- --check    only say whether a newer release exists
//   npm run update -- --rollback undo the last update, then restart the bot
// See self-update.js for what it checks. Exit codes: self-update.js EXIT.
// Shared byte-for-byte between TeleCentaur and DiscoCentaur.
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runUpdate, rollbackUpdate } from '../self-update.js';

const dir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));
const out = args.has('--rollback') ? await rollbackUpdate({ dir }) : await runUpdate({ dir, checkOnly: args.has('--check') });
console.log(args.has('--json') ? JSON.stringify(out) : out.message);
process.exit(out.code);
