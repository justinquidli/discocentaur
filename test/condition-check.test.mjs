// Conditional drops: the condition is checked on the scheduler's own model,
// and the host's keys only for people the host-key gate lets through.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  pickConditionModel, evaluateCondition, parseConditionResult, CONDITION_MAX_ROUNDS,
} from '../condition-check.js';

// ── Evaluator, with fake clients ──────────────────────────────────────────────

const fakeAnthropic = (replies, calls = []) => ({
  messages: { create: async (req) => { calls.push(structuredClone(req)); return replies.shift(); } },
});
const fakeOpenAI = (replies, calls = []) => ({
  chat: { completions: { create: async (req) => { calls.push(structuredClone(req)); return replies.shift(); } } },
});
const fakeGemini = (replies, calls = []) => ({
  models: { generateContent: async (req) => { calls.push(structuredClone(req)); return replies.shift(); } },
});
const text = (t) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: t }] });
const oaText = (t) => ({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: t } }] });
const gText = (t) => ({ candidates: [{ content: { role: 'model', parts: [{ text: t }] } }] });

test('anthropic: true and false answers', async () => {
  assert.equal(await evaluateCondition({ kind: 'anthropic', client: fakeAnthropic([text('{"result": true}')]), model: 'm' }, 'c', { search: async () => [] }), true);
  assert.equal(await evaluateCondition({ kind: 'anthropic', client: fakeAnthropic([text('{"result": false}')]), model: 'm' }, 'c', { search: async () => [] }), false);
  assert.equal(await evaluateCondition({ kind: 'anthropic', client: fakeAnthropic([text('not sure')]), model: 'm' }, 'c', { search: async () => [] }), false);
});

test('anthropic: web_search round trip feeds results back', async () => {
  const calls = [];
  const queries = [];
  const client = fakeAnthropic([
    { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'web_search', input: { query: 'France score 2026' } }] },
    text('{"result": true}'),
  ], calls);
  const r = await evaluateCondition({ kind: 'anthropic', client, model: 'claude-x' }, 'France wins', {
    search: async (q) => { queries.push(q); return [{ title: 'France won' }]; },
    now: new Date('2026-07-01T00:00:00Z'),
  });
  assert.equal(r, true);
  assert.deepEqual(queries, ['France score 2026']);
  assert.equal(calls[0].model, 'claude-x');
  assert.equal(calls[0].tools[0].name, 'web_search');
  assert.match(calls[0].messages[0].content, /Condition: "France wins"/);
  assert.match(calls[0].messages[0].content, /\(2026\)/);
  const back = calls[1].messages.at(-1).content[0];
  assert.equal(back.type, 'tool_result');
  assert.equal(back.tool_use_id, 't1');
  assert.deepEqual(JSON.parse(back.content), [{ title: 'France won' }]);
});

test('openai-compatible: round trip, then true; false', async () => {
  const calls = [];
  const client = fakeOpenAI([
    { choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'web_search', arguments: '{"query":"btc price"}' } }] } }] },
    oaText('{"result": true}'),
  ], calls);
  assert.equal(await evaluateCondition({ kind: 'openai', client, model: 'gpt' }, 'BTC > 1', { search: async (q) => [{ q }] }), true);
  assert.equal(calls[0].tools[0].function.name, 'web_search');
  const tool = calls[1].messages.at(-1);
  assert.equal(tool.role, 'tool');
  assert.equal(tool.tool_call_id, 'c1');
  assert.deepEqual(JSON.parse(tool.content), [{ q: 'btc price' }]);
  assert.equal(await evaluateCondition({ kind: 'openai', client: fakeOpenAI([oaText('{"result": false}')]), model: 'gpt' }, 'c', { search: async () => [] }), false);
});

test('openai-compatible: a truncated tool call is not run', async () => {
  let searched = false;
  const client = fakeOpenAI([{ choices: [{ finish_reason: 'length', message: { content: null, tool_calls: [{ id: 'c', function: { name: 'web_search', arguments: '{"que' } }] } }] }]);
  assert.equal(await evaluateCondition({ kind: 'openai', client, model: 'm' }, 'c', { search: async () => { searched = true; return []; } }), false);
  assert.equal(searched, false);
});

