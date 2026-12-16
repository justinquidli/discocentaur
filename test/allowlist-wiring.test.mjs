// DISCORD_ALLOWED_USERS covers everything a person can do with the bot: every
// command in channels and DMs, and chat. bot.js connects on import, so the
// dispatcher is extracted from its source and run against stand-in handlers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseConfirmCommand, parseSendGuard, sendGuardPrompt } from '../held-actions.js';
import { parseBalanceCommand } from '../wallet-balance.js';
import { createAccessGate, parseAllowedUsers, refusalText } from '../access-gate.js';
import { findPastedSecret, pastedSecretReply } from '../pasted-secrets.js';

const SRC = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'bot.js'), 'utf8');
const grab = (re, what) => {
  const m = SRC.match(re);
  if (!m) throw new Error(`Could not find ${what} in bot.js — was it renamed?`);
  return m[0];
};
const fn = (name) => grab(new RegExp(`^(?:async )?function ${name}\\b[\\s\\S]*?\\n}`, 'm'), name);
const constant = (name) => grab(new RegExp(`^const ${name} = [\\s\\S]*?;\\n`, 'm'), name);

const DISPATCH_SRC = [constant('KEY_IN_CHANNEL_RE'), constant('GUARD_CMD_RE'), constant('SHARE_CMD_RE'), constant('SETUP_CMD_RE'),
  fn('addressesBot'), fn('refuseStranger'), fn('onMessageCreate')].join('\n');
const ACCESS_REFUSAL = refusalText({ name: 'DiscoCentaur', url: 'https://github.com/justinquidli/discocentaur#setup', minutes: 10 });
const BOT_ID = '900';
const OWNER = '1';
const STRANGER = '2';

function makeBot(allowedRaw, { activeChannels = [] } = {}) {
  const handled = [];
  const watcherChecks = [];
  const pasteChecks = [];
  const gate = createAccessGate({ allowed: parseAllowedUsers(allowedRaw, '') });
  const deps = {
    accessGate: gate, ACCESS_REFUSAL, ACTIVE_CHANNELS: new Set(activeChannels),
    parseConfirmCommand, parseBalanceCommand, parseSendGuard, sendGuardPrompt,
    getSendGuard: () => null, setSendGuard: () => handled.push('guard'),
    handleConfirmCommand: async (_m, c) => { handled.push(`confirm:${c.verb}`); },
    handleBalance: async () => { handled.push('balance'); },
    handleDM: async (m) => { handled.push(`dm:${m.content}`); },
    handleShareCommand: async (_m, sub) => { handled.push(`share:${sub}`); },
    handleMessage: async () => { handled.push('chat'); },
    checkWatchers: async (m) => { watcherChecks.push(m.content); },
    takeSetupPaste: async (m) => { pasteChecks.push(m.content); return false; },
    offerSetup: async () => { handled.push('setup'); },
    findPastedSecret, pastedSecretReply,
  };
  const { onMessageCreate } = new Function(...Object.keys(deps),
    `${DISPATCH_SRC}\nreturn { onMessageCreate };`)(...Object.values(deps));
  return { onMessageCreate, handled, watcherChecks, pasteChecks };
}

function msg(author, content, { dm = false, mention = false, replyToBot = false, channelId = 'c1' } = {}) {
  const m = {
    author: { id: author, bot: false, username: `u${author}` },
    content,
    guild: dm ? null : { id: 'g1' },
    channelId,
    client: { user: { id: BOT_ID } },
    mentions: { users: new Map(mention ? [[BOT_ID, {}]] : []), repliedUser: replyToBot ? { id: BOT_ID } : null },
    replies: [], deleted: false, sent: [],
  };
  m.reply = async (t) => { m.replies.push(t); };
  m.delete = async () => { m.deleted = true; };
  m.channel = { send: async (t) => { m.sent.push(t); } };
  return m;
}

