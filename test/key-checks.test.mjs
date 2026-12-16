// key-checks.js beyond what setup.test.mjs covers: the checks only the
// bot's guided setup uses (OpenRouter, Bankr) and the AI routing. No request
// leaves the test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkOpenRouter, checkBankr, checkAiKey, OPENROUTER_DEFAULT_MODEL } from '../key-checks.js';

const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

test('OpenRouter: a one-token request with the bot\'s default model', async () => {
  let sent;
  const r = await checkOpenRouter('k', undefined, async (url, init) => { sent = { url, init }; return reply(200, {}); });
  assert.deepEqual(r, { ok: true });
  assert.equal(sent.url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(sent.init.headers.authorization, 'Bearer k');
  const body = JSON.parse(sent.init.body);
  assert.equal(body.model, OPENROUTER_DEFAULT_MODEL);
  assert.equal(body.max_tokens, 1);
  assert.match((await checkOpenRouter('k', undefined, async () => reply(401, {}))).why, /rejected/);
  assert.match((await checkOpenRouter('k', undefined, async () => reply(402, { error: { message: 'Insufficient credits' } }))).why, /openrouter\.ai\/settings\/credits/);
});

test('Bankr: a read-only wallet lookup, never a trade', async () => {
  let sent;
  assert.deepEqual(await checkBankr('bk', async (url, init) => { sent = { url, init }; return reply(200, {}); }), { ok: true });
  assert.match(sent.url, /^https:\/\/api\.bankr\.bot\/wallet\/portfolio\?/);
  assert.equal(sent.init.headers['X-API-Key'], 'bk');
  assert.equal(sent.init.method, undefined, 'a GET');
  assert.match((await checkBankr('bk', async () => reply(401, {}))).why, /rejected/);
  assert.match((await checkBankr('bk', async () => reply(403, {}))).why, /Wallet API/);
  assert.deepEqual(await checkBankr('bk', async () => reply(503, {})), { ok: true, busy: true });
});

test('checkAiKey routes each provider to its API, with the bot\'s models', async () => {
  const urls = [];
  const f = async (url, init = {}) => {
    urls.push(url);
    if (String(url).includes('nousresearch') && !init.method) return reply(200, { data: [{ id: 'n/m:free', supported_parameters: ['tools'] }] });
    if (String(url).includes('googleapis') && !init.method) return reply(200, { models: [{ name: 'models/gemini-x-flash', supportedGenerationMethods: ['generateContent'] }] });
    if (String(url).includes('nousresearch')) return reply(200, { choices: [{}] });
    return reply(200, {});
  };
  const models = { anthropic: 'claude-custom', openai: 'gpt-x', gemini: 'gemini-x-flash', hermes: 'n/m:free', openrouter: 'o/r' };
  for (const p of ['anthropic', 'openai', 'gemini', 'hermes', 'openrouter']) assert.equal((await checkAiKey(p, 'k', models, f)).ok, true, p);
  assert.ok(urls.some((u) => u.startsWith('https://api.anthropic.com/')));
  assert.ok(urls.some((u) => u.startsWith('https://api.openai.com/')));
  assert.ok(urls.some((u) => u.startsWith('https://generativelanguage.googleapis.com/')));
  assert.ok(urls.some((u) => u.startsWith('https://inference-api.nousresearch.com/')));
  assert.ok(urls.some((u) => u.startsWith('https://openrouter.ai/')));
  assert.equal((await checkAiKey('minds', 'k', {}, f)).ok, false);
});

test('the Nous check sends the user tag Nous now requires', async () => {
  const { checkNous } = await import('../key-checks.js');
  const { nousUserTag } = await import('../nous-tags.js');
  let chatBody;
  const fake = async (url, init) => {
    if (String(url).endsWith('/models')) return { ok: true, status: 200, json: async () => ({ data: [{ id: 'upstage/solar-mini-4-5:free' }] }) };
    chatBody = JSON.parse(init.body);
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { tool_calls: [{ function: { name: 'ping', arguments: '{}' } }] } }] }) };
  };
  await checkNous('k', null, fake);
  assert.deepEqual(chatBody.tags, [nousUserTag('k')]);
});