test('gemini: round trip, then true; false', async () => {
  const calls = [];
  const client = fakeGemini([
    { candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'web_search', args: { query: 'q1' } } }] } }] },
    gText('{"result": true}'),
  ], calls);
  assert.equal(await evaluateCondition({ kind: 'gemini', client, model: 'gem' }, 'c', { search: async (q) => [q] }), true);
  assert.equal(calls[0].config.tools[0].functionDeclarations[0].name, 'web_search');
  const back = calls[1].contents.at(-1).parts[0].functionResponse;
  assert.deepEqual(back, { name: 'web_search', response: { result: ['q1'] } });
  assert.equal(await evaluateCondition({ kind: 'gemini', client: fakeGemini([gText('{"result": false}')]), model: 'gem' }, 'c', { search: async () => [] }), false);
});

test(`stops after ${CONDITION_MAX_ROUNDS} model calls and answers false`, async () => {
  const calls = [];
  const loop = () => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't', name: 'web_search', input: { query: 'q' } }] });
  const client = fakeAnthropic(Array.from({ length: 10 }, loop), calls);
  assert.equal(await evaluateCondition({ kind: 'anthropic', client, model: 'm' }, 'c', { search: async () => [] }), false);
  assert.equal(calls.length, CONDITION_MAX_ROUNDS);
});

test('a failed search fails the check rather than guessing', async () => {
  const client = fakeAnthropic([{ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't', name: 'web_search', input: { query: 'q' } }] }]);
  await assert.rejects(evaluateCondition({ kind: 'anthropic', client, model: 'm' }, 'c', { search: async () => { throw new Error('no brave'); } }), /no brave/);
});

test('parseConditionResult', () => {
  assert.equal(parseConditionResult('{"result": true}'), true);
  assert.equal(parseConditionResult('```json\n{"result":false}\n```'), false);
  assert.equal(parseConditionResult(''), false);
  assert.equal(parseConditionResult(null), false);
});

// ── Key selection (pure) ──────────────────────────────────────────────────────

const HOST = { anthropic: 'host-anth', openai: null, gemini: 'host-gem', hermes: null };
const keys = (map) => (p) => map[p] ?? null;

test('pick: not allowed, no own key → none, never a host key', () => {
  assert.equal(pickConditionModel({ ownKey: keys({}), hostKeys: HOST, allowed: false, defaultProvider: 'anthropic' }), null);
});

test('pick: not allowed with own key → own key', () => {
  const r = pickConditionModel({ ownKey: keys({ gemini: { apiKey: 'mine', model: 'g2' } }), hostKeys: HOST, allowed: false, defaultProvider: 'anthropic' });
  assert.deepEqual(r, { provider: 'gemini', apiKey: 'mine', model: 'g2', host: false });
});

test('pick: own keys follow the provider they were using', () => {
  const own = keys({ anthropic: { apiKey: 'a' }, openrouter: { apiKey: 'or' } });
  assert.equal(pickConditionModel({ ownKey: own, hostKeys: HOST, preferred: 'openrouter', defaultProvider: 'anthropic' }).apiKey, 'or');
  assert.equal(pickConditionModel({ ownKey: own, hostKeys: HOST, preferred: 'minds', defaultProvider: 'anthropic' }).apiKey, 'a');
});

test('pick: allowed → the bot default host key', () => {
  const r = pickConditionModel({ ownKey: keys({ openai: { apiKey: 'mine' } }), hostKeys: HOST, allowed: true, defaultProvider: 'gemini' });
  assert.deepEqual(r, { provider: 'gemini', apiKey: 'host-gem', model: null, host: true });
});

