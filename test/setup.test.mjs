// npm run setup: the pieces that decide what gets written and checked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  INTENTS, missingIntents, inviteUrl, BOT_PERMISSIONS, looksUnset, parseEnv, updateEnvText, changedValues,
  checkDiscord, enableIntents, checkAnthropic, checkConnect, botGuilds, chainChoices,
} from '../scripts/setup.mjs';

const all = INTENTS.reduce((m, i) => m | i.limited, 0);

test('intents: full or limited flag both count; missing ones are named', () => {
  assert.deepEqual(missingIntents(all), []);
  assert.deepEqual(missingIntents((1 << 18) | (1 << 14) | (1 << 12)), [], 'verified-app flags count too');
  assert.deepEqual(missingIntents(0).map((i) => i.name), ['Message Content', 'Server Members', 'Presence']);
  assert.deepEqual(missingIntents(1 << 19).map((i) => i.name), ['Server Members', 'Presence']);
});

test('invite link asks for exactly the permissions in the README, never Administrator', () => {
  const u = new URL(inviteUrl('123'));
  assert.equal(u.searchParams.get('client_id'), '123');
  assert.equal(u.searchParams.get('scope'), 'bot');
  const p = BigInt(u.searchParams.get('permissions'));
  assert.equal(p, BOT_PERMISSIONS);
  for (const bit of [10n, 11n, 13n, 16n]) assert.ok(p & (1n << bit), `bit ${bit}`);
  assert.equal(p & (1n << 3n), 0n, 'never Administrator');
  assert.equal(p & (1n << 28n), 0n, 'no Manage Roles: nothing here gives roles');
});

test('env: placeholders count as unset; values parse with quotes and export', () => {
  assert.ok(looksUnset('your_discord_bot_token_here'));
  assert.ok(looksUnset(''));
  assert.ok(!looksUnset('abc'));
  const env = parseEnv('DISCORD_TOKEN=your_discord_bot_token_here\nBRAVE_SEARCH_API_KEY="brave"\n# OPENAI_API_KEY=commented\nexport GEMINI_API_KEY=g\n');
  assert.equal(env.get('BRAVE_SEARCH_API_KEY'), 'brave');
  assert.equal(env.get('GEMINI_API_KEY'), 'g');
  assert.ok(!env.has('OPENAI_API_KEY'), 'comments are not values');
});

