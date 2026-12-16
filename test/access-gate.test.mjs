import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAllowedUsers, refusalText, createAccessGate, REFUSAL_COOLDOWN_MS } from '../access-gate.js';

test('allowlist: parsed from a comma list; empty means everyone; the owner is always on a set list', () => {
  assert.deepEqual([...parseAllowedUsers(' 1, 2 ,,3 ')], ['1', '2', '3']);
  assert.equal(parseAllowedUsers('').size, 0);
  assert.equal(parseAllowedUsers(undefined).size, 0);
  assert.equal(parseAllowedUsers('', '9').size, 0, 'an empty list stays open to everyone');
  assert.ok(parseAllowedUsers('1', '9').has('9'));
  const open = createAccessGate({ allowed: parseAllowedUsers('') });
  assert.equal(open.restricted, false);
  assert.ok(open.allows('anyone'));
  const closed = createAccessGate({ allowed: parseAllowedUsers('1,2') });
  assert.equal(closed.restricted, true);
  assert.ok(closed.allows(1) && closed.allows('2'));
  assert.equal(closed.allows('3'), false);
});

test('refusal: says how to get your own copy and nothing about this one', () => {
  const t = refusalText({ name: 'TeleCentaur', url: 'https://github.com/justinquidli/telecentaur#setup', minutes: 10 });
  assert.equal(t, 'This is a private copy of TeleCentaur, open only to people its owner has added. '
    + 'To use it yourself, set up your own copy (about 10 minutes): https://github.com/justinquidli/telecentaur#setup');
  assert.doesNotMatch(t, /\d{5,}|@\w|ALLOWED|key/i);
});

test('refusal timing: DMs always; elsewhere only when addressed, once per person per hour', () => {
  let now = 0;
  const gate = createAccessGate({ allowed: new Set(['1']), now: () => now });
  assert.equal(gate.shouldTell('2', { dm: true }), true);
  assert.equal(gate.shouldTell('2', { dm: true }), true);
  assert.equal(gate.shouldTell('2', { addressed: false }), false);
  assert.equal(gate.shouldTell('2', { addressed: true }), true);
  assert.equal(gate.shouldTell('2', { addressed: true }), false);
  assert.equal(gate.shouldTell('3', { addressed: true }), true, 'each person has their own hour');
  now = REFUSAL_COOLDOWN_MS - 1;
  assert.equal(gate.shouldTell('2', { addressed: true }), false);
  now = REFUSAL_COOLDOWN_MS;
  assert.equal(gate.shouldTell('2', { addressed: true }), true);
});
