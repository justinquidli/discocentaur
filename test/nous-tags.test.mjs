import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nousUserTag, withNousTag, nousFetch } from '../nous-tags.js';

test('the user tag is a stable short hash that never contains the key', () => {
  const t = nousUserTag('sk-secret-key');
  assert.match(t, /^user=[0-9a-f]{16}$/);
  assert.equal(t, nousUserTag('sk-secret-key'));
  assert.notEqual(t, nousUserTag('another-key'));
  assert.ok(!t.includes('secret'));
});

test('withNousTag adds the tag and keeps existing tags', () => {
  assert.deepEqual(withNousTag({ model: 'm' }, 'user=x').tags, ['user=x']);
  assert.deepEqual(withNousTag({ tags: ['app'] }, 'user=x').tags, ['app', 'user=x']);
  const already = { tags: ['user=y'] };
  assert.equal(withNousTag(already, 'user=x'), already);
});

test('nousFetch tags Nous chat requests only', async () => {
  const seen = [];
  const base = async (url, init) => { seen.push({ url: String(url), body: init?.body }); return new Response('{}'); };
  const f = nousFetch('k', base);
  await f('https://inference-api.nousresearch.com/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'm' }) });
  await f('https://inference-api.nousresearch.com/v1/models', { method: 'GET' });
  await f('https://openrouter.ai/api/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'm' }) });
  assert.deepEqual(JSON.parse(seen[0].body).tags, [nousUserTag('k')]);
  assert.equal(seen[1].body, undefined);
  assert.equal(JSON.parse(seen[2].body).tags, undefined);
});

test('nousFetch drops a stale content-length so the longer body is sent whole', async () => {
  let sent;
  const base = async (url, init) => { sent = init; return new Response('{}'); };
  const body = JSON.stringify({ model: 'm' });
  await nousFetch('k', base)('https://inference-api.nousresearch.com/v1/chat/completions',
    { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': String(body.length) }, body });
  assert.equal(sent.headers.get('content-length'), null);
  assert.equal(sent.headers.get('content-type'), 'application/json');
});