test('env: written in place, keeping comments and every other setting', () => {
  const old = [
    '# My bot',
    'DISCORD_TOKEN=old-token',
    '# who can use it',
    'DISCORD_ALLOWED_ROLES=Admins',
    'ANTHROPIC_API_KEY=your_anthropic_api_key_here',
    'BANKR_API_KEY=',
    '',
  ].join('\n');
  const out = updateEnvText(old, { DISCORD_TOKEN: 'new-token', DEFAULT_LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-o', BOT_OWNER_ID: undefined, HOME_GUILD_ID: '' });
  const lines = out.split('\n');
  assert.equal(lines[0], '# My bot');
  assert.equal(lines[1], 'DISCORD_TOKEN=new-token', 'replaced where it was');
  assert.equal(lines[2], '# who can use it');
  assert.equal(lines[3], 'DISCORD_ALLOWED_ROLES=Admins');
  assert.equal(lines[4], 'ANTHROPIC_API_KEY=', 'a placeholder is emptied, never left to look like a key');
  assert.equal(lines[5], 'BANKR_API_KEY=', 'an empty line someone wrote is kept');
  const env = parseEnv(out);
  assert.equal(env.get('DEFAULT_LLM_PROVIDER'), 'openai', 'new keys are added');
  assert.equal(env.get('OPENAI_API_KEY'), 'sk-o');
  assert.ok(!env.has('BOT_OWNER_ID') && !env.has('HOME_GUILD_ID'), 'nothing invented');
  assert.ok(out.endsWith('\n'));
  assert.equal(updateEnvText(out, {}), out, 'nothing to write changes nothing');
});

test('env: a fresh .env starts from .env.example, with its placeholders emptied', async () => {
  const { readFileSync } = await import('node:fs');
  const example = readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
  const out = updateEnvText(example, { DISCORD_TOKEN: 't', DEFAULT_LLM_PROVIDER: 'gemini', GEMINI_API_KEY: 'g', MASTER_ENCRYPTION_KEY: 'm' });
  const env = parseEnv(out);
  assert.equal(env.get('DISCORD_TOKEN'), 't');
  assert.equal(env.get('DEFAULT_LLM_PROVIDER'), 'gemini');
  assert.equal(env.get('GEMINI_API_KEY'), 'g');
  assert.equal(env.get('MASTER_ENCRYPTION_KEY'), 'm');
  assert.ok(![...env.values()].some((x) => /^your_.*_here$/.test(x)), 'no placeholder survives');
  assert.ok(out.includes('# ── Host key protection'), 'the comments from .env.example are kept');
});

test('env: changes to values already set are listed (secrets masked) so setup can ask first', () => {
  const existing = parseEnv('DISCORD_TOKEN=abcdefgh1234\nDEFAULT_LLM_PROVIDER=anthropic\nBOT_OWNER_ID=1\nQUIDLI_API_KEY=your_quidli_api_key_here\n');
  const changes = changedValues({ DISCORD_TOKEN: 'zzzzzzzz9999', DEFAULT_LLM_PROVIDER: 'anthropic', BOT_OWNER_ID: '2', QUIDLI_API_KEY: 'q', OPENAI_API_KEY: 'o' }, existing);
  assert.deepEqual(changes, [
    { key: 'DISCORD_TOKEN', from: '…1234', to: '…9999' },
    { key: 'BOT_OWNER_ID', from: '1', to: '2' },
  ], 'unchanged, placeholder and new keys are not changes');
});

const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

test('discord check: owner comes from the app or its team; a bad token says what to do', async () => {
  const solo = await checkDiscord('t', async () => reply(200, { id: 'A', name: 'Bot', owner: { id: 'U1' }, flags: all }));
  assert.deepEqual(solo, { ok: true, appId: 'A', name: 'Bot', ownerId: 'U1', flags: all });
  const team = await checkDiscord('t', async () => reply(200, { id: 'A', name: 'Bot', owner: { id: 'TEAMUSER' }, team: { owner_user_id: 'U2' }, flags: 0 }));
  assert.equal(team.ownerId, 'U2');
  const badTok = await checkDiscord('t', async () => reply(401, {}));
  assert.equal(badTok.ok, false);
  assert.match(badTok.why, /Reset Token/);
});

test('intents are switched on through the API when Discord allows it, and re-read to confirm', async () => {
  let flags = 1 << 19;
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push(init.method ?? 'GET');
    if (init.method === 'PATCH') { flags = JSON.parse(init.body).flags; return reply(200, {}); }
    return reply(200, { id: 'A', name: 'B', owner: { id: 'U' }, flags });
  };
  assert.deepEqual(await enableIntents('t', flags, fetchImpl), []);
  assert.equal(flags, all, 'only the limited flags are sent');
  assert.deepEqual(calls, ['PATCH', 'GET']);

  const refuses = async (url, init = {}) => (init.method === 'PATCH' ? reply(403, {}) : reply(200, { id: 'A', flags: 0 }));
  assert.deepEqual((await enableIntents('t', 0, refuses)).map((i) => i.name), ['Message Content', 'Server Members', 'Presence'], 'falls back to the manual step');
  assert.deepEqual(await enableIntents('t', all, async () => { throw new Error('no call expected'); }), [], 'nothing to do');
});

test('anthropic and connect checks', async () => {
  let sent;
  assert.equal((await checkAnthropic('k', async (url, init) => { sent = { url, body: JSON.parse(init.body) }; return reply(200, {}); })).ok, true);
  assert.match(sent.url, /\/v1\/messages$/, 'a real request, not a model listing');
  assert.equal(sent.body.max_tokens, 1);
  assert.match((await checkAnthropic('k', async () => reply(401, { error: { message: 'invalid x-api-key' } }))).why, /rejected/);
  const broke = await checkAnthropic('k', async () => reply(400, { error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } }));
  assert.equal(broke.noCredit, true);
  assert.match(broke.why, /no credit.*billing/);
  assert.deepEqual(await checkAnthropic('k', async () => reply(529, {})), { ok: true, busy: true }, 'overloaded still means the key works');
  assert.match((await checkAnthropic('k', async () => reply(403, { error: { message: 'no access' } }))).why, /can't use/);

  const tools = { connect_me: { profile: { username: 'ana' } }, connect_drop_balance: { walletAddress: '0xabc' } };
  const mcp = async (url, init) => {
    const { params } = JSON.parse(init.body);
    assert.equal(init.headers['x-api-key'], 'k');
    return reply(200, { result: { content: [{ type: 'text', text: JSON.stringify(tools[params.name]) }] } });
  };
  assert.deepEqual(await checkConnect('k', mcp), { ok: true, username: 'ana', smartSendWallet: '0xabc', lowGas: false });
  assert.match((await checkConnect('k', async () => reply(401, {}))).why, /connect\.quidli\.xyz\/payouts/);
  const noSmartSend = async (url, init) => {
    const { params } = JSON.parse(init.body);
    if (params.name === 'connect_drop_balance') return reply(200, { result: { isError: true, content: [{ type: 'text', text: 'Smart Send not enabled' }] } });
    return mcp(url, init);
  };
  assert.equal((await checkConnect('k', noSmartSend)).smartSendWallet, null);
});

test('guilds the bot is in', async () => {
  assert.deepEqual(await botGuilds('t', async () => reply(200, [{ id: '1', name: 'S', icon: null }])), [{ id: '1', name: 'S' }]);
  assert.deepEqual(await botGuilds('t', async () => reply(401, {})), []);
});

import { checkOpenAICompatible, checkGemini, checkProvider, checkNous, PROVIDERS } from '../scripts/setup.mjs';

test('providers: four choices, Anthropic first and marked recommended', () => {
  assert.deepEqual(PROVIDERS.map((p) => p.id), ['anthropic', 'openai', 'gemini', 'hermes']);
  assert.match(PROVIDERS[0].label, /recommended/);
});

test('OpenAI-compatible check: one-token request; bad key, no credit, wrong model, busy', async () => {
  const cfg = { baseURL: 'https://x/v1', key: 'k', model: 'm', billing: 'https://bill' };
  let sent;
  assert.deepEqual(await checkOpenAICompatible(cfg, async (url, init) => { sent = { url, init }; return reply(200, {}); }), { ok: true });
  assert.equal(sent.url, 'https://x/v1/chat/completions');
  assert.equal(sent.init.headers.authorization, 'Bearer k');
  assert.equal(JSON.parse(sent.init.body).max_tokens, 1);
  assert.match((await checkOpenAICompatible(cfg, async () => reply(401, { error: { message: 'bad' } }))).why, /rejected/);
  const broke = await checkOpenAICompatible(cfg, async () => reply(429, { error: { code: 'insufficient_quota', message: 'You exceeded your current quota' } }));
  assert.equal(broke.noCredit, true);
  assert.match(broke.why, /https:\/\/bill/);
  assert.match((await checkOpenAICompatible(cfg, async () => reply(404, { error: { code: 'model_not_found', message: 'nope' } }))).why, /can't use m/);
  assert.deepEqual(await checkOpenAICompatible(cfg, async () => reply(429, { error: { message: 'Rate limit reached' } })), { ok: true, busy: true });
});

test('Gemini check: picks a Flash model the key can use, then tries it', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push([init.method ?? 'GET', url.replace(/key=[^&]+/, 'key=K')]);
    if (!init.method) return reply(200, { models: [
      { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.0-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
    ] });
    return reply(200, {});
  };
  assert.deepEqual(await checkGemini('K', undefined, fetchImpl), { ok: true, model: 'gemini-3.0-flash', busy: false });
  assert.match(calls[1][1], /models\/gemini-3\.0-flash:generateContent/);
  assert.equal((await checkGemini('K', 'gemini-2.5-pro', fetchImpl)).model, 'gemini-2.5-pro', 'a model already set is kept');
  assert.match((await checkGemini('K', undefined, async () => reply(400, {}))).why, /rejected/);
  assert.match((await checkGemini('K', undefined, async () => reply(200, { models: [] }))).why, /no Gemini model/);
});

test('checkProvider routes each provider to its API', async () => {
  const seen = [];
  const f = async (url) => {
    seen.push(new URL(url).host);
    return reply(200, {
      models: [{ name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] }],
      data: [{ id: 'a/b:free', supported_parameters: ['tools'] }],
      choices: [{ message: {} }],
    });
  };
  for (const id of ['anthropic', 'openai', 'hermes', 'gemini']) assert.equal((await checkProvider(id, 'k', {}, f)).ok, true, id);
  assert.deepEqual([...new Set(seen)], ['api.anthropic.com', 'api.openai.com', 'inference-api.nousresearch.com', 'generativelanguage.googleapis.com']);
});

