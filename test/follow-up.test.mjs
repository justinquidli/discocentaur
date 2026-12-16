import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asksQuestion, createFollowUps, FOLLOW_UP_MS } from '../follow-up.js';

test('an answer ending in a question opens a follow-up, footers and links aside', () => {
  assert.equal(asksQuestion('"abse" doesn\'t match any chain I know — did you mean **Base**?'), true);
  assert.equal(asksQuestion('Send 0.01 USDC to @Guillaume on Base?\n-# claude-sonnet-4-6'), true);
  assert.equal(asksQuestion('Which chain?\n🔗 https://basescan.org/tx/0x1\n— claude-sonnet-4-6'), true);
  assert.equal(asksQuestion('Did you mean Base?)'), true);
  assert.equal(asksQuestion('Sent 0.01 USDC to @Guillaume.\n-# claude-sonnet-4-6'), false);
  assert.equal(asksQuestion('Is it Base? I sent it there.'), false);
  assert.equal(asksQuestion(''), false);
  assert.equal(asksQuestion(undefined), false);
});

test('only the person asked, only in that chat, only once, only in time', () => {
  let t = 1000;
  const f = createFollowUps({ now: () => t });
  f.open('c1', 'justin');
  assert.equal(f.take('c1', 'rando'), false, 'someone else');
  assert.equal(f.take('c2', 'justin'), false, 'another chat');
  assert.equal(f.take('c1', 'justin'), true, 'the answer');
  assert.equal(f.take('c1', 'justin'), false, 'used once');
  f.open('c1', 'justin');
  t += FOLLOW_UP_MS + 1;
  assert.equal(f.take('c1', 'justin'), false, 'too late');
});
