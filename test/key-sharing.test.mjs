// Sharing your own AI key with specific people: see key-sharing.js.
// Shared byte-for-byte between TeleCentaur and DiscoCentaur.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createSecretBox } from '../secrets.js';
import {
  SHAREABLE_PROVIDERS, shareableProvider, parseShareArgs, relinkEndsShares, sharedKeyLog,
  createKeySharing, formatShareList, sharedWithYouText, shareEndedText, ensureShareTable,
  hashShareCode, SHARE_LINK_CODE_RE,
} from '../key-sharing.js';

const ALICE = '111', BOB = '222', CAROL = '333', DAVE = '444', BOT = '999';
const ALICE_KEY = 'sk-ant-alice-SECRET-0000000000000000';
const CAROL_KEY = 'sk-ant-carol-SECRET-1111111111111111';
const BOB_KEY = 'sk-ant-bob-SECRET-2222222222222222';

// A store like the bots': user_llm_keys holding encrypted keys.
function setup({ allowed = null } = {}) {
  const db = new DatabaseSync(':memory:');
  const box = createSecretBox('11'.repeat(32), { logger: { error() {} } });
  db.exec(`CREATE TABLE user_llm_keys (user_id TEXT NOT NULL, provider TEXT NOT NULL, api_key TEXT NOT NULL, model TEXT, PRIMARY KEY (user_id, provider))`);
  const link = (u, p, k, model = null) => db.prepare(`INSERT INTO user_llm_keys VALUES (?, ?, ?, ?)
    ON CONFLICT(user_id, provider) DO UPDATE SET api_key = excluded.api_key, model = excluded.model`).run(u, p, box.encrypt(k), model);
  const unlink = (u, p) => db.prepare('DELETE FROM user_llm_keys WHERE user_id = ? AND provider = ?').run(u, p);
  const getOwnKey = (u, p) => {
    const row = db.prepare('SELECT api_key, model FROM user_llm_keys WHERE user_id = ? AND provider = ?').get(String(u), p);
    const apiKey = row ? box.decrypt(row.api_key) : null;
    return apiKey ? { provider: p, apiKey, model: row.model ?? null } : null;
  };
  let t = 1000;
  const sharing = createKeySharing({
    db, getOwnKey, allows: (id) => !allowed || allowed.has(String(id)), now: () => t++,
  });
  return { db, link, unlink, sharing };
}

// The chat's rule, as the bots apply it: own or shared key, else the host key
// only for people mayUseHostKey allows.
const keyForTurn = (sharing, userId, provider, { hostAllowed, hostKey = 'HOST' }) =>
  sharing.resolveKey(userId, provider) ?? (hostAllowed ? { provider, apiKey: hostKey, sharedFrom: null, host: true } : null);

test('only plain provider keys can be shared; nous is hermes', () => {
  assert.deepEqual(SHAREABLE_PROVIDERS, ['anthropic', 'openai', 'gemini', 'hermes', 'openrouter']);
  assert.equal(shareableProvider('NOUS'), 'hermes');
  assert.equal(shareableProvider('hermes'), 'hermes');
  for (const p of ['minds', 'bankr', 'connect', 'quidli', 'endpoint:rig', 'endpoint', 'custom', '', undefined]) {
    assert.equal(shareableProvider(p), null, String(p));
  }
  assert.deepEqual(parseShareArgs(' nous  @alice '), { provider: 'hermes', rawProvider: 'nous', who: '@alice' });
  assert.deepEqual(parseShareArgs('minds 123'), { provider: null, rawProvider: 'minds', who: '123' });
});