test('pick: allowed, default has no host key → own key, then another host key', () => {
  assert.equal(pickConditionModel({ ownKey: keys({ openai: { apiKey: 'mine' } }), hostKeys: HOST, allowed: true, defaultProvider: 'hermes' }).apiKey, 'mine');
  const r = pickConditionModel({ ownKey: keys({}), hostKeys: HOST, allowed: true, defaultProvider: 'hermes' });
  assert.deepEqual(r, { provider: 'anthropic', apiKey: 'host-anth', model: null, host: true });
});

// ── bot.js wiring ─────────────────────────────────────────────────────────────

const SRC = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'bot.js'), 'utf8');
const grab = (name) => SRC.match(new RegExp(`^(?:async )?function ${name}\\b[\\s\\S]*?\\n}`, 'm'))[0];
const build = (names, deps) =>
  new Function(...Object.keys(deps), `${names.map(grab).join('\n')}\nreturn { ${names.join(', ')} };`)(...Object.values(deps));

const OWNER = '1';
function gate({ own = {}, roles = [], guildRoles = {}, allowedUsers = [], defaultProvider = 'anthropic', fetched = [] } = {}) {
  return build(['mayUseHostKey', 'hostKeyAllowedFor', 'conditionCheckerFor'], {
    BOT_OWNER_ID: OWNER,
    HOST_KEY_USERS: new Set(allowedUsers),
    HOST_KEY_ROLES: new Set(roles),
    activeGuild: {
      members: {
        fetch: async (id) => {
          fetched.push(id);
          if (!guildRoles[id]) throw new Error('unknown member');
          return { roles: { cache: guildRoles[id].map((name) => ({ name })) } };
        },
      },
    },
    pickConditionModel,
    getUserLlmKeyFor: (id, p) => (own[id]?.[p] ? { provider: p, apiKey: own[id][p], model: null } : null),
    hostLlmKeys: () => ({ anthropic: 'HOST', openai: null, gemini: null, hermes: null }),
    DEFAULT_LLM_PROVIDER: defaultProvider,
    usingKey: (_id, key) => key,
  });
}

test('wiring: non-allowed user with no key gets nothing; with a key, their own', async () => {
  const g = gate({ own: { 7: { openai: 'u7' } } });
  assert.equal(await g.conditionCheckerFor('5', 'bob'), null);
  assert.deepEqual(await g.conditionCheckerFor('7', 'carol'), { provider: 'openai', apiKey: 'u7', model: null, host: false });
});

test('wiring: owner and allowed handle get the host key', async () => {
  const g = gate({ allowedUsers: ['alice'] });
  assert.equal((await g.conditionCheckerFor(OWNER, 'owner')).apiKey, 'HOST');
  assert.equal((await g.conditionCheckerFor('9', 'alice')).apiKey, 'HOST');
});

test('wiring: a host-key role is looked up in the home server at check time', async () => {
  const fetched = [];
  const g = gate({ roles: ['Core'], guildRoles: { 8: ['Core'] }, fetched });
  assert.equal((await g.conditionCheckerFor('8', 'dan')).apiKey, 'HOST');
  assert.deepEqual(fetched, ['8']);
  // Not in the server (fetch fails): treated as no role.
  assert.equal(await g.conditionCheckerFor('6', 'eve'), null);
});

test('wiring: old job without a username gets the ID-only check', async () => {
  const fetched = [];
  const g = gate({ allowedUsers: ['alice'], roles: ['Core'], guildRoles: { 8: ['Core'] }, fetched });
  assert.equal((await g.conditionCheckerFor(OWNER, undefined)).apiKey, 'HOST');
  assert.equal(await g.conditionCheckerFor('8', undefined), null);
  assert.deepEqual(fetched, []);
  const own = gate({ own: { 5: { gemini: 'g5' } } });
  assert.equal((await own.conditionCheckerFor('5', undefined)).apiKey, 'g5');
});