// Every path the dispatcher has, and what the handler records when it runs.
const KEY = 'qk_live_abcdefghijklmnopqrstuvwxyz';
const PATHS = [
  ['!confirm in a channel', () => msg(STRANGER, '!confirm ABC123'), 'confirm:confirm'],
  ['!cancel in a channel', () => msg(STRANGER, '!cancel ABC123'), 'confirm:cancel'],
  ['!confirm in a DM', () => msg(STRANGER, '!confirm ABC123', { dm: true }), 'confirm:confirm'],
  ['!guard in a channel', () => msg(STRANGER, '!guard all'), 'guard'],
  ['!guard in a DM', () => msg(STRANGER, '!guard none', { dm: true }), 'guard'],
  ['!balance in a channel', () => msg(STRANGER, '!balance'), 'balance'],
  ['!balance in a DM', () => msg(STRANGER, '!balance solana', { dm: true }), 'balance'],
  ...['!connect ' + KEY, '!revoke', `!llm openai ${KEY}`, '!llm-remove openai', `!bankr ${KEY}`, '!bankr-remove',
    `!minds ${KEY}`, '!minds-remove', '!help', '!commands', 'send 5 usdc to @bob']
    .map((c) => [`DM: ${c.split(' ')[0]}`, () => msg(STRANGER, c, { dm: true }), `dm:${c}`]),
  ['!llm-share in a channel', () => msg(STRANGER, '!llm-share anthropic <@3>'), 'share:share'],
  ['!llm-unshare in a channel', () => msg(STRANGER, '!llm-unshare anthropic <@3>'), 'share:unshare'],
  ['!llm-shares in a channel', () => msg(STRANGER, '!llm-shares'), 'share:shares'],
  ['!setup in a channel', () => msg(STRANGER, '!setup'), 'setup'],
  ['!setup after a mention', () => msg(STRANGER, `<@${BOT_ID}> !setup`, { mention: true }), 'setup'],
  ['!setup in a DM', () => msg(STRANGER, '!setup', { dm: true }), 'setup'],
  ['DM: !llm-share', () => msg(STRANGER, '!llm-share anthropic 3', { dm: true }), 'dm:!llm-share anthropic 3'],
  ['a mention in a channel', () => msg(STRANGER, `<@${BOT_ID}> send 5 usdc to @bob`, { mention: true }), 'chat'],
  ['a reply to the bot', () => msg(STRANGER, 'do it', { replyToBot: true }), 'chat'],
];

test('allowlist set: a stranger is refused on every command path, in DMs and channels', async () => {
  for (const [what, make, ran] of PATHS) {
    const { onMessageCreate, handled, pasteChecks } = makeBot(OWNER);
    const m = make();
    await onMessageCreate(m);
    assert.deepEqual(handled, [], `${what} reached ${ran}`);
    assert.deepEqual(pasteChecks, [], `${what} reached the setup paste`);
    assert.deepEqual(m.replies, [ACCESS_REFUSAL], `${what} got no refusal`);
  }
  // A key posted in a channel is still deleted.
  const { onMessageCreate, handled } = makeBot(OWNER);
  const m = msg(STRANGER, `!connect ${KEY}`);
  await onMessageCreate(m);
  assert.equal(m.deleted, true);
  assert.deepEqual(handled, []);
  assert.deepEqual(m.replies, [ACCESS_REFUSAL]);
});

test('allowlist set: people on it reach every handler', async () => {
  for (const [what, make, ran] of PATHS) {
    const { onMessageCreate, handled } = makeBot(`${OWNER},${STRANGER}`);
    const m = make();
    await onMessageCreate(m);
    assert.ok(handled.includes(ran), `${what} did not reach ${ran}: ${handled}`);
    assert.ok(!m.replies.includes(ACCESS_REFUSAL));
  }
});

test('allowlist empty: everyone reaches every handler', async () => {
  for (const [what, make, ran] of PATHS) {
    const { onMessageCreate, handled } = makeBot('');
    const m = make();
    await onMessageCreate(m);
    assert.ok(handled.includes(ran), `${what} did not reach ${ran}: ${handled}`);
    assert.ok(!m.replies.includes(ACCESS_REFUSAL));
  }
});