test('share, list and unshare', () => {
  const { link, sharing } = setup();
  link(ALICE, 'anthropic', ALICE_KEY);
  link(ALICE, 'hermes', 'nous-alice-SECRET', 'some/model:free');

  assert.deepEqual(sharing.share({ sharerId: ALICE, shareeId: BOB, provider: 'anthropic' }), { ok: true, renewed: false });
  assert.deepEqual(sharing.share({ sharerId: ALICE, shareeId: BOB, provider: 'anthropic' }), { ok: true, renewed: true });
  assert.equal(sharing.share({ sharerId: ALICE, shareeId: CAROL, provider: 'hermes' }).ok, true);

  assert.deepEqual(sharing.given(ALICE).map((g) => [g.provider, g.shareeId]), [['anthropic', BOB], ['hermes', CAROL]]);
  assert.deepEqual(sharing.received(BOB).map((r) => [r.provider, r.sharerId]), [['anthropic', ALICE]]);
  assert.deepEqual(sharing.received(ALICE), []);

  assert.equal(sharing.unshare({ sharerId: ALICE, shareeId: BOB, provider: 'anthropic' }), true);
  assert.equal(sharing.unshare({ sharerId: ALICE, shareeId: BOB, provider: 'anthropic' }), false);
  assert.equal(sharing.resolveKey(BOB, 'anthropic'), null);
  assert.deepEqual(sharing.received(BOB), []);
});

test('refuses: a key you have not linked, yourself, the bot, providers outside the list', () => {
  const { link, sharing } = setup();
  link(ALICE, 'anthropic', ALICE_KEY);
  link(ALICE, 'endpoint:rig', 'endpoint-SECRET');
  link(ALICE, 'minds', 'minds-SECRET');
  assert.deepEqual(sharing.share({ sharerId: ALICE, shareeId: BOB, provider: 'gemini' }), { ok: false, reason: 'no-key' });
  assert.deepEqual(sharing.share({ sharerId: ALICE, shareeId: ALICE, provider: 'anthropic' }), { ok: false, reason: 'self' });
  assert.deepEqual(sharing.share({ sharerId: ALICE, shareeId: BOT, provider: 'anthropic', botId: BOT }), { ok: false, reason: 'bot' });
  for (const p of ['endpoint:rig', 'minds', 'bankr', 'connect', null]) {
    assert.deepEqual(sharing.share({ sharerId: ALICE, shareeId: BOB, provider: p }), { ok: false, reason: 'provider' }, String(p));
  }
  assert.deepEqual(sharing.given(ALICE), []);
  // Even a hand-made row for an unshareable provider is never used.
  const { db, sharing: s2, link: l2 } = setup();
  l2(ALICE, 'endpoint:rig', 'endpoint-SECRET');
  db.prepare("INSERT INTO llm_key_shares (sharer_id, sharee_id, provider) VALUES (?, ?, 'endpoint:rig')").run(ALICE, BOB);
  assert.equal(s2.resolveKey(BOB, 'endpoint:rig'), null);
});

test('resolution: own key, then the most recent share, then the host key only if allowed', () => {
  const { link, sharing } = setup();
  link(ALICE, 'anthropic', ALICE_KEY);
  link(CAROL, 'anthropic', CAROL_KEY);

  // Nothing of their own or shared: the host key only for allowed people.
  assert.equal(keyForTurn(sharing, BOB, 'anthropic', { hostAllowed: false }), null);
  assert.equal(keyForTurn(sharing, BOB, 'anthropic', { hostAllowed: true }).host, true);

  // Shared: used, and it wins over the host key even for allowed people.
  sharing.share({ sharerId: ALICE, shareeId: BOB, provider: 'anthropic' });
  for (const hostAllowed of [false, true]) {
    const k = keyForTurn(sharing, BOB, 'anthropic', { hostAllowed });
    assert.equal(k.apiKey, ALICE_KEY);
    assert.equal(k.sharedFrom, ALICE);
  }

  // Two shares: the most recent one.
  sharing.share({ sharerId: CAROL, shareeId: BOB, provider: 'anthropic' });
  assert.equal(sharing.resolveKey(BOB, 'anthropic').sharedFrom, CAROL);
  sharing.share({ sharerId: ALICE, shareeId: BOB, provider: 'anthropic' }); // renewed: now the newest
  assert.equal(sharing.resolveKey(BOB, 'anthropic').sharedFrom, ALICE);

  // Their own key beats every share.
  link(BOB, 'anthropic', BOB_KEY);
  assert.deepEqual(sharing.resolveKey(BOB, 'anthropic'), { provider: 'anthropic', apiKey: BOB_KEY, model: null, sharedFrom: null });

  // A share for one provider never answers for another.
  assert.equal(keyForTurn(sharing, BOB, 'gemini', { hostAllowed: false }), null);
});

