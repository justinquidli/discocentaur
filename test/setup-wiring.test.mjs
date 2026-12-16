// How bot.js wires the guided setup (onboarding.js) into Discord. bot.js
// connects on import, so the pieces are extracted from its source and run
// against stand-in Discord messages and button interactions, with the key
// checks stood in. No request leaves the test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createAccessGate, parseAllowedUsers, refusalText } from '../access-gate.js';
import { createKeySharing, SHAREABLE_PROVIDERS, relinkEndsShares, shareProviderName } from '../key-sharing.js';
import { createSetupFlow, createAutoPrompt, setupState, handoffText, WELCOME_INTRO } from '../onboarding.js';
import { sendGuardPrompt } from '../held-actions.js';

const SRC = readFileSync(new URL('../bot.js', import.meta.url), 'utf8');
const grab = (re, what) => {
  const m = SRC.match(re);
  if (!m) throw new Error(`Could not find ${what} in bot.js — was it renamed?`);
  return m[0];
};
const fn = (name) => grab(new RegExp(`^(?:async )?function ${name}\\b[\\s\\S]*?\\n}`, 'm'), name);
const constant = (name) => grab(new RegExp(`^const ${name} = [\\s\\S]*?;\\n`, 'm'), name);

const SETUP_SRC = [constant('SETUP_CMD_RE'), fn('mayUseHostKey'), fn('hostKeyAllowedFor'), fn('setupFacts'), fn('canChatOn'),
  fn('saveSetupKey'), fn('dcComponents'), constant('dcView'), fn('offerSetup'), fn('takeSetupPaste'), fn('onSetupButton')].join('\n');
const NAMES = ['SETUP_CMD_RE', 'setupFacts', 'saveSetupKey', 'dcComponents', 'offerSetup', 'takeSetupPaste', 'onSetupButton'];

const ACCESS_REFUSAL = refusalText({ name: 'DiscoCentaur', url: 'https://github.com/justinquidli/discocentaur#setup', minutes: 10 });
const OWNER = '100', ALICE = '107', BOB = '108', STRANGER = '102';
const KEY = 'qk_live_SECRET_abcdefghijklmnop';

