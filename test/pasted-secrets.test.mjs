import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findPastedSecret, pastedSecretReply } from '../pasted-secrets.js';

const qc = 'QC_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6';

test('finds keys pasted bare, after the wrong prefix, or mid-sentence', () => {
  for (const text of [qc, `!connect ${qc}`, `/connect ${qc}`, `here's my new key: ${qc} thanks`, `\`${qc}\``]) {
    assert.equal(findPastedSecret(text)?.service, 'Quidli Connect', text);
  }
  assert.equal(findPastedSecret('bk_' + 'x'.repeat(30))?.service, 'Bankr');
  assert.equal(findPastedSecret('sk-ant-api03-' + 'x'.repeat(30))?.service, 'Anthropic');
  assert.equal(findPastedSecret('sk-or-v1-' + 'a'.repeat(40))?.service, 'OpenRouter');
  assert.equal(findPastedSecret('sk-proj-' + 'x'.repeat(30))?.service, 'OpenAI');
  assert.equal(findPastedSecret('AIza' + 'x'.repeat(35))?.service, 'Google');
});

test('leaves ordinary messages alone', () => {
  for (const text of [
    'send 5 USDC to @alice',
    'can I give you a new key safely?',
    'tx 0x11549844457ded0e415c96f7fe48ef73c6f2d70bbd15968feece033b48950113',
    'QC_ is the prefix of Connect keys',
    'task-ask-about-the-roadmap-for-q3-please',
    'mask-' + 'x'.repeat(30),
    '',
    undefined,
  ]) {
    assert.equal(findPastedSecret(text), null, String(text));
  }
});

test('the reply names the command and says what happened', () => {
  const found = findPastedSecret(qc);
  const dm = pastedSecretReply(found, { prefix: '/', deleted: true, isPrivate: true });
  assert.match(dm, /Quidli Connect key/);
  assert.match(dm, /I deleted your message/);
  assert.match(dm, /`\/connect <key>`/);
  assert.doesNotMatch(dm, new RegExp(qc));
  const channel = pastedSecretReply(found, { prefix: '!', deleted: false, isPrivate: false });
  assert.match(channel, /delete it yourself/);
  assert.match(channel, /replace the key/);
  assert.match(channel, /`!connect <key>`/);
});