test('the sharer\'s stored model comes with the key', () => {
  const { link, sharing } = setup();
  link(ALICE, 'hermes', 'nous-alice-SECRET', 'vendor/model-x:free');
  sharing.share({ sharerId: ALICE, shareeId: BOB, provider: 'hermes' });
  assert.deepEqual(sharing.resolveKey(BOB, 'hermes'),
    { provider: 'hermes', apiKey: 'nous-alice-SECRET', model: 'vendor/model-x:free', sharedFrom: ALICE });
});

test('removing the key ends its shares; a share is never a copy', () => {
  const { link, unlink, sharing } = setup();
  link(ALICE, 'anthropic', ALICE_KEY);
  link(ALICE, 'gemini', 'gem-SECRET');
  link(CAROL, 'anthropic', CAROL_KEY);
  sharing.share({ sharerId: ALICE, shareeId: BOB, provider: 'anthropic' });
  sharing.share({ sharerId: ALICE, shareeId: DAVE, provider: 'anthropic' });
  sharing.share({ sharerId: ALICE, shareeId: BOB, provider: 'gemini' });
  sharing.share({ sharerId: CAROL, shareeId: DAVE, provider: 'anthropic' });
  sharing.share({ sharerId: ALICE, shareeId: DAVE, provider: 'anthropic' }); // newest for DAVE

  // The key is read at use time: gone from the store, gone for the sharee too,
  // and the next share applies.
  unlink(ALICE, 'anthropic');
  assert.equal(sharing.resolveKey(BOB, 'anthropic'), null);
  assert.equal(sharing.resolveKey(DAVE, 'anthropic').sharedFrom, CAROL);

  // And the bot ends the shares, telling it who lost access.
  assert.deepEqual(sharing.endShares(ALICE, 'anthropic').map((e) => e.shareeId).sort(), [BOB, DAVE]);
  assert.deepEqual(sharing.given(ALICE).map((g) => g.provider), ['gemini']);
  // Removing all keys ends every share.
  assert.deepEqual(sharing.endShares(ALICE).map((e) => [e.shareeId, e.provider]), [[BOB, 'gemini']]);
  assert.deepEqual(sharing.given(ALICE), []);
});

test('replacing a key ends its shares unless it is the same key', () => {
  assert.equal(relinkEndsShares({ apiKey: 'a' }, 'b'), true);
  assert.equal(relinkEndsShares({ apiKey: 'a' }, 'a'), false); // e.g. a new Nous model, same key
  assert.equal(relinkEndsShares(null, 'a'), true); // old key unreadable: treat as different
});

test('a private bot: a sharee the access gate refuses gets no shared key', () => {
  const { link, sharing } = setup({ allowed: new Set([ALICE, CAROL]) });
  link(ALICE, 'anthropic', ALICE_KEY);
  assert.equal(sharing.share({ sharerId: ALICE, shareeId: BOB, provider: 'anthropic' }).ok, true);
  assert.equal(sharing.resolveKey(BOB, 'anthropic'), null);
  assert.equal(keyForTurn(sharing, BOB, 'anthropic', { hostAllowed: false }), null);
  // Allowed people get it.
  sharing.share({ sharerId: ALICE, shareeId: CAROL, provider: 'anthropic' });
  assert.equal(sharing.resolveKey(CAROL, 'anthropic').sharedFrom, ALICE);
});

test('a share from someone the access gate now refuses is not used', () => {
  const allowed = new Set([ALICE, BOB]);
  const { link, sharing } = setup({ allowed });
  link(ALICE, 'anthropic', ALICE_KEY);
  sharing.share({ sharerId: ALICE, shareeId: BOB, provider: 'anthropic' });
  assert.equal(sharing.resolveKey(BOB, 'anthropic').sharedFrom, ALICE);
  allowed.delete(ALICE);
  assert.equal(sharing.resolveKey(BOB, 'anthropic'), null);
});

