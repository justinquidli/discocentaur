// The guided setup (onboarding.js): what the checklist says in every state,
// the paste-a-key step behind each button, and the once-a-day automatic
// prompt. Network checks are stand-ins; no request leaves the test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  setupState, checklistView, checklistLines, checklistButtons, aiMenuView, pastePrompt, handoffText,
  createSetupFlow, createAutoPrompt, extractKey, redactKey, mayHoldKey, AI_CHOICES, PASTE_WAIT_MS, WELCOME_INTRO,
} from '../onboarding.js';
import { NO_MASTER_KEY_REPLY, HOST_ACCESS_NOTE } from '../secrets.js';

const ids = (view) => view.buttons.flat().map((b) => b.id);

// ─── The checklist ───────────────────────────────────────────────────────────

test('checklist: every combination of Connect, AI and Bankr', () => {
  const connects = { linked: /✅ Connect: linked/, host: /✅ Connect: uses this bot's key/, missing: /❌ Connect: not linked/ };
  const ais = {
    own: [{ ownAi: ['gemini'] }, /✅ AI: your own Gemini key$/m],
    shared: [{ sharedAi: [{ provider: 'anthropic', sharerName: '@bob (42)' }] }, /✅ AI: Anthropic, shared by @bob \(42\)/],
    host: [{ hostAi: true }, /✅ AI: uses this bot's AI/],
    missing: [{}, /❌ AI: not set up/],
  };
  for (const [connect, connectRe] of Object.entries(connects)) {
    for (const [aiKind, [aiFacts, aiRe]] of Object.entries(ais)) {
      for (const bankr of [true, false]) {
        const state = setupState({ connect, bankr, ...aiFacts });
        const view = checklistView(state);
        const what = `${connect}/${aiKind}/bankr=${bankr}`;
        assert.match(view.text, connectRe, what);
        assert.match(view.text, aiRe, what);
        assert.match(view.text, bankr ? /✅ Bankr: linked/ : /➖ Bankr \(optional\): not linked/, what);
        // A button for each missing item, and none for what's done.
        assert.equal(ids(view).includes('setup:connect'), connect === 'missing', what);
        assert.equal(ids(view).includes('setup:ai'), aiKind === 'missing', what);
        assert.equal(ids(view).includes('setup:bankr'), !bankr, what);
        const ready = connect !== 'missing' && aiKind !== 'missing';
        assert.equal(state.ready, ready, what);
        assert.match(view.text, ready ? /You're all set/ : /Tap a button/, what);
        assert.equal(state.newcomer, connect === 'missing' && aiKind === 'missing' && !bankr, what);
      }
    }
  }
});

test('checklist: own keys win over a shared key, a shared key over the bot\'s AI', () => {
  const s = setupState({ ownAi: ['openrouter', 'anthropic'], sharedAi: [{ provider: 'gemini', sharerName: 'x' }], hostAi: true });
  assert.deepEqual(s.ai, { kind: 'own', providers: ['anthropic', 'openrouter'] });
  assert.match(checklistLines(s)[1], /your own Anthropic and OpenRouter keys/);
  assert.equal(setupState({ sharedAi: [{ provider: 'gemini', sharerName: 'x' }], hostAi: true }).ai.kind, 'shared');
  // "Uses this bot's AI" only ever comes from hostAi, which the bot sets from mayUseHostKey.
  assert.equal(setupState({}).ai.kind, 'missing');
  assert.equal(setupState({ hostAi: false }).ai.kind, 'missing');
});

test('checklist: an unknown connect value counts as not linked', () => {
  assert.equal(setupState({ connect: 'weird' }).connect, 'missing');
});

test('the AI menu offers the five providers, Nous Portal marked free', () => {
  const v = aiMenuView();
  assert.deepEqual(ids(v), [...AI_CHOICES.map((c) => `setup:ai:${c.id}`), 'setup:show']);
  assert.match(v.buttons.flat().find((b) => b.id === 'setup:ai:hermes').label, /free tier/);
});

test('paste prompts say where to get the key, and that the message is deleted (Telegram) or should be (Discord)', () => {
  const c = pastePrompt('connect', null, 'telegram');
  assert.match(c, /1\. Go to https:\/\/connect\.quidli\.xyz\/payouts and tap Enable API access/);
  assert.match(c, /2\. Turn on Enable payouts/);
  assert.match(c, /3\. Add tokens and gas to your Agent wallet/);
  assert.doesNotMatch(c, /Smart Send|Connect wallet/);
  assert.match(c, /Then paste your key here/);
  assert.match(c, /delete your message right after/);
  assert.match(pastePrompt('connect', null, 'discord'), /Discord won't let me delete it/);
  for (const ch of AI_CHOICES) assert.ok(pastePrompt('ai', ch.id, 'telegram').includes(ch.where), ch.id);
  assert.match(pastePrompt('ai', 'hermes', 'telegram'), /free tier/);
  assert.match(pastePrompt('bankr', null, 'telegram'), /optional/);
  assert.match(pastePrompt('bankr', null, 'telegram'), /bankr\.bot\/api/);
});

test('handoff from a group or server channel', () => {
  assert.equal(handoffText({ platform: 'discord', sent: true }), 'I\'ve DMed you a quick setup.');
  assert.match(handoffText({ platform: 'discord', sent: false }), /DMs are closed[\s\S]*Privacy Settings[\s\S]*!setup/);
  assert.match(handoffText({ platform: 'telegram', sent: false, startLink: 'https://t.me/x?start=setup' }), /https:\/\/t\.me\/x\?start=setup[\s\S]*Start/);
});

// ─── Pasting a key ───────────────────────────────────────────────────────────

const KEY = 'qk_live_SECRET_abcdefghijklmnop';
const AIKEY = 'sk-ant-SECRET-0123456789abcdef';

function harness({ platform = 'telegram', enc = true, results = {}, throwOn = null } = {}) {
  const t = { now: 1_000_000 };
  const facts = new Map();
  const saved = [];
  const checked = [];
  const logs = [];
  const log = { log: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')), error: (...a) => logs.push(a.join(' ')) };
  const run = async (kind, key, provider) => {
    checked.push({ kind, provider, key });
    if (throwOn === kind) throw new TypeError('fetch failed');
    const r = results[kind] ?? { ok: true };
    return typeof r === 'function' ? r(key) : r;
  };
  const flow = createSetupFlow({
    platform,
    encKeyEnabled: () => enc,
    now: () => t.now,
    log,
    facts: async (uid) => facts.get(uid) ?? {},
    check: { connect: (k) => run('connect', k), ai: (p, k) => run('ai', k, p), bankr: (k) => run('bankr', k) },
    save: async (uid, item) => {
      saved.push({ uid, ...item });
      const f = facts.get(uid) ?? {};
      if (item.kind === 'connect') f.connect = 'linked';
      if (item.kind === 'ai') f.ownAi = [...(f.ownAi ?? []), item.provider];
      if (item.kind === 'bankr') f.bankr = true;
      facts.set(uid, f);
      return item.kind === 'connect' ? { followUps: ['guard question'] } : { note: '' };
    },
  });
  const scrubs = [];
  const scrub = (ok = true) => async () => { scrubs.push(ok); return ok; };
  return { flow, t, facts, saved, checked, logs, scrubs, scrub };
}

const allText = (out) => (out?.views ?? []).map((v) => v.text).join('\n');

test('paste to link: Connect key, valid', async () => {
  const h = harness({ results: { connect: { ok: true, username: 'ana', smartSendWallet: '0xabc' } } });
  const prompt = await h.flow.press('1', 'setup:connect');
  assert.match(prompt.text, /Then paste your key here/);
  assert.deepEqual(ids(prompt), ['setup:cancel']);
  assert.equal(h.flow.isWaiting('1'), true);
  const out = await h.flow.receive('1', `  ${KEY}\n`, { scrub: h.scrub(true) });
  assert.deepEqual(h.scrubs, [true], 'the message is deleted, once');
  assert.deepEqual(h.checked, [{ kind: 'connect', provider: undefined, key: KEY }]);
  assert.deepEqual(h.saved.map(({ uid, kind, key }) => ({ uid, kind, key })), [{ uid: '1', kind: 'connect', key: KEY }]);
  const text = allText(out);
  assert.match(text, /✅ Connect linked \(ana\)/);
  assert.match(text, /✅ Connect: linked/, 'the updated checklist follows');
  assert.ok(text.includes(HOST_ACCESS_NOTE));
  assert.match(text, /I deleted your message/);
  assert.equal(out.views.at(-1).text, 'guard question', 'what /connect asks next still gets asked');
  assert.equal(h.flow.isWaiting('1'), false, 'done waiting');
  assert.equal(await h.flow.receive('1', 'send 5 usdc to bob'), null, 'the next message is just a message');
});

test('paste to link: Connect without payouts on says to turn on Enable payouts', async () => {
  const h = harness({ results: { connect: { ok: true, username: null, smartSendWallet: null } } });
  await h.flow.press('1', 'setup:connect');
  assert.match(allText(await h.flow.receive('1', KEY)), /turn on Enable payouts at https:\/\/connect\.quidli\.xyz\/payouts and add tokens and gas to your Agent wallet/);
});

test('paste to link: each AI provider, checked and stored with its provider', async () => {
  for (const { id, name } of AI_CHOICES) {
    const h = harness({ results: { ai: { ok: true, model: id === 'hermes' ? 'm/free' : undefined } } });
    assert.deepEqual(ids(await h.flow.press('1', 'setup:ai')), [...AI_CHOICES.map((c) => `setup:ai:${c.id}`), 'setup:show']);
    await h.flow.press('1', `setup:ai:${id}`);
    const out = await h.flow.receive('1', AIKEY, { scrub: h.scrub() });
    assert.equal(h.saved[0].provider, id);
    assert.equal(h.saved[0].key, AIKEY);
    assert.equal(h.saved[0].model, id === 'hermes' ? 'm/free' : null);
    assert.equal(h.checked[0].provider, id);
    assert.match(allText(out), new RegExp(`Your ${name} key works`));
    assert.match(allText(out), /Want your team to use it too\? \/llm_share /, 'suggests sharing');
  }
  const d = harness({ platform: 'discord' });
  await d.flow.press('1', 'setup:ai:hermes');
  assert.match(allText(await d.flow.receive('1', AIKEY)), /!llm-share nous @teammate/);
});

test('paste to link: Bankr', async () => {
  const h = harness();
  const p = await h.flow.press('1', 'setup:bankr');
  assert.match(p.text, /optional/);
  const out = await h.flow.receive('1', `"${KEY}"`, { scrub: h.scrub() });
  assert.equal(h.saved[0].kind, 'bankr');
  assert.equal(h.saved[0].key, KEY, 'quotes around a pasted key are removed');
  assert.match(allText(out), /✅ Bankr linked/);
});

test('paste to link: an invalid key says why and keeps waiting', async () => {
  const h = harness({ results: { connect: { ok: false, why: 'Connect rejected this key.' } } });
  await h.flow.press('1', 'setup:connect');
  const out = await h.flow.receive('1', KEY, { scrub: h.scrub() });
  assert.match(allText(out), /That key didn't work\. Connect rejected this key\./);
  assert.deepEqual(ids(out.views[0]), ['setup:cancel']);
  assert.deepEqual(h.saved, []);
  assert.equal(h.flow.isWaiting('1'), true, 'still waiting for a good one');
  assert.deepEqual(h.scrubs, [true], 'an invalid key is deleted too');
  h.t.now += PASTE_WAIT_MS - 1000;
  assert.equal(h.flow.isWaiting('1'), true, 'a failed try restarts the 10 minutes');
});

test('paste to link: a checker that can\'t be reached is not a bad key', async () => {
  const h = harness({ throwOn: 'ai' });
  await h.flow.press('1', 'setup:ai:openai');
  const out = await h.flow.receive('1', AIKEY);
  assert.match(allText(out), /couldn't reach OpenAI/);
  assert.equal(h.flow.isWaiting('1'), true);
  assert.deepEqual(h.saved, []);
});

test('paste to link: not a key → ask again, nothing checked, nothing deleted', async () => {
  const h = harness();
  await h.flow.press('1', 'setup:connect');
  const out = await h.flow.receive('1', 'where do I find it?', { scrub: h.scrub() });
  assert.match(allText(out), /doesn't look like a key/);
  assert.deepEqual(h.checked, []);
  assert.deepEqual(h.scrubs, [], 'a message with nothing key-like is left alone');
  assert.equal(h.flow.isWaiting('1'), true);
});

test('paste to link: a command while waiting runs as usual, and the wait goes on', async () => {
  const h = harness();
  await h.flow.press('1', 'setup:connect');
  assert.equal(await h.flow.receive('1', '/balance'), null);
  assert.equal(await h.flow.receive('1', '!balance'), null);
  assert.equal(h.flow.isWaiting('1'), true);
});

test('paste to link: Cancel', async () => {
  const h = harness();
  await h.flow.press('1', 'setup:connect');
  const v = await h.flow.press('1', 'setup:cancel');
  assert.match(v.text, /nothing was saved/);
  assert.match(v.text, /❌ Connect: not linked/, 'back to the checklist');
  assert.equal(h.flow.isWaiting('1'), false);
  assert.equal(await h.flow.receive('1', KEY), null, 'a key after Cancel is not taken');
  assert.doesNotMatch((await h.flow.press('1', 'setup:cancel')).text, /nothing was saved/, 'a stale Cancel just shows the checklist');
  assert.deepEqual(h.saved, []);
});

test('paste to link: Cancel while the key is being checked stores nothing', async () => {
  let release;
  const h = harness();
  const flow = createSetupFlow({
    facts: async () => ({}), save: async (...a) => { h.saved.push(a); return {}; }, log: { log() {}, warn() {} },
    check: { connect: () => new Promise((r) => { release = r; }) },
  });
  await flow.press('1', 'setup:connect');
  const pending = flow.receive('1', KEY);
  await new Promise((r) => setImmediate(r));
  assert.match(allText(await flow.receive('1', KEY)), /Still checking/, 'a second paste mid-check waits');
  await flow.press('1', 'setup:cancel');
  release({ ok: true });
  assert.match(allText(await pending), /wasn't saved/);
  assert.deepEqual(h.saved, []);
});

test('paste to link: after 10 minutes the wait ends; a late key is not stored or sent on', async () => {
  const h = harness();
  await h.flow.press('1', 'setup:connect');
  h.t.now += PASTE_WAIT_MS;
  assert.equal(h.flow.isWaiting('1'), false);
  assert.equal(h.flow.hasPending('1'), true);
  const out = await h.flow.receive('1', KEY, { scrub: h.scrub() });
  assert.match(allText(out), /stopped waiting/);
  assert.deepEqual(h.scrubs, [true], 'deleted, so the key isn\'t left in the chat');
  assert.deepEqual(h.checked, []);
  assert.deepEqual(h.saved, []);
  assert.equal(h.flow.hasPending('1'), false);
  // A late ordinary message is just a message.
  await h.flow.press('2', 'setup:connect');
  h.t.now += PASTE_WAIT_MS;
  assert.equal(await h.flow.receive('2', 'hello there'), null);
});

test('paste to link: one person\'s wait is never used for anyone else', async () => {
  const h = harness();
  await h.flow.press('alice', 'setup:connect');
  assert.equal(h.flow.isWaiting('bob'), false);
  assert.equal(await h.flow.receive('bob', KEY), null, 'bob\'s message is not taken as alice\'s key');
  assert.deepEqual(h.saved, []);
  const out = await h.flow.receive('alice', KEY);
  assert.ok(out);
  assert.deepEqual(h.saved.map((s) => s.uid), ['alice']);
});

test('no MASTER_ENCRYPTION_KEY: the buttons refuse up front and nothing is stored', async () => {
  const h = harness({ enc: false });
  for (const id of ['setup:connect', 'setup:bankr', 'setup:ai:gemini']) {
    const v = await h.flow.press('1', id);
    assert.equal(v.text, NO_MASTER_KEY_REPLY, id);
    assert.equal(h.flow.isWaiting('1'), false, id);
  }
  // Key removed between the tap and the paste.
  let enc = true;
  const flow = createSetupFlow({ encKeyEnabled: () => enc, facts: async () => ({}), check: { connect: async () => ({ ok: true }) }, save: async () => { throw new Error('must not save'); }, log: { log() {} } });
  await flow.press('1', 'setup:connect');
  enc = false;
  const out = await flow.receive('1', KEY, { scrub: async () => true });
  assert.ok(allText(out).startsWith(NO_MASTER_KEY_REPLY));
  assert.match(allText(out), /I deleted your message/);
});

test('unknown buttons are ignored; Back shows the checklist', async () => {
  const h = harness();
  assert.equal(await h.flow.press('1', 'agentnew:x:y'), null);
  assert.equal(await h.flow.press('1', 'setup:ai:minds'), null);
  assert.equal(await h.flow.press('1', 'setup:nope'), null);
  assert.match((await h.flow.press('1', 'setup:show')).text, /❌ Connect/);
  const intro = await h.flow.checklist('1', { intro: WELCOME_INTRO });
  assert.ok(intro.text.startsWith(WELCOME_INTRO));
});

test('Discord: the reply asks them to delete the key themselves', async () => {
  const h = harness({ platform: 'discord' });
  await h.flow.press('1', 'setup:connect');
  const out = await h.flow.receive('1', KEY, { scrub: h.scrub(false) });
  assert.match(allText(out), /Discord won't let me delete your message/);
});

test('Telegram: when deleting fails, it says so', async () => {
  const h = harness();
  await h.flow.press('1', 'setup:connect');
  assert.match(allText(await h.flow.receive('1', KEY, { scrub: h.scrub(false) })), /couldn't delete your message/);
});

test('no key material in any reply or log line, even when a checker echoes it', async () => {
  // As a provider might: the key in full, and a masked copy.
  const echo = (key) => ({ ok: false, why: `Incorrect API key provided: ${key}. Also ${key.slice(0, 8)}***${key.slice(-4)}.` });
  for (const results of [{}, { ai: echo, connect: echo, bankr: echo }]) {
    const h = harness({ results });
    const texts = [];
    for (const [button, key] of [['setup:connect', KEY], ['setup:ai:anthropic', AIKEY], ['setup:bankr', KEY]]) {
      texts.push((await h.flow.press('1', button)).text);
      const out = await h.flow.receive('1', `here: ${key}`);
      texts.push(allText(out));
      await h.flow.press('1', 'setup:cancel');
    }
    const everything = texts.join('\n') + h.logs.join('\n');
    for (const secret of [KEY, AIKEY, 'SECRET', '***']) assert.ok(!everything.includes(secret), `${secret} leaked (${JSON.stringify(results)})`);
    assert.ok(h.logs.length > 0, 'it does log what happened');
  }
});

test('a failure while storing is reported, logged without the key, and nothing claims success', async () => {
  const logs = [];
  const flow = createSetupFlow({
    facts: async () => ({}), check: { connect: async () => ({ ok: true }) },
    save: async (_u, { key }) => { throw new Error(`SQLITE_BUSY while writing ${key}`); },
    log: { log: (t) => logs.push(t), error: (t) => logs.push(t), warn: (t) => logs.push(t) },
  });
  await flow.press('1', 'setup:connect');
  const out = await flow.receive('1', KEY);
  assert.match(allText(out), /couldn't save it/);
  assert.doesNotMatch(allText(out), /✅/);
  assert.ok(logs.some((l) => /could not store a connect key: SQLITE_BUSY/.test(l)));
  assert.ok(!logs.join('\n').includes(KEY));
});

test('extractKey / mayHoldKey / redactKey', () => {
  assert.equal(extractKey(`  ${KEY}  `), KEY);
  assert.equal(extractKey(`\`${KEY}\``), KEY);
  assert.equal(extractKey(`<${KEY}>`), KEY);
  assert.equal(extractKey(`my key is ${KEY}`), KEY);
  assert.equal(extractKey('short'), null);
  assert.equal(extractKey(`${KEY} ${AIKEY}`), null, 'two keys: unclear which');
  assert.equal(mayHoldKey('hi there'), false);
  assert.equal(mayHoldKey(`x ${KEY}`), true);
  assert.equal(redactKey(`bad ${KEY}!`, KEY), 'bad [your key]!');
  assert.equal(redactKey('no key here', KEY), 'no key here');
});

// ─── The automatic prompt ────────────────────────────────────────────────────

test('automatic prompt: once per person per day, and it survives a restart', () => {
  const db = new DatabaseSync(':memory:');
  let t = 1_000_000;
  const a = createAutoPrompt({ db, now: () => t });
  assert.equal(a.claim('1'), true);
  assert.equal(a.claim('1'), false);
  assert.equal(a.claim('2'), true, 'per person');
  t += 23 * 3600;
  assert.equal(a.claim('1'), false, 'not again the same day');
  const restarted = createAutoPrompt({ db, now: () => t });
  assert.equal(restarted.claim('1'), false, 'a restart does not reset it');
  t += 3600;
  assert.equal(restarted.claim('1'), true, 'a day later, once more');
});