// executeConditionalDrop with fakes: who pays for the check, and what they're told.
function executor({ job, checker, met = true }) {
  const sent = [];
  const used = [];
  const drops = [];
  const db = {
    prepare: (sql) => ({
      get: () => (/^SELECT/.test(sql) ? job : undefined),
      run: () => {},
    }),
  };
  const deps = {
    db,
    client: { users: { fetch: async () => ({ send: async (t) => { sent.push(t); } }) } },
    conditionCheckerFor: async (...args) => { used.push(args); return checker(...args); },
    conditionClient: async (c) => ({ kind: 'fake', ...c }),
    evaluateCondition: async () => met,
    braveSearch: async () => [],
    BOT_OWNER_ID: OWNER,
    getUserApiKey: () => 'quidli-key',
    QUIDLI_API_KEY: 'host-quidli',
    getMembersByStatus: async () => [],
    quidliDrop: async (p) => { drops.push(p); return {}; },
    console: { log() {}, error() {} },
  };
  return { run: build(['executeConditionalDrop'], deps).executeConditionalDrop, sent, used, drops };
}

const jobRow = (stored) => ({ id: 'j1', sender_id: '5', drop_input: JSON.stringify(stored) });

test('executor: no usable model → cancelled with a DM, nothing sent', async () => {
  const e = executor({ job: jobRow({ type: 'conditional', condition: 'X wins', dropParams: { recipients: [] }, username: 'bob', provider: 'gemini' }), checker: () => null });
  await e.run('j1');
  assert.deepEqual(e.used, [['5', 'bob', { preferred: 'gemini' }]]);
  assert.equal(e.drops.length, 0);
  assert.match(e.sent[0], /cancelled/);
  assert.match(e.sent[0], /!llm/);
});

test('executor: old job (no username) passes undefined for the ID-only check, then drops', async () => {
  const e = executor({ job: jobRow({ type: 'conditional', condition: 'X wins', dropParams: { recipients: [{ type: 'discord', id: '2' }] } }), checker: () => ({ provider: 'anthropic', apiKey: 'k', host: false }) });
  await e.run('j1');
  assert.equal(e.used[0][1], undefined);
  assert.equal(e.drops.length, 1);
  assert.match(e.sent[0], /Condition met/);
});

test('scheduling: no usable model → refused, nothing stored', async () => {
  const start = SRC.indexOf("  if (name === 'conditional_drop') {");
  const end = SRC.indexOf("  if (name === 'create_watcher') {", start);
  const body = SRC.slice(start, end);
  assert.doesNotMatch(body, /ANTHROPIC_API_KEY/);
  const inserts = [];
  const checks = [];
  const fn = new Function('BOT_OWNER_ID', 'QUIDLI_API_KEY', 'conditionCheckerFor', 'requireHomeMember', 'db', 'crypto', 'executeConditionalDrop', 'setLongTimeout',
    `return async function (name, input, { senderId, senderApiKey, senderUser, currentChannelId, senderMember = null, activeProvider = null }) {\n${body}\n  return 'fell through';\n};`,
  );
  const make = (checker) => fn(OWNER, 'host-quidli', async (...a) => { checks.push(a); return checker(); }, async () => {},
    { prepare: () => ({ run: (...a) => inserts.push(a) }) }, { randomUUID: () => 'uuid' }, () => {}, () => {});
  const input = { condition: 'X wins', checkAt: '2030-01-01T00:00:00Z', recipients: [] };
  const ctx = { senderId: '5', senderApiKey: 'q', senderUser: { username: 'bob', send: async () => {} }, senderMember: null, activeProvider: 'openai' };

  const refused = JSON.parse(await make(() => null)('conditional_drop', input, ctx));
  assert.equal(refused.status, 'refused');
  assert.match(refused.error, /!llm/);
  assert.equal(inserts.length, 0);
  assert.deepEqual(checks[0], ['5', 'bob', { member: null, preferred: 'openai' }]);

  const ok = JSON.parse(await make(() => ({ provider: 'openai' }))('conditional_drop', input, ctx));
  assert.equal(ok.success, true);
  const stored = JSON.parse(inserts[0][2]);
  assert.equal(stored.username, 'bob');
  assert.equal(stored.provider, 'openai');
});
