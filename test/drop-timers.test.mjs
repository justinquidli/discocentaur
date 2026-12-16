import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../bot.js', import.meta.url), 'utf8');

test('drop timers use setLongTimeout, not setTimeout (which fires >24.8-day waits at once)', () => {
  assert.doesNotMatch(src, /setTimeout\(\(\) => execute(Scheduled|Conditional)Drop/);
  assert.match(src, /setLongTimeout\(\(\) => executeScheduledDrop/);
});