test('Nous check: uses a live free model that answers a tool call, skipping ones that fail', async () => {
  const tried = [];
  const f = async (url, init = {}) => {
    if (!init.method) return reply(200, { data: [
      { id: 'old/gone', supported_parameters: ['tools'] },
      { id: 'x/no-tools:free', supported_parameters: [] },
      { id: 'y/broken:free', supported_parameters: ['tools'] },
      { id: 'z/works:free', supported_parameters: ['tools'] },
    ] });
    const { model, tools } = JSON.parse(init.body);
    tried.push(model);
    assert.ok(tools?.length, 'probes with a tool');
    return model === 'z/works:free' ? reply(200, { choices: [{ message: {} }] }) : reply(400, { message: 'missing tags' });
  };
  assert.deepEqual(await checkNous('k', 'retired/model:free', f), { ok: true, model: 'z/works:free' });
  assert.deepEqual(tried, ['y/broken:free', 'z/works:free'], 'a retired preferred model and tool-less ones are skipped');
  assert.match((await checkNous('k', undefined, async (u, i = {}) => (i.method ? reply(401, {}) : reply(200, { data: [{ id: 'z/w:free', supported_parameters: ['tools'] }] })))).why, /rejected/);
  assert.match((await checkNous('k', undefined, async () => reply(200, { data: [] }))).why, /no free model/);
});