test('allowlist set: in a server, a stranger is told once an hour and only when addressing the bot; DMs always', async () => {
  const { onMessageCreate, handled } = makeBot(OWNER, { activeChannels: ['active'] });
  const quiet = msg(STRANGER, 'gm everyone');
  await onMessageCreate(quiet);
  const otherBot = msg(STRANGER, '!play some song');
  await onMessageCreate(otherBot);
  assert.deepEqual([...quiet.replies, ...otherBot.replies], [], 'a message not for this bot got a refusal');
  const told = [msg(STRANGER, `<@${BOT_ID}> hi`, { mention: true }), msg(STRANGER, '!balance'), msg(STRANGER, 'hello', { channelId: 'active' })];
  for (const m of told) await onMessageCreate(m);
  assert.equal(told.flatMap((m) => m.replies).length, 1, 'refused more than once within the hour in a server');
  const dms = [msg(STRANGER, 'hi', { dm: true }), msg(STRANGER, 'hi', { dm: true })];
  for (const m of dms) await onMessageCreate(m);
  assert.equal(dms.flatMap((m) => m.replies).length, 2, 'a DM is always answered');
  // An active channel counts as addressing the bot for someone not yet told.
  const { onMessageCreate: other } = makeBot(OWNER, { activeChannels: ['active'] });
  const inActive = msg(STRANGER, 'hello', { channelId: 'active' });
  await other(inActive);
  assert.deepEqual(inActive.replies, [ACCESS_REFUSAL]);
  assert.deepEqual(handled, []);
});

test('allowlist set: a stranger can still win a watcher in a server', async () => {
  const { onMessageCreate, watcherChecks, handled } = makeBot(OWNER);
  await onMessageCreate(msg(STRANGER, 'moon soon'));
  await onMessageCreate(msg(STRANGER, `<@${BOT_ID}> moon soon`, { mention: true }));
  assert.deepEqual(watcherChecks, ['moon soon', `<@${BOT_ID}> moon soon`]);
  assert.deepEqual(handled, []);
});

test('the gate is the first thing onMessageCreate does, and the only allowlist check', () => {
  const body = fn('onMessageCreate').split('\n');
  assert.match(body[1], /if \(message\.author\.bot\) return;/);
  assert.match(body[2], /if \(!accessGate\.allows\(message\.author\.id\)\) return refuseStranger\(message\);/);
  assert.match(SRC, /^client\.on\(Events\.MessageCreate, onMessageCreate\);$/m);
  assert.equal((SRC.match(/Events\.MessageCreate/g) ?? []).length, 1);
  assert.doesNotMatch(SRC, /Events\.MessageReaction/, 'a new event handler needs the gate too');
  // The one other event: setup buttons, which check the gate first.
  assert.equal((SRC.match(/Events\.InteractionCreate/g) ?? []).length, 1);
  assert.match(SRC, /^client\.on\(Events\.InteractionCreate, \(i\) => onSetupButton\(i\)/m);
  const button = fn('onSetupButton');
  assert.ok(button.indexOf('accessGate.allows(interaction.user.id)') > 0);
  assert.ok(button.indexOf('accessGate.allows(interaction.user.id)') < button.indexOf('setupFlow.press'));
  // The setup paste comes right after the gate.
  assert.match(body[3] + body[4], /takeSetupPaste\(message\)/);
  assert.doesNotMatch(SRC, /not authorized to use this bot/);
  assert.doesNotMatch(SRC, /ALLOWED_USERS\.has\(/);
  assert.match(SRC, /createAccessGate\(\{ allowed: parseAllowedUsers\(DISCORD_ALLOWED_USERS, BOT_OWNER_ID\) \}\)/);
  assert.match(SRC, /refusalText\(\{ name: 'DiscoCentaur', url: 'https:\/\/github\.com\/justinquidli\/discocentaur#setup', minutes: 10 \}\)/);
});

test('DISCORD_ALLOWED_ROLES is unchanged: still checked in handleMessage, servers only', () => {
  const hm = fn('handleMessage');
  assert.match(hm, /if \(!isDM && ALLOWED_ROLES\.size > 0\) \{/);
  assert.match(hm, /Only \$\{roleList\} members can engage with me\./);
});

test('a key pasted in a channel with no key command is deleted and never reaches watchers or the model', async () => {
  const bot = makeBot('');
  const m = msg(OWNER, `here is my new key QC_${'x'.repeat(30)}`, { mention: true });
  await bot.onMessageCreate(m);
  assert.equal(m.deleted, true);
  assert.deepEqual(bot.handled, []);
  assert.deepEqual(bot.watcherChecks, []);
  assert.match(m.sent[0], /Quidli Connect key/);
});
