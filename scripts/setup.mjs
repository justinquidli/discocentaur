#!/usr/bin/env node
// npm run setup: gets a new DiscoCentaur running with as few steps as possible.
//
// The only thing it can't do for you is create the Discord bot (Discord has no
// API for that). Everything else is checked or filled in here: the bot's
// privileged intents, your Discord user ID, your AI key, the encryption key,
// the invite link with the right permissions, and the bot's home server.
//
// Keys go into .env on this machine only. Nothing is sent anywhere except to
// the service each key belongs to (Discord, your AI provider, Quidli Connect),
// to check it.
//
// Already running the bot? Setup reads your .env first: pressing Enter keeps
// each value, a value you already have is never changed without you seeing it
// in the list of changes and saying yes, and everything else in the file
// (comments, other settings) stays as it is. The old file is kept as a backup.

import { createInterface } from 'node:readline/promises';
import { existsSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { CHAINS, findChain, gasNote } from '../default-chain.js';
import {
  CHECK_MODEL, checkAnthropic as checkAnthropicKey, checkOpenAICompatible, checkGemini, DEFAULT_NOUS_MODEL, checkNous,
  checkProvider, MIN_SOL_LAMPORTS, checkConnect, chainChoices,
} from '../key-checks.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENV_PATH = join(ROOT, '.env');
const EXAMPLE_PATH = join(ROOT, '.env.example');
const DISCORD_API = 'https://discord.com/api/v10';

// ─── Pure helpers (tested) ────────────────────────────────────────────────────

// Application flags for privileged intents. Unverified apps use the _LIMITED
// flags, which are also the only ones an app can set on itself.
export const INTENTS = [
  { name: 'Message Content', full: 1 << 18, limited: 1 << 19 },
  { name: 'Server Members', full: 1 << 14, limited: 1 << 15 },
  { name: 'Presence', full: 1 << 12, limited: 1 << 13 },
];
export function missingIntents(flags) {
  return INTENTS.filter((i) => !(flags & i.full) && !(flags & i.limited));
}

// View Channels, Send Messages, Manage Messages (deletes a key someone posts in
// a channel), Read Message History. The same list as README, step 1.
export const BOT_PERMISSIONS = (1n << 10n) | (1n << 11n) | (1n << 13n) | (1n << 16n);
export function inviteUrl(appId) {
  return `https://discord.com/oauth2/authorize?client_id=${appId}&scope=bot&permissions=${BOT_PERMISSIONS}`;
}

// Optional keys the bot picks up from the environment if they're there.
export const SHELL_KEYS = ['BANKR_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'NOUS_API_KEY', 'BRAVE_SEARCH_API_KEY'];

export const looksUnset = (v) => !v || /^your_.*_here$/.test(String(v).trim());

const LINE_RE = /^\s*(?:export\s+)?([A-Za-z0-9_]+)\s*=\s*(.*)$/;
const unquote = (v) => v.trim().replace(/^(['"])(.*)\1$/, '$2');

export function parseEnv(text) {
  const out = new Map();
  for (const line of String(text ?? '').split('\n')) {
    const m = line.match(LINE_RE);
    if (m && !out.has(m[1])) out.set(m[1], unquote(m[2]));
  }
  return out;
}

const SECRET_KEYS = new Set(['DISCORD_TOKEN', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'NOUS_API_KEY', 'QUIDLI_API_KEY', 'MASTER_ENCRYPTION_KEY']);
const mask = (k, v) => (SECRET_KEYS.has(k) && v ? `…${String(v).slice(-4)}` : v);

/** Values in `values` that would replace a different value already set in `existing`. */
export function changedValues(values, existing) {
  return Object.entries(values)
    .filter(([k, v]) => v !== undefined && v !== '' && !looksUnset(existing.get(k)) && existing.get(k) !== v)
    .map(([k, v]) => ({ key: k, from: mask(k, existing.get(k)), to: mask(k, v) }));
}

/**
 * Writes `values` into an existing .env text in place: a key's first line gets
 * the new value, keys not in the file go at the end. Every other line, comments
 * included, is kept. Placeholders copied from .env.example ("your_..._here")
 * are emptied so they're never mistaken for a key.
 */
export function updateEnvText(text, values) {
  const lines = String(text ?? '').split('\n');
  const done = new Set();
  const out = lines.map((line) => {
    const m = line.match(LINE_RE);
    if (!m) return line;
    const [, k, raw] = m;
    if (!done.has(k) && values[k] !== undefined && values[k] !== '') {
      done.add(k);
      return `${k}=${values[k]}`;
    }
    return /^your_.*_here$/.test(unquote(raw)) ? `${k}=` : line;
  });
  const added = Object.entries(values).filter(([k, v]) => !done.has(k) && v !== undefined && v !== '');
  if (added.length) {
    while (out.length && out.at(-1) === '') out.pop();
    out.push('', '# Added by `npm run setup`');
    for (const [k, v] of added) out.push(`${k}=${v}`);
  }
  if (out.at(-1) !== '') out.push('');
  return out.join('\n');
}

// ─── Checks against each service ──────────────────────────────────────────────

export async function checkDiscord(token, fetchImpl = fetch) {
  const res = await fetchImpl(`${DISCORD_API}/applications/@me`, { headers: { authorization: `Bot ${token}` } });
  if (res.status === 401) return { ok: false, why: 'Discord rejected this token. Copy it again from the Bot page (Reset Token).' };
  if (!res.ok) return { ok: false, why: `Discord answered ${res.status}. Try again in a minute.` };
  const app = await res.json();
  const ownerId = app.team?.owner_user_id ?? app.owner?.id ?? null;
  return { ok: true, appId: app.id, name: app.name, ownerId, flags: Number(app.flags ?? 0) };
}

/** Turns on the privileged intents the bot needs. Returns the ones still missing. */
export async function enableIntents(token, flags, fetchImpl = fetch) {
  const missing = missingIntents(flags);
  if (!missing.length) return [];
  const limitedMask = INTENTS.reduce((m, i) => m | i.limited, 0);
  const want = (flags & limitedMask) | missing.reduce((m, i) => m | i.limited, 0);
  try {
    await fetchImpl(`${DISCORD_API}/applications/@me`, {
      method: 'PATCH',
      headers: { authorization: `Bot ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ flags: want }),
    });
  } catch { /* checked below */ }
  const again = await checkDiscord(token, fetchImpl);
  return again.ok ? missingIntents(again.flags) : missing;
}

// The key checks live in key-checks.js: the bot's guided setup (!setup) uses
// the same ones for members' keys.
// Setup's own argument order: (key, fetchImpl, model).
export const checkAnthropic = (key, fetchImpl = fetch, model = CHECK_MODEL) => checkAnthropicKey(key, model, fetchImpl);
export {
  CHECK_MODEL, checkOpenAICompatible, checkGemini, DEFAULT_NOUS_MODEL, checkNous,
  checkProvider, MIN_SOL_LAMPORTS, checkConnect, chainChoices,
};

// The providers the bot can run on by default. The ids are DEFAULT_LLM_PROVIDER
// values; Nous Portal's is still 'hermes'.
export const PROVIDERS = [
  { id: 'anthropic', label: 'Anthropic (Claude), recommended: the bot is tuned for it', env: 'ANTHROPIC_API_KEY', keyName: 'Anthropic API key', where: 'https://console.anthropic.com/settings/keys' },
  { id: 'openai', label: 'OpenAI', env: 'OPENAI_API_KEY', keyName: 'OpenAI API key', where: 'https://platform.openai.com/api-keys' },
  { id: 'gemini', label: 'Google Gemini', env: 'GEMINI_API_KEY', keyName: 'Gemini API key', where: 'https://aistudio.google.com/apikey' },
  { id: 'hermes', label: 'Nous Portal (has a free tier)', env: 'NOUS_API_KEY', keyName: 'Nous Portal API key', where: 'https://portal.nousresearch.com' },
];

export async function botGuilds(token, fetchImpl = fetch) {
  const res = await fetchImpl(`${DISCORD_API}/users/@me/guilds`, { headers: { authorization: `Bot ${token}` } });
  if (!res.ok) return [];
  return (await res.json()).map((g) => ({ id: g.id, name: g.name }));
}

// ─── The wizard ───────────────────────────────────────────────────────────────

const b = (s) => `\x1b[1m${s}\x1b[0m`;
const ok = (s) => console.log(`  \x1b[32m✓\x1b[0m ${s}`);
const bad = (s) => console.log(`  \x1b[31m✗\x1b[0m ${s}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One question per readline interface, closed right after, so nothing is left
// listening to stdin while a key is typed.
async function ask(q, def = '') {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try { return (await rl.question(`${q}${def ? ` [${def}]` : ''}: `)).trim() || def; }
  finally { rl.close(); }
}

// Keys are read in raw mode: the label stays on screen and each character shows
// as a dot, so a paste visibly lands. Without a terminal (piped input) it falls
// back to a plain line read.
export function readHidden(prompt, { input = process.stdin, output = process.stdout } = {}) {
  if (!input.isTTY) return ask(prompt);
  output.write(`${prompt}: `);
  return new Promise((resolve) => {
    let buf = '';
    const done = () => {
      input.off('data', onData);
      input.setRawMode(false);
      input.pause();
      output.write('\n');
      resolve(buf.trim());
    };
    const onData = (chunk) => {
      for (const ch of chunk.toString('utf8')) {
        if (ch === '\r' || ch === '\n') return done();
        if (ch === '\u0003') { output.write('\n'); process.exit(130); }
        if (ch === '\u007f' || ch === '\b') {
          if (buf) { buf = buf.slice(0, -1); output.write('\b \b'); }
          continue;
        }
        if (ch < ' ') continue;
        buf += ch;
        output.write('•');
      }
    };
    input.setRawMode(true);
    input.resume();
    input.on('data', onData);
  });
}

async function askSecret(q, current) {
  const hint = looksUnset(current) ? '' : ` [Enter keeps …${String(current).slice(-4)}]`;
  const a = await readHidden(`${q}${hint}`);
  return a || (looksUnset(current) ? '' : current);
}

// Values setup works out for you (your user ID, the server) only fill a blank.
// One you already set is kept, and setup says so when it would have differed.
function fillBlank(v, existing, key, value, label) {
  const have = existing.get(key);
  if (looksUnset(have)) { v[key] = value; return true; }
  if (have !== value) console.log(`  Keeping ${key}=${have} from your .env (setup found ${value}${label ? `, ${label}` : ''}).`);
  return false;
}

async function main() {
  const [major] = process.versions.node.split('.').map(Number);
  if (major < 22) { console.error(`DiscoCentaur needs Node 22 or newer (this is ${process.versions.node}).`); process.exit(1); }

  const hadEnv = existsSync(ENV_PATH);
  const original = hadEnv ? readFileSync(ENV_PATH, 'utf8') : (existsSync(EXAMPLE_PATH) ? readFileSync(EXAMPLE_PATH, 'utf8') : '');
  const existing = hadEnv ? parseEnv(original) : new Map();
  const v = {};

  console.log(`\n${b('DiscoCentaur setup')}  (about 5 minutes)\n`);
  if (hadEnv) console.log('  Found your .env. Press Enter at any question to keep what it has.\n');

  // 1. Discord
  console.log(`${b('1/4 Discord bot')}`);
  console.log('  Create one at https://discord.com/developers/applications');
  console.log('  New Application → Bot → Reset Token → copy the token.\n');
  let discord;
  for (;;) {
    v.DISCORD_TOKEN = await askSecret('  Bot token', existing.get('DISCORD_TOKEN'));
    if (!v.DISCORD_TOKEN) continue;
    discord = await checkDiscord(v.DISCORD_TOKEN);
    if (discord.ok) break;
    bad(discord.why);
  }
  ok(`Bot "${discord.name}" (${discord.appId})`);
  const stillMissing = await enableIntents(v.DISCORD_TOKEN, discord.flags);
  if (stillMissing.length) {
    bad(`Turn on ${stillMissing.map((i) => i.name).join(', ')} under Bot → Privileged Gateway Intents:`);
    console.log(`    https://discord.com/developers/applications/${discord.appId}/bot`);
    for (;;) {
      await ask('  Press Enter once they are on');
      const again = await checkDiscord(v.DISCORD_TOKEN);
      const left = again.ok ? missingIntents(again.flags) : stillMissing;
      if (!left.length) break;
      bad(`Still off: ${left.map((i) => i.name).join(', ')}`);
    }
  }
  ok('Message Content, Server Members and Presence are on');
  if (discord.ownerId) {
    if (fillBlank(v, existing, 'BOT_OWNER_ID', discord.ownerId, 'the bot\'s owner')) ok(`You are the owner (${discord.ownerId})`);
  } else if (looksUnset(existing.get('BOT_OWNER_ID'))) {
    bad('Could not read the bot\'s owner. Set BOT_OWNER_ID in .env to your Discord user ID (Developer Mode → right-click yourself → Copy User ID).');
  }

  // 2. AI provider
  console.log(`\n${b('2/4 AI provider')}`);
  PROVIDERS.forEach((p, i) => console.log(`    ${i + 1}. ${p.label}`));
  const was = PROVIDERS.findIndex((p) => p.id === (existing.get('DEFAULT_LLM_PROVIDER') || 'anthropic'));
  const pick = Number(await ask('  Which one?', String(was >= 0 ? was + 1 : 1)));
  const prov = PROVIDERS[Math.max(1, Math.min(PROVIDERS.length, pick || 1)) - 1];
  v.DEFAULT_LLM_PROVIDER = prov.id;
  console.log(`  Get a key at ${prov.where}\n`);
  for (;;) {
    v[prov.env] = await askSecret(`  ${prov.keyName}`, existing.get(prov.env));
    if (!v[prov.env]) continue;
    const env = Object.fromEntries(existing);
    let r = await checkProvider(prov.id, v[prov.env], env);
    // No credit: keep the key, wait for the top-up, check again.
    while (r.noCredit) {
      bad(r.why);
      await ask('  Press Enter once credit is added');
      r = await checkProvider(prov.id, v[prov.env], env);
    }
    if (r.ok) {
      if (r.model && prov.id === 'gemini') v.GEMINI_MODEL = r.model;
      if (r.model && prov.id === 'hermes') v.NOUS_MODEL = r.model;
      ok(r.busy ? 'Key works (the provider is busy right now, which is fine)' : `Key works${r.model ? ` with ${r.model}` : ''}`);
      break;
    }
    bad(r.why);
  }

  // 3. Connect
  console.log(`\n${b('3/4 Quidli Connect')}`);
  console.log('  1. Go to https://connect.quidli.xyz/payouts and tap Enable API access to get your key.');
  console.log('  2. Turn on Enable payouts.');
  console.log('  3. Add tokens and gas to your Agent wallet.\n');
  let chain = CHAINS.base;
  for (;;) {
    v.QUIDLI_API_KEY = await askSecret('  Connect API key', existing.get('QUIDLI_API_KEY'));
    if (!v.QUIDLI_API_KEY) continue;
    const me = await checkConnect(v.QUIDLI_API_KEY);
    if (!me.ok) { bad(me.why); continue; }
    ok(`Connected as ${me.username ?? 'your account'}`);

    console.log('\n  Which chain should the bot use when someone doesn\'t name one?');
    console.log('  Pick the one most of your sends will be on. People can still name any chain in a request.');
    const choices = await chainChoices(v.QUIDLI_API_KEY);
    choices.forEach((c, i) => console.log(`    ${i + 1}. ${c.name}${c.sponsored ? ' (gas is sponsored)' : ` (sender pays gas in ${c.native})`}`));
    const wasChain = choices.findIndex((c) => c.id === (findChain(existing.get('DEFAULT_CHAIN')) ?? CHAINS.base).id);
    const pickChain = Number(await ask('  Which one?', String(wasChain >= 0 ? wasChain + 1 : 1)));
    const picked = choices[Math.max(1, Math.min(choices.length, pickChain || 1)) - 1];
    chain = CHAINS[picked.slug];
    // A chain already set by name, ID or alias stays written as it was.
    if (findChain(existing.get('DEFAULT_CHAIN'))?.id !== chain.id) v.DEFAULT_CHAIN = picked.slug;

    const r = chain.sponsored ? me : await checkConnect(v.QUIDLI_API_KEY, fetch, chain);
    if (!r.smartSendWallet) { bad('Payouts look off. Turn on Enable payouts at https://connect.quidli.xyz/payouts before the bot sends anything.'); break; }
    if (chain.sponsored) ok(`Sends come from your Agent wallet, ${r.smartSendWallet}. Add the tokens you'll send (gas is sponsored on Base).`);
    else {
      ok(`Sends come from your Agent wallet, ${r.smartSendWallet}, on ${chain.name}. Add the tokens you'll send, plus ${chain.native} for gas.`);
      if (r.lowGas) bad(chain.id === CHAINS.solana.id
        ? 'It has under 0.01 SOL. Add some: each send costs a small fee, and paying someone a token for the first time costs about 0.002 SOL.'
        : `It has no ${chain.native}. ${gasNote(chain)}`);
    }
    console.log('  Sending on another chain too? Its wallet needs that chain\'s gas token. Once the bot runs, `!balance <chain>` shows what each one holds.');
    break;
  }

  // Never replaced once set: stored user keys can only be read with the key they were saved under.
  if (looksUnset(existing.get('MASTER_ENCRYPTION_KEY'))) {
    v.MASTER_ENCRYPTION_KEY = randomBytes(32).toString('hex');
    console.log('\n  Made MASTER_ENCRYPTION_KEY. It encrypts the keys your members link. Keep a copy away from this machine.');
  }

  if (!(await save(v, existing, original, hadEnv))) return;
  let text = readFileSync(ENV_PATH, 'utf8');

  // Exported in the shell, a key wins over .env (dotenv doesn't override it).
  const written = parseEnv(text);
  const shellWins = [...written].filter(([k, val]) => process.env[k] && process.env[k] !== val && !looksUnset(val)).map(([k]) => k);
  if (shellWins.length) {
    console.log(`\n  Note: ${shellWins.join(', ')} ${shellWins.length > 1 ? 'are' : 'is'} also set in your shell with a different value, and the shell wins over .env.`);
    console.log('  Unset it there (or start the bot from a shell without it), or the bot won\'t use what setup checked.');
  }
  const fromShell = SHELL_KEYS.filter((k) => process.env[k] && looksUnset(written.get(k)));
  if (fromShell.length) {
    console.log(`\n  Note: ${fromShell.join(', ')} ${fromShell.length > 1 ? 'are' : 'is'} set in your shell, so the bot will use ${fromShell.length > 1 ? 'them' : 'it'} too.`);
  }

  // 4. Server
  console.log(`\n${b('4/4 Add the bot to your server')}`);
  console.log(`  Open this link and pick your server:\n\n  ${inviteUrl(discord.appId)}\n`);
  let guilds = await botGuilds(v.DISCORD_TOKEN);
  if (!guilds.length) {
    process.stdout.write('  Waiting for the bot to join');
    for (let i = 0; i < 100 && !guilds.length; i++) { await sleep(3000); process.stdout.write('.'); guilds = await botGuilds(v.DISCORD_TOKEN); }
    process.stdout.write('\n');
  }
  if (!guilds.length) {
    bad('The bot has not joined a server yet. Run `npm run setup` again after adding it; your answers are saved.');
  } else {
    let g = guilds[0];
    if (guilds.length > 1) {
      guilds.forEach((x, i) => console.log(`    ${i + 1}. ${x.name}`));
      const n = Number(await ask('  Which server is the bot for? (its members are the ones it serves)', '1'));
      g = guilds[Math.max(1, Math.min(guilds.length, n || 1)) - 1];
    }
    const home = {};
    if (fillBlank(home, parseEnv(text), 'HOME_GUILD_ID', g.id, `"${g.name}"`)) {
      writeFileSync(ENV_PATH, updateEnvText(text, home), { mode: 0o600 });
      text = readFileSync(ENV_PATH, 'utf8');
      ok(`In "${g.name}". It's the bot's home server (HOME_GUILD_ID).`);
    } else ok(`In "${g.name}".`);
  }
  console.log('  Then, in the Developer Portal under Bot, turn Public Bot off so only you can add it to servers.');

  console.log(`\n${b('Done.')} Settings are in .env (only on this machine). Every other option is in .env.example.`);
  const hasPm2 = spawnSync('pm2', ['-v'], { stdio: 'ignore' }).status === 0;
  const start = (await ask(`  Start the bot now${hasPm2 ? ' with pm2 (keeps running after you close this)' : ''}? (Y/n)`, 'Y')).toLowerCase();
  if (start.startsWith('n')) {
    console.log(`\n  Start it later with ${hasPm2 ? '`pm2 start ecosystem.config.cjs && pm2 save`' : '`npm start`'}.`);
  } else if (hasPm2) {
    spawnSync('pm2', ['start', 'ecosystem.config.cjs'], { cwd: ROOT, stdio: 'inherit' });
    spawnSync('pm2', ['save'], { cwd: ROOT, stdio: 'inherit' });
    console.log('\n  Logs: `pm2 logs claudetaur` (the pm2 process name from ecosystem.config.cjs)');
  } else {
    console.log('\n  Starting in this window. Close it and the bot stops; for always-on, `npm i -g pm2` then `pm2 start ecosystem.config.cjs`.\n');
    spawn('node', ['bot.js'], { cwd: ROOT, stdio: 'inherit' });
    return;
  }
  console.log(`\n  In your server, say ${b('@' + discord.name + ' help')}. Members link their own wallet by DMing the bot ${b('!connect <key>')}.\n`);
}

// Shows every value that would replace one already in .env and asks first.
// Saying no writes nothing. The old .env is kept as .env.backup-<time>.
async function save(v, existing, original, hadEnv) {
  const changes = changedValues(v, existing);
  if (changes.length) {
    console.log(`\n  These would change in your .env:`);
    for (const c of changes) console.log(`    ${c.key}: ${c.from} → ${c.to}`);
    const yes = (await ask('  Write them? (y/N)', 'N')).toLowerCase().startsWith('y');
    if (!yes) { console.log('\n  Nothing was written. Your .env is as it was.'); return false; }
  }
  if (hadEnv) {
    const bak = `${ENV_PATH}.backup-${Date.now()}`;
    writeFileSync(bak, original, { mode: 0o600 });
    console.log(`\n  (Your previous .env is saved as ${bak.split('/').pop()})`);
  }
  writeFileSync(ENV_PATH, updateEnvText(original, v), { mode: 0o600 });
  chmodSync(ENV_PATH, 0o600); // mode above only applies when the file is new
  return true;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => { console.error(`\nSetup stopped: ${err.message}`); process.exit(1); });
}
