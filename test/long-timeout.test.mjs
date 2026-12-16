import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setLongTimeout, MAX_TIMEOUT_MS } from '../long-timeout.js';

// A fake timer that records each delay and runs callbacks on demand.
function fakeTimer() {
  const calls = [];
  const timer = (fn, ms) => { calls.push({ fn, ms }); return calls.length; };
  return { calls, timer, runNext: () => calls[calls.length - 1].fn() };
}

test('short delays are a single setTimeout', () => {
  const t = fakeTimer(); let fired = false;
  setLongTimeout(() => { fired = true; }, 5000, { timer: t.timer });
  assert.equal(t.calls.length, 1); assert.equal(t.calls[0].ms, 5000);
  t.runNext(); assert.equal(fired, true);
});

test('a 30-day delay waits in steps and does not fire early', () => {
  const t = fakeTimer(); let fired = false;
  const month = 30 * 86400_000;
  setLongTimeout(() => { fired = true; }, month, { timer: t.timer });
  assert.equal(t.calls[0].ms, MAX_TIMEOUT_MS);
  t.runNext(); assert.equal(fired, false, 'must not fire after the first step');
  assert.equal(t.calls[1].ms, month - MAX_TIMEOUT_MS);
  t.runNext(); assert.equal(fired, true);
  assert.ok(t.calls.every((c) => c.ms <= MAX_TIMEOUT_MS));
});

test('negative or missing delays run straight away', () => {
  const t = fakeTimer();
  setLongTimeout(() => {}, -100, { timer: t.timer });
  setLongTimeout(() => {}, undefined, { timer: t.timer });
  assert.deepEqual(t.calls.map((c) => c.ms), [0, 0]);
});
