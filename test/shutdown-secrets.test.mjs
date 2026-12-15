/**
 * Graceful shutdown and stored-key decryption. Shared byte-for-byte with the
 * other bot (see scripts/shared-files.mjs).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createCipheriv, randomBytes } from 'node:crypto';

import { createShutdown } from '../shutdown.js';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createSecretBox, looksEncrypted, encryptPlaintextKeys } from '../secrets.js';

const quiet = () => {
  const lines = [];
  return { lines, log: (...a) => lines.push(a.join(' ')), error: (...a) => lines.push(a.join(' ')) };
};
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

// ── shutdown ─────────────────────────────────────────────────────────────────

test('shutdown stops intake first, waits for an in-flight drop, then exits 0', async () => {
  const order = [];
  const logger = quiet();
  const sd = createShutdown({ graceMs: 1000, logger, exit: (c) => order.push(`exit ${c}`) });
  sd.onStop(() => order.push('stop intake'));
  const drop = deferred();
  sd.track(drop.promise.then(() => order.push('drop done')), 'quidli_drop');

  const done = sd.shutdown('SIGINT');
  assert.equal(sd.stopping, true);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(order, ['stop intake'], 'does not exit while the drop is in flight');
  drop.resolve();
  await done;
  assert.deepEqual(order, ['stop intake', 'drop done', 'exit 0']);
  assert.match(logger.lines.at(-1), /clean exit/);
});

test('work started during the grace period is waited for too', async () => {
  const exits = [];
  const sd = createShutdown({ graceMs: 1000, logger: quiet(), exit: (c) => exits.push(c) });
  const first = deferred();
  const second = deferred();
  sd.track(first.promise.then(() => { sd.track(second.promise, 'follow-up'); }), 'first');
  const done = sd.shutdown('SIGTERM');
  first.resolve();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(exits, [], 'still waiting on the follow-up');
  second.resolve();
  await done;
  assert.deepEqual(exits, [0]);
});

test('a hung action does not block exit past the grace period', async () => {
  const logger = quiet();
  const exits = [];
  const sd = createShutdown({ graceMs: 30, logger, exit: (c) => exits.push(c) });
  sd.track(new Promise(() => {}), 'bankr_agent');
  await sd.shutdown('SIGINT');
  assert.deepEqual(exits, [0]);
  assert.match(logger.lines.join('\n'), /still running after 30 ms.*bankr_agent/);
});

test('a failed action and a failing stop hook still end in exit', async () => {
  const exits = [];
  const sd = createShutdown({ graceMs: 1000, logger: quiet(), exit: (c) => exits.push(c) });
  sd.onStop(() => { throw new Error('Bot is not running!'); });
  sd.track(Promise.reject(new Error('HTTP 500')), 'quidli_drop').catch(() => {});
  await sd.shutdown('SIGINT');
  assert.deepEqual(exits, [0]);
  assert.equal(sd.inflightCount, 0);
});

test('a second signal does not run shutdown twice', async () => {
  const proc = new EventEmitter();
  const exits = [];
  const sd = createShutdown({ graceMs: 1000, logger: quiet(), exit: (c) => exits.push(c) });
  let stops = 0;
  sd.onStop(() => { stops++; });
  sd.install(proc);
  proc.emit('SIGINT');
  proc.emit('SIGTERM');
  await sd.shutdown('again');
  assert.equal(stops, 1);
  assert.deepEqual(exits, [0]);
});

test('track returns the original promise result', async () => {
  const sd = createShutdown({ logger: quiet(), exit: () => {} });
  assert.equal(await sd.track(Promise.resolve(42)), 42);
  await assert.rejects(sd.track(Promise.reject(new Error('x'))), /x/);
});

// ── secrets ──────────────────────────────────────────────────────────────────

const KEY = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);

test('round-trips, and reads values written by the old in-bot encrypt()', () => {
  const box = createSecretBox(KEY, { logger: quiet() });
  const enc = box.encrypt('qk_live_123');
  assert.ok(looksEncrypted(enc));
  assert.equal(box.decrypt(enc), 'qk_live_123');

  // The exact format bot.js wrote before secrets.js existed.
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', Buffer.from(KEY, 'hex'), iv);
  const data = Buffer.concat([c.update('legacy-key', 'utf8'), c.final()]);
  const legacy = `${iv.toString('hex')}:${c.getAuthTag().toString('hex')}:${data.toString('hex')}`;
  assert.equal(box.decrypt(legacy), 'legacy-key');
});

test('plaintext stored before encryption was enabled passes through, colons included', () => {
  const box = createSecretBox(KEY, { logger: quiet() });
  assert.equal(box.decrypt('sk-plain'), 'sk-plain');
  assert.equal(box.decrypt('a:b:c'), 'a:b:c', 'three parts is not enough to be ciphertext');
  assert.equal(box.decrypt(''), null);
  assert.equal(box.decrypt(null), null);
});

test('a key encrypted under a different master key is null, logged once — never the ciphertext', () => {
  const enc = createSecretBox(OTHER, { logger: quiet() }).encrypt('secret');
  const logger = quiet();
  const box = createSecretBox(KEY, { logger });
  assert.equal(box.decrypt(enc), null);
  assert.equal(box.decrypt(enc), null);
  assert.equal(logger.lines.length, 1, 'one warning per stored value, not per message');
  assert.match(logger.lines[0], /MASTER_ENCRYPTION_KEY changed/);
  assert.ok(!logger.lines[0].includes(enc), 'the full ciphertext is not logged');
});

test('encrypted value with no master key set is null, not passed on as a key', () => {
  const enc = createSecretBox(KEY, { logger: quiet() }).encrypt('secret');
  const logger = quiet();
  const box = createSecretBox('', { logger });
  assert.equal(box.enabled, false);
  assert.equal(box.decrypt(enc), null);
  assert.match(logger.lines[0], /not set/);
  assert.equal(box.encrypt('x'), 'x', 'no key: stored as plaintext, as before');
});

test('a malformed master key fails at startup, not on the first /connect', () => {
  assert.throws(() => createSecretBox('abcd'), /64 hex characters/);
});

// ── encrypting keys saved before MASTER_ENCRYPTION_KEY was set ──────────────

const keyDb = () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE user_keys (user_id TEXT PRIMARY KEY, api_key TEXT NOT NULL DEFAULT \'\', bankr_api_key TEXT)');
  db.exec('CREATE TABLE user_llm_keys (user_id TEXT, provider TEXT, api_key TEXT NOT NULL, PRIMARY KEY (user_id, provider))');
  return db;
};
const TARGETS = [
  { table: 'user_keys', column: 'api_key' },
  { table: 'user_keys', column: 'bankr_api_key' },
  { table: 'user_llm_keys', column: 'api_key' },
];

test('plaintext keys are encrypted in place, already-encrypted and empty ones left alone', () => {
  const box = createSecretBox(KEY, { logger: quiet() });
  const db = keyDb();
  const already = box.encrypt('qk_already');
  db.prepare('INSERT INTO user_keys VALUES (?, ?, ?)').run('1', 'qk_plain', null);
  db.prepare('INSERT INTO user_keys VALUES (?, ?, ?)').run('2', already, 'bk_plain');
  db.prepare('INSERT INTO user_keys VALUES (?, ?, ?)').run('3', '', null);
  db.prepare('INSERT INTO user_llm_keys VALUES (?, ?, ?)').run('1', 'anthropic', 'sk-ant-plain');

  assert.equal(encryptPlaintextKeys(db, box, TARGETS), 3);

  const rows = db.prepare('SELECT * FROM user_keys ORDER BY user_id').all();
  assert.ok(looksEncrypted(rows[0].api_key));
  assert.equal(box.decrypt(rows[0].api_key), 'qk_plain');
  assert.equal(rows[1].api_key, already, 'an encrypted value is not re-encrypted');
  assert.equal(box.decrypt(rows[1].bankr_api_key), 'bk_plain');
  assert.equal(rows[2].api_key, '', 'an empty slot stays empty');
  assert.equal(rows[2].bankr_api_key, null);
  assert.equal(box.decrypt(db.prepare('SELECT api_key FROM user_llm_keys').get().api_key), 'sk-ant-plain');

  assert.equal(encryptPlaintextKeys(db, box, TARGETS), 0, 'a second run changes nothing');
});

test('no master key: nothing is touched', () => {
  const db = keyDb();
  db.prepare('INSERT INTO user_keys VALUES (?, ?, ?)').run('1', 'qk_plain', null);
  assert.equal(encryptPlaintextKeys(db, createSecretBox('', { logger: quiet() }), TARGETS), 0);
  assert.equal(db.prepare('SELECT api_key FROM user_keys').get().api_key, 'qk_plain');
});

test('a failure part-way rolls everything back', () => {
  const box = createSecretBox(KEY, { logger: quiet() });
  const db = keyDb();
  db.prepare('INSERT INTO user_keys VALUES (?, ?, ?)').run('1', 'qk_plain', null);
  assert.throws(() => encryptPlaintextKeys(db, box, [...TARGETS, { table: 'missing_table', column: 'api_key' }]));
  assert.equal(db.prepare('SELECT api_key FROM user_keys').get().api_key, 'qk_plain');
});

test('no copy of the old plaintext is left in the database file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'keys-'));
  try {
    const file = join(dir, 'users.db');
    const box = createSecretBox(KEY, { logger: quiet() });
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE user_keys (user_id TEXT PRIMARY KEY, api_key TEXT NOT NULL DEFAULT \'\', bankr_api_key TEXT)');
    db.exec('CREATE TABLE user_llm_keys (user_id TEXT, provider TEXT, api_key TEXT NOT NULL, PRIMARY KEY (user_id, provider))');
    const plain = Array.from({ length: 5 }, (_, i) => `qk_plaintext_marker_${i}_${'x'.repeat(40)}`);
    plain.forEach((k, i) => db.prepare('INSERT INTO user_keys VALUES (?, ?, ?)').run(String(i), k, null));
    assert.equal(encryptPlaintextKeys(db, box, TARGETS), 5);
    db.close();
    const bytes = readFileSync(file);
    for (const k of plain) assert.ok(!bytes.includes(Buffer.from(k)), 'plaintext still in the file');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