function makeBot({ allowed = '', enc = true, hostKeyUsers = [], hostKeyRoles = [], hostKeys = { anthropic: 'host-anthropic' }, check = {}, members = {} } = {}) {
  const db = new DatabaseSync(':memory:');
  const store = { connect: new Map(), bankr: new Map(), llm: new Map(), guard: new Map(), channel: new Map() };
  const gate = createAccessGate({ allowed: parseAllowedUsers(allowed, OWNER) });
  const getOwnLlmKeyFor = (u, p) => store.llm.get(`${u}:${p}`) ?? null;
  const keySharing = createKeySharing({ db, getOwnKey: getOwnLlmKeyFor, allows: (id) => gate.allows(id) });
  const logs = [];
  const log = { log: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')), error: (...a) => logs.push(a.join(' ')) };
  const checked = [];
  let fns;
  const setupFlow = createSetupFlow({
    platform: 'discord', encKeyEnabled: () => enc, log,
    facts: (userId, c) => fns.setupFacts(userId, c?.author?.username, c?.member),
    check: {
      connect: async (k) => { checked.push(['connect', k]); return check.connect ?? { ok: true, username: 'ana', smartSendWallet: '0xabc' }; },
      ai: async (p, k) => { checked.push([p, k]); return check.ai ?? { ok: true }; },
      bankr: async (k) => { checked.push(['bankr', k]); return check.bankr ?? { ok: true }; },
    },
    save: (...a) => fns.saveSetupKey(...a),
  });
  const deps = {
    BOT_OWNER_ID: OWNER, QUIDLI_API_KEY: 'host-connect', BANKR_API_KEY: '', NOUS_MODEL: 'n/default:free',
    HOST_KEY_USERS: new Set(hostKeyUsers), HOST_KEY_ROLES: new Set(hostKeyRoles),
    HOST_KEY_PROVIDERS: new Set(['anthropic', 'gemini', 'openai', 'hermes']),
    activeGuild: { members: { fetch: async (id) => members[id] ?? Promise.reject(new Error('unknown member')) } },
    SHAREABLE_PROVIDERS, keySharing, relinkEndsShares, shareProviderName, sendGuardPrompt,
    getUserApiKey: (u) => store.connect.get(String(u)) ?? null,
    setUserApiKey: (u, k) => store.connect.set(String(u), k),
    getUserBankrKey: (u) => store.bankr.get(String(u)) ?? null,
    setUserBankrKey: (u, k) => store.bankr.set(String(u), k),
    getOwnLlmKeyFor,
    getUserLlmKeyFor: (u, p) => keySharing.resolveKey(u, p),
    setUserLlmKey: (u, p, k, m) => store.llm.set(`${u}:${p}`, { apiKey: k, model: m }),
    getSendGuard: (u) => store.guard.get(String(u)) ?? null,
    claimSendGuardQuestion: (u) => store.guard.set(String(u), 'asked'),
    endKeyShares: async () => '',
    getChannelProvider: (c) => store.channel.get(String(c)) ?? 'anthropic',
    setChannelProvider: (c, p) => store.channel.set(String(c), p),
    hostLlmKeys: () => hostKeys,
    shareName: async (id) => `@user${id} (${id})`,
    setupState, handoffText, WELCOME_INTRO, setupFlow, accessGate: gate, ACCESS_REFUSAL,
    autoSetupPrompt: createAutoPrompt({ db }),
    console: log,
  };
  fns = new Function(...Object.keys(deps), `${SETUP_SRC}\nreturn { ${NAMES.join(', ')} };`)(...Object.values(deps));
  return { ...fns, store, keySharing, logs, checked, setupFlow };
}

// A Discord user, with DMs open or closed; what they're sent is kept.
function person(id, { dmsOpen = true } = {}) {
  const u = { id, username: `user${id}`, bot: false, dms: [] };
  u.send = async (payload) => {
    if (!dmsOpen) { const e = new Error('Cannot send messages to this user'); e.code = 50007; throw e; }
    u.dms.push(payload);
    return {};
  };
  return u;
}
function msg(author, content, { dm = false, member = null } = {}) {
  const m = {
    author, content, guild: dm ? null : { id: 'g1' }, channelId: dm ? `dm-${author.id}` : 'c1', member,
    replies: [], deleted: false, typing: 0,
  };
  m.reply = async (p) => { m.replies.push(p); return {}; };
  m.delete = async () => { m.deleted = true; };
  m.channel = { sendTyping: async () => { m.typing++; } };
  return m;
}
function press(user, customId, { guildId = null } = {}) {
  const i = { user, customId, guildId, channelId: guildId ? 'c1' : `dm-${user.id}`, calls: [] };
  i.isButton = () => true;
  for (const k of ['reply', 'update', 'deferUpdate', 'editReply']) i[k] = async (p) => { i.calls.push([k, p]); };
  return i;
}
const textOf = (p) => (typeof p === 'string' ? p : p?.content ?? '');
const edited = (i) => i.calls.find(([k]) => k === 'editReply')?.[1];
const idsOf = (p) => (p?.components ?? []).flatMap((r) => r.components.map((c) => c.custom_id));

// ─── Source wiring ───────────────────────────────────────────────────────────

test('bot.js: gate, then a pasted key, then !setup; the first-time prompt comes before the host-key error', () => {
  const omc = fn('onMessageCreate');
  const gate = omc.indexOf('accessGate.allows(message.author.id)');
  const paste = omc.indexOf('takeSetupPaste(message)');
  const setup = omc.indexOf('SETUP_CMD_RE.test(');
  assert.ok(gate > 0 && gate < paste && paste < setup && setup < omc.indexOf('parseConfirmCommand('));
  const hm = fn('handleMessage');
  const auto = hm.indexOf('await offerSetup(message, { auto: true })');
  assert.ok(auto > 0 && auto < hm.indexOf('if (HOST_KEY_PROVIDERS.has(activeProvider)'));
  assert.ok(hm.indexOf('ALLOWED_ROLES.size > 0') < auto, 'after the role check');
  assert.match(fn('addressesBot'), /SETUP_CMD_RE\.test/);
  assert.match(SRC, /'`!setup` — first time\?/);
  assert.match(SRC, /checkAiKey\(provider, key, \{ anthropic: CLAUDE_MODEL, openai: OPENAI_MODEL, gemini: GEMINI_MODEL, hermes: NOUS_MODEL \}\)/);
  assert.match(SRC, /encKeyEnabled: \(\) => encKey,/);
});

test('!setup matches with or without a mention, nothing else', () => {
  const { SETUP_CMD_RE } = makeBot();
  for (const ok of ['!setup', '!Setup ', '<@123> !setup', '<@!123>!setup']) assert.ok(SETUP_CMD_RE.test(ok.trim()), ok);
  for (const no of ['!setupx', '!setup now', 'please !setup', '!set']) assert.ok(!SETUP_CMD_RE.test(no.trim()), no);
});

// ─── Channel → DM ────────────────────────────────────────────────────────────

test('!setup in a channel: the checklist goes to the DM, one line in the channel', async () => {
  const bot = makeBot();
  const alice = person(ALICE);
  const m = msg(alice, '!setup');
  await bot.offerSetup(m);
  assert.deepEqual(m.replies, ['I\'ve DMed you a quick setup.']);
  assert.equal(alice.dms.length, 1);
  assert.match(textOf(alice.dms[0]), /❌ Connect: not linked/);
  assert.deepEqual(idsOf(alice.dms[0]), ['setup:connect', 'setup:ai', 'setup:bankr']);
});

test('!setup in a channel with DMs closed: says how to open them', async () => {
  const bot = makeBot();
  const m = msg(person(ALICE, { dmsOpen: false }), '!setup');
  await bot.offerSetup(m);
  assert.equal(m.replies.length, 1);
  assert.match(m.replies[0], /DMs are closed[\s\S]*Privacy Settings[\s\S]*Direct Messages[\s\S]*`!setup`/);
});

test('!setup in a DM: the checklist right there', async () => {
  const bot = makeBot();
  const alice = person(ALICE);
  const m = msg(alice, '!setup', { dm: true });
  await bot.offerSetup(m);
  assert.match(textOf(m.replies[0]), /❌ Connect: not linked/);
  assert.equal(alice.dms.length, 0);
});

test('first time: a newcomer mentioning the bot gets the setup in DMs, once a day', async () => {
  const bot = makeBot();
  const alice = person(ALICE);
  const m = msg(alice, '<@1> send 5 usdc to bob');
  assert.equal(await bot.offerSetup(m, { auto: true }), true);
  assert.deepEqual(m.replies, ['I\'ve DMed you a quick setup.']);
  assert.ok(textOf(alice.dms[0]).startsWith(WELCOME_INTRO));
  const again = msg(alice, '<@1> hello?');
  assert.equal(await bot.offerSetup(again, { auto: true }), false, 'the usual path (and its error) the rest of the day');
  assert.deepEqual(again.replies, []);
  // DMs closed on the first time: still told how to open them.
  const bobm = msg(person(BOB, { dmsOpen: false }), '<@1> hi');
  assert.equal(await bot.offerSetup(bobm, { auto: true }), true);
  assert.match(bobm.replies[0], /DMs are closed/);
});

test('first time: anyone with something set up, or allowed the bot\'s AI (by name or role), is never prompted', async () => {
  for (const setup of [(s) => s.connect.set(ALICE, 'c'), (s) => s.bankr.set(ALICE, 'b'), (s) => s.llm.set(`${ALICE}:openai`, { apiKey: 'o' })]) {
    const bot = makeBot();
    setup(bot.store);
    assert.equal(await bot.offerSetup(msg(person(ALICE), 'hi', { dm: true }), { auto: true }), false);
  }
  assert.equal(await makeBot({ hostKeyUsers: ['user108'] }).offerSetup(msg(person(BOB), 'hi', { dm: true }), { auto: true }), false);
  const roleMember = { roles: { cache: { map: (f) => [{ name: 'Core' }].map(f) } } };
  const byRole = makeBot({ hostKeyRoles: ['Core'], members: { [BOB]: roleMember } });
  assert.equal(await byRole.offerSetup(msg(person(BOB), 'hi', { dm: true }), { auto: true }), false, 'role fetched from the home server in a DM');
});

// ─── Checklist states ────────────────────────────────────────────────────────

test('checklist states from the real lookups: own key, shared key, host-allowed, owner', async () => {
  const bot = makeBot({ hostKeyUsers: ['user108'] });
  bot.store.llm.set(`${ALICE}:anthropic`, { apiKey: 'a' });
  bot.store.connect.set(ALICE, 'c');
  let s = setupState(await bot.setupFacts(ALICE, 'user107'));
  assert.deepEqual([s.connect, s.ai.kind, s.ai.providers, s.ready], ['linked', 'own', ['anthropic'], true]);
  bot.keySharing.share({ sharerId: ALICE, shareeId: '103', provider: 'anthropic' });
  s = setupState(await bot.setupFacts('103', 'user103'));
  assert.deepEqual([s.ai.kind, s.ai.from], ['shared', `@user${ALICE} (${ALICE})`]);
  assert.equal(setupState(await bot.setupFacts(BOB, 'user108')).ai.kind, 'host');
  assert.equal(setupState(await bot.setupFacts(BOB, 'notbob')).ai.kind, 'missing');
  s = setupState(await bot.setupFacts(OWNER, 'owner'));
  assert.deepEqual([s.connect, s.ai.kind], ['host', 'host']);
  assert.equal(setupState(await makeBot({ hostKeyUsers: ['user108'], hostKeys: {} }).setupFacts(BOB, 'user108')).ai.kind, 'missing',
    'no host key configured: not "uses this bot\'s AI"');
});

// ─── Buttons and pasting ─────────────────────────────────────────────────────

test('Link Connect → paste in the DM → checked, stored, asked to delete, checklist updated', async () => {
  const bot = makeBot();
  const alice = person(ALICE);
  const i = press(alice, 'setup:connect');
  await bot.onSetupButton(i);
  assert.deepEqual(i.calls.map(([k]) => k), ['deferUpdate', 'editReply'], 'acknowledged first, then the message is edited');
  const payload = edited(i);
  assert.match(payload.content, /connect\.quidli\.xyz\/payouts[\s\S]*Enable API access[\s\S]*Enable payouts[\s\S]*Agent wallet[\s\S]*Then paste your key here[\s\S]*Discord won't let me delete it/);
  assert.deepEqual(idsOf(payload), ['setup:cancel']);
  const m = msg(alice, KEY, { dm: true });
  assert.equal(await bot.takeSetupPaste(m), true);
  assert.equal(m.deleted, false, 'bots can\'t delete DMs; it isn\'t tried');
  assert.equal(bot.store.connect.get(ALICE), KEY);
  assert.match(textOf(m.replies[0]), /✅ Connect linked \(ana\)[\s\S]*Please delete it yourself[\s\S]*✅ Connect: linked/);
  assert.match(textOf(m.replies[1]), /confirm/i, 'the !connect guardrail question follows');
  const everything = m.replies.map(textOf).join('\n') + bot.logs.join('\n');
  assert.ok(!everything.includes(KEY), 'no key in replies or logs');
});

test('Pick an AI: five providers and Back fit Discord\'s 5x5 limit; OpenRouter key stored', async () => {
  const bot = makeBot();
  const alice = person(ALICE);
  const i = press(alice, 'setup:ai');
  await bot.onSetupButton(i);
  const menu = edited(i);
  assert.ok(menu.components.length <= 5);
  assert.ok(menu.components.every((r) => r.components.length <= 5));
  assert.deepEqual(idsOf(menu), ['setup:ai:anthropic', 'setup:ai:openai', 'setup:ai:gemini', 'setup:ai:hermes', 'setup:ai:openrouter', 'setup:show']);
  await bot.onSetupButton(press(alice, 'setup:ai:openrouter'));
  const m = msg(alice, 'sk-or-v1-0123456789abcdef', { dm: true });
  await bot.takeSetupPaste(m);
  assert.deepEqual(bot.store.llm.get(`${ALICE}:openrouter`), { apiKey: 'sk-or-v1-0123456789abcdef', model: null });
  assert.match(textOf(m.replies[0]), /Your OpenRouter key works[\s\S]*!llm-share openrouter @teammate/);
  // An Anthropic DM is usable through an OpenRouter key, so it isn't switched.
  assert.equal(bot.store.channel.get(`dm-${ALICE}`), undefined);
});

test('a Gemini key moves a DM it can\'t otherwise use to Gemini', async () => {
  const bot = makeBot();
  const alice = person(ALICE);
  await bot.onSetupButton(press(alice, 'setup:ai:gemini'));
  const m = msg(alice, 'AIzaSy0123456789abcdefghij', { dm: true });
  await bot.takeSetupPaste(m);
  assert.equal(bot.store.channel.get(`dm-${ALICE}`), 'gemini');
  assert.match(textOf(m.replies[0]), /This DM now runs on it/);
});

test('invalid key: says why, keeps waiting; Cancel stores nothing', async () => {
  const bot = makeBot({ check: { bankr: { ok: false, why: 'Bankr rejected this key.' } } });
  const alice = person(ALICE);
  await bot.onSetupButton(press(alice, 'setup:bankr'));
  const m = msg(alice, KEY, { dm: true });
  await bot.takeSetupPaste(m);
  assert.match(textOf(m.replies[0]), /That key didn't work\. Bankr rejected this key\./);
  assert.deepEqual(idsOf(m.replies[0]), ['setup:cancel']);
  assert.equal(bot.setupFlow.isWaiting(ALICE), true);
  const c = press(alice, 'setup:cancel');
  await bot.onSetupButton(c);
  assert.match(edited(c).content, /nothing was saved/);
  assert.equal(await bot.takeSetupPaste(msg(alice, KEY, { dm: true })), false, 'after Cancel, a message is just a message');
  assert.equal(bot.store.bankr.size, 0);
});

test('someone else\'s wait is never used; a server channel message is never taken as the paste', async () => {
  const bot = makeBot();
  await bot.onSetupButton(press(person(ALICE), 'setup:connect'));
  assert.equal(await bot.takeSetupPaste(msg(person(BOB), KEY, { dm: true })), false);
  assert.equal(await bot.takeSetupPaste(msg(person(ALICE), KEY)), false, 'in a channel');
  assert.equal(bot.store.connect.size, 0);
});

test('buttons: a stranger is refused before anything; outside a DM nothing happens', async () => {
  const bot = makeBot({ allowed: OWNER });
  const i = press(person(STRANGER), 'setup:connect');
  await bot.onSetupButton(i);
  assert.deepEqual(i.calls, [['reply', { content: ACCESS_REFUSAL, flags: 64 }]]);
  assert.equal(bot.setupFlow.isWaiting(STRANGER), false);
  const g = press(person(OWNER), 'setup:connect', { guildId: 'g1' });
  await bot.onSetupButton(g);
  assert.match(g.calls[0][1].content, /Setup happens in DMs/);
  assert.equal(bot.setupFlow.isWaiting(OWNER), false);
  // Not a setup button: left alone.
  const other = press(person(OWNER), 'something:else');
  await bot.onSetupButton(other);
  assert.deepEqual(other.calls, []);
});

test('no MASTER_ENCRYPTION_KEY: the button refuses and nothing is stored', async () => {
  const bot = makeBot({ enc: false });
  const alice = person(ALICE);
  const i = press(alice, 'setup:connect');
  await bot.onSetupButton(i);
  assert.match(edited(i).content, /MASTER_ENCRYPTION_KEY/);
  assert.equal(await bot.takeSetupPaste(msg(alice, KEY, { dm: true })), false);
  assert.equal(bot.store.connect.size, 0);
});