test('key material never appears in the list, the DMs or the log line', () => {
  const { link, sharing } = setup();
  link(ALICE, 'anthropic', ALICE_KEY);
  link(CAROL, 'hermes', CAROL_KEY, 'm');
  sharing.share({ sharerId: ALICE, shareeId: BOB, provider: 'anthropic' });
  sharing.share({ sharerId: CAROL, shareeId: ALICE, provider: 'hermes' });

  const names = { [ALICE]: '@alice (111)', [BOB]: '@bob (222)', [CAROL]: '@carol (333)' };
  const text = formatShareList({
    given: sharing.given(ALICE), received: sharing.received(ALICE),
    nameOf: (id) => names[id], footer: 'Share: /llm_share <provider>',
  });
  assert.match(text, /You share your key with:\n• anthropic: @bob \(222\)/);
  assert.match(text, /Shared with you:\n• nous: @carol \(333\)/);
  const k = sharing.resolveKey(ALICE, 'hermes');
  const log = sharedKeyLog(ALICE, k, 'chat');
  assert.equal(log, '[llm-share] user=111 provider=hermes usingSharedKeyFrom=333 (chat)');
  assert.equal(sharedKeyLog(ALICE, sharing.resolveKey(ALICE, 'anthropic')), null); // own key: nothing to mark
  const dms = [sharedWithYouText({ sharerName: '@alice', provider: 'anthropic' }),
    shareEndedText({ sharerName: '@alice', provider: 'hermes', why: 'removed' })];
  for (const s of [text, log, ...dms]) {
    for (const secret of [ALICE_KEY, CAROL_KEY, 'SECRET', 'sk-']) assert.ok(!s.includes(secret), `${secret} leaked in: ${s}`);
  }
  assert.equal(formatShareList({ given: [], received: [], footer: 'Share: !llm-share <provider> @teammate' }),
    'You don\'t share any of your keys.\n\nNobody shares a key with you.\n\nShare: !llm-share <provider> @teammate');
});

test('the table is created safely on an existing database', () => {
  const db = new DatabaseSync(':memory:');
  ensureShareTable(db);
  db.prepare('INSERT INTO llm_key_shares (sharer_id, sharee_id, provider) VALUES (?, ?, ?)').run(ALICE, BOB, 'anthropic');
  ensureShareTable(db); // second start: no error, rows kept
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM llm_key_shares').get().n, 1);
  assert.ok(db.prepare('SELECT created_at FROM llm_key_shares').get().created_at > 0);
});

// ── Share links ──────────────────────────────────────────────────────────────

function linkSetup(opts) {
  const env = setup(opts);
  let t = 1000;
  const codes = ['code_AAAAAAAAAAAAAAAAAAAAAAAA', 'code_BBBBBBBBBBBBBBBBBBBBBBBB', 'code_CCCCCCCCCCCCCCCCCCCCCCCC'];
  const getOwnKey = (u, p) => {
    const row = env.db.prepare('SELECT api_key FROM user_llm_keys WHERE user_id = ? AND provider = ?').get(String(u), p);
    return row ? { apiKey: 'decrypted', model: null } : null;
  };
  const sharing = createKeySharing({
    db: env.db, getOwnKey, allows: (id) => !opts?.allowed || opts.allowed.has(String(id)),
    now: () => t, newCode: () => codes.shift(),
  });
  return { ...env, sharing, advance: (s) => { t += s; } };
}

test('share link: created for a key you have, accepted once by whoever taps it', () => {
  const { link, sharing } = linkSetup();
  link(ALICE, 'anthropic', ALICE_KEY);
  assert.deepEqual(sharing.createLink({ sharerId: ALICE, provider: 'gemini' }), { ok: false, reason: 'no-key' });
  assert.deepEqual(sharing.createLink({ sharerId: ALICE, provider: 'minds' }), { ok: false, reason: 'provider' });
  const l = sharing.createLink({ sharerId: ALICE, provider: 'anthropic' });
  assert.equal(l.ok, true);
  assert.equal(l.expiresAt - 1000, 24 * 60 * 60);
  assert.deepEqual(sharing.redeemLink({ code: l.code, userId: BOB }), { ok: true, sharerId: ALICE, provider: 'anthropic', renewed: false });
  assert.equal(sharing.resolveKey(BOB, 'anthropic').sharedFrom, ALICE);
  // Single use: a second tap, by anyone, does nothing.
  assert.deepEqual(sharing.redeemLink({ code: l.code, userId: CAROL }), { ok: false, reason: 'used' });
  assert.deepEqual(sharing.redeemLink({ code: l.code, userId: BOB }), { ok: false, reason: 'used' });
  assert.equal(sharing.resolveKey(CAROL, 'anthropic'), null);
});