test('Solana as the default chain: setup reads the Solana wallet and warns when SOL is low', async () => {
  const { CHAINS } = await import('../default-chain.js');
  const reply = (status, body) => ({ status, ok: status < 400, json: async () => body });
  const withSol = (lamports) => async (url, init) => {
    const { params } = JSON.parse(init.body);
    const data = params.name === 'connect_me' ? { profile: { username: 'ana' } }
      : (assert.equal(params.arguments.chainId, 1399811149), { walletAddress: 'So1Wallet', assets: [{ type: 'native', balanceInWei: lamports }] });
    return reply(200, { result: { content: [{ type: 'text', text: JSON.stringify(data) }] } });
  };
  const low = await checkConnect('k', withSol('48593'), CHAINS.solana);
  assert.equal(low.smartSendWallet, 'So1Wallet');
  assert.equal(low.lowGas, true);
  assert.equal((await checkConnect('k', withSol('48593121'), CHAINS.solana)).lowGas, false);
});

test('DEFAULT_CHAIN is written to .env', () => {
  assert.match(updateEnvText('', { DEFAULT_CHAIN: 'solana' }), /DEFAULT_CHAIN=solana/);
  assert.equal(updateEnvText('# DEFAULT_CHAIN=base\n', { DEFAULT_CHAIN: 'solana' }).split('\n').filter((l) => l.startsWith('DEFAULT_CHAIN=')).length, 1);
});

test('setup offers the chains Connect sends on, Base first; gas warning on any unsponsored chain', async () => {
  const { CHAINS } = await import('../default-chain.js');
  const reply = (status, body) => ({ status, ok: status < 400, json: async () => body });
  const tool = (data) => async () => reply(200, { result: { content: [{ type: 'text', text: JSON.stringify(data) }] } });
  const choices = await chainChoices('k', tool({ chains: [{ chainId: 137, features: { drop: true } }, { chainId: 8453, features: { drop: true } }, { chainId: 4801, isTestnet: true }, { chainId: 42220, features: { drop: false } }] }));
  assert.deepEqual(choices.map((c) => c.slug), ['base', 'polygon']);
  const offline = await chainChoices('k', async () => reply(500, {}));
  assert.equal(offline[0].slug, 'base');
  assert.equal(offline.length, Object.keys(CHAINS).length, 'Connect down: offer every known chain');

  const wallet = (wei) => async (url, init) => {
    const { params } = JSON.parse(init.body);
    return tool(params.name === 'connect_me' ? { profile: { username: 'ana' } } : { walletAddress: '0xw', assets: [{ type: 'native', balanceInWei: wei }] })();
  };
  assert.equal((await checkConnect('k', wallet('0'), CHAINS.polygon)).lowGas, true);
  assert.equal((await checkConnect('k', wallet('5'), CHAINS.polygon)).lowGas, false);
  assert.equal((await checkConnect('k', wallet('0'), CHAINS.base)).lowGas, false, 'Base gas is sponsored');
});

test('Nous check: the bot\'s default, upstage/solar-mini-4-5:free, is tried before other free models', async () => {
  const { DEFAULT_NOUS_MODEL } = await import('../scripts/setup.mjs');
  assert.equal(DEFAULT_NOUS_MODEL, 'upstage/solar-mini-4-5:free');
  const botSrc = (await import('node:fs')).readFileSync(new URL('../bot.js', import.meta.url), 'utf8');
  assert.match(botSrc, /NOUS_MODEL = 'upstage\/solar-mini-4-5:free'/, 'bot.js and setup agree on the default');
  assert.doesNotMatch(botSrc, /hy4-flash/, 'the removed model is gone');
  const tried = [];
  const f = async (url, init = {}) => {
    if (!init.method) return reply(200, { data: [
      { id: 'a/other:free', supported_parameters: ['tools'] },
      { id: DEFAULT_NOUS_MODEL, supported_parameters: ['tools'] },
    ] });
    tried.push(JSON.parse(init.body).model);
    return reply(200, { choices: [{ message: {} }] });
  };
  assert.deepEqual(await checkNous('k', undefined, f), { ok: true, model: DEFAULT_NOUS_MODEL });
  assert.deepEqual(await checkNous('k', 'tencent/hy4-flash:free', f), { ok: true, model: DEFAULT_NOUS_MODEL }, 'a retired model in .env falls back to the default first');
  assert.deepEqual(tried, [DEFAULT_NOUS_MODEL, DEFAULT_NOUS_MODEL]);
});