test('share link: only a hash of the code is stored', () => {
  const { db, link, sharing } = linkSetup();
  link(ALICE, 'anthropic', ALICE_KEY);
  const { code } = sharing.createLink({ sharerId: ALICE, provider: 'anthropic' });
  const rows = db.prepare('SELECT * FROM llm_share_links').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].code_hash, hashShareCode(code));
  assert.ok(!JSON.stringify(rows).includes(code));
  assert.match(rows[0].code_hash, /^[0-9a-f]{64}$/);
});

test('share link: expired, unknown and malformed codes are refused', () => {
  const { link, sharing, advance } = linkSetup();
  link(ALICE, 'anthropic', ALICE_KEY);
  const { code } = sharing.createLink({ sharerId: ALICE, provider: 'anthropic' });
  advance(24 * 60 * 60);
  assert.deepEqual(sharing.redeemLink({ code, userId: BOB }), { ok: false, reason: 'expired' });
  assert.deepEqual(sharing.redeemLink({ code: 'code_ZZZZZZZZZZZZZZZZZZZZZZZZ', userId: BOB }), { ok: false, reason: 'unknown' });
  assert.deepEqual(sharing.redeemLink({ code: 'x', userId: BOB }), { ok: false, reason: 'unknown' });
  assert.deepEqual(sharing.redeemLink({ code: "'; DROP TABLE x; --", userId: BOB }), { ok: false, reason: 'unknown' });
  assert.equal(sharing.resolveKey(BOB, 'anthropic'), null);
});

test('share link: the sharer tapping it is refused and does not use it up', () => {
  const { link, sharing } = linkSetup();
  link(ALICE, 'anthropic', ALICE_KEY);
  const { code } = sharing.createLink({ sharerId: ALICE, provider: 'anthropic' });
  assert.deepEqual(sharing.redeemLink({ code, userId: ALICE }), { ok: false, reason: 'self' });
  assert.equal(sharing.redeemLink({ code, userId: BOB }).ok, true);
});

test('share link: refused once the sharer no longer has the key; removing the key cancels open links', () => {
  const { link, unlink, sharing } = linkSetup();
  link(ALICE, 'anthropic', ALICE_KEY);
  const a = sharing.createLink({ sharerId: ALICE, provider: 'anthropic' });
  unlink(ALICE, 'anthropic');
  assert.deepEqual(sharing.redeemLink({ code: a.code, userId: BOB }), { ok: false, reason: 'no-key' });
  link(ALICE, 'anthropic', 'sk-ant-alice-NEW-SECRET');
  sharing.endShares(ALICE, 'anthropic'); // what the bot does when a key is removed or replaced
  assert.deepEqual(sharing.redeemLink({ code: a.code, userId: BOB }), { ok: false, reason: 'unknown' });
  assert.equal(sharing.resolveKey(BOB, 'anthropic'), null);
});

test('share link: someone the access gate refuses gets nothing, and the link stays unused', () => {
  const { link, sharing } = linkSetup({ allowed: new Set([ALICE, CAROL]) });
  link(ALICE, 'anthropic', ALICE_KEY);
  const { code } = sharing.createLink({ sharerId: ALICE, provider: 'anthropic' });
  assert.deepEqual(sharing.redeemLink({ code, userId: BOB }), { ok: false, reason: 'not-allowed' });
  assert.deepEqual(sharing.given(ALICE), []);
  assert.equal(sharing.redeemLink({ code, userId: CAROL }).ok, true);
});

test('share link: real codes are random and fit a Telegram /start payload', () => {
  const { link, db } = setup();
  link(ALICE, 'anthropic', ALICE_KEY);
  const sharing = createKeySharing({ db, getOwnKey: () => ({ apiKey: 'k' }) });
  const a = sharing.createLink({ sharerId: ALICE, provider: 'anthropic' }).code;
  const b = sharing.createLink({ sharerId: ALICE, provider: 'anthropic' }).code;
  assert.notEqual(a, b);
  for (const c of [a, b]) {
    assert.match(c, SHARE_LINK_CODE_RE);
    assert.ok(`share_${c}`.length <= 64);
    assert.ok(c.length >= 22); // 18 random bytes
  }
});
