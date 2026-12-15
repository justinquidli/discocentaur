/**
 * The Connect MCP gate and the live tool registry. Shared byte-for-byte with
 * the other bot (see scripts/shared-files.mjs).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  selectMcpTools, createMcpRegistry, MCP_CONFIRM_TOOLS, MCP_LEGACY_ALLOWLIST,
  createToolSchemaSync, derivedSchema, trustBatchOutcome, DROP_CORE_FIELDS,
} from '../connect-mcp.js';

const ro = (name, extra = {}) => ({ name, description: `${name} v1`, inputSchema: { type: 'object' }, annotations: { readOnlyHint: true }, ...extra });
const rw = (name) => ({ name, description: name, inputSchema: { type: 'object' }, annotations: { readOnlyHint: false, destructiveHint: true } });
const quiet = { log: () => {}, error: () => {} };

// ── selectMcpTools ───────────────────────────────────────────────────────────

test('connect_drop can never be made confirmable', () => {
  assert.equal(MCP_CONFIRM_TOOLS.has('connect_drop'), false, 'connect_drop is a send tool, not a confirm tool');
});

test('write tools are withheld unless named as confirm or send tools', () => {
  const { register, skipped } = selectMcpTools([
    ro('connect_lookup'),
    rw('connect_drop'),
    rw('connect_trust_create'),
    rw('connect_trust_revoke'),
    rw('connect_something_new'),
  ]);
  assert.deepEqual(register.map((t) => t.name), ['connect_lookup', 'connect_drop', 'connect_trust_create', 'connect_trust_revoke']);
  assert.deepEqual(skipped, ['connect_something_new'], 'any other new write tool stays out');
});

test('a confirmable name without readOnlyHint:false is still withheld', () => {
  const { register } = selectMcpTools([ro('connect_lookup'), { name: 'connect_trust_create', annotations: {} }]);
  assert.deepEqual(register.map((t) => t.name), ['connect_lookup']);
});

test('legacy fallback never offers a confirmable write tool', () => {
  const { register, annotated } = selectMcpTools([{ name: 'connect_lookup' }, { name: 'connect_trust_create' }]);
  assert.equal(annotated, false);
  assert.deepEqual(register.map((t) => t.name), ['connect_lookup']);
  assert.ok([...MCP_LEGACY_ALLOWLIST].every((n) => !MCP_CONFIRM_TOOLS.has(n)));
});

// ── createMcpRegistry ────────────────────────────────────────────────────────

function setup(responses) {
  const tools = [{ name: 'schedule_drop', description: 'local', input_schema: {} }];
  let i = 0;
  let listCalls = 0;
  const listTools = async () => {
    listCalls++;
    const r = responses[Math.min(i++, responses.length - 1)];
    if (r instanceof Error) throw r;
    return { tools: r };
  };
  const reg = createMcpRegistry({ tools, listTools, logger: quiet });
  return { tools, reg, listCalls: () => listCalls };
}

const toolNames = (tools) => tools.map((t) => t.name);

test('first refresh registers the allowed tools next to the hardcoded ones', async () => {
  const { tools, reg } = setup([[ro('connect_lookup'), rw('connect_drop'), rw('connect_settle')]]);
  const r = await reg.refresh();
  assert.equal(r.ok, true);
  assert.deepEqual(toolNames(tools), ['schedule_drop', 'connect_lookup', 'connect_drop']);
  assert.deepEqual([...reg.names], ['connect_lookup', 'connect_drop']);
});

test('a new tool appears, a retired one goes, without a restart', async () => {
  const { tools, reg } = setup([
    [ro('connect_lookup'), ro('connect_me')],
    [ro('connect_lookup'), ro('connect_trust_graph')],
  ]);
  const namesRef = reg.names;
  await reg.refresh();
  const r = await reg.refresh();
  assert.deepEqual(r.added, ['connect_trust_graph']);
  assert.deepEqual(r.removed, ['connect_me']);
  assert.deepEqual(toolNames(tools).sort(), ['connect_lookup', 'connect_trust_graph', 'schedule_drop']);
  assert.equal(reg.names, namesRef, 'the set the dispatcher holds is mutated in place');
  assert.ok(reg.names.has('connect_trust_graph') && !reg.names.has('connect_me'));
});

test('a changed schema or description is swapped in', async () => {
  const { tools, reg } = setup([
    [ro('connect_lookup')],
    [ro('connect_lookup', { description: 'connect_lookup v2' })],
  ]);
  await reg.refresh();
  const r = await reg.refresh();
  assert.deepEqual(r.changed, ['connect_lookup']);
  assert.equal(tools.find((t) => t.name === 'connect_lookup').description, 'connect_lookup v2');
  assert.equal(tools.filter((t) => t.name === 'connect_lookup').length, 1, 'no duplicate entries');
});

test('an unchanged list leaves the array untouched', async () => {
  const { tools, reg } = setup([[ro('connect_lookup')], [ro('connect_lookup')]]);
  await reg.refresh();
  const before = tools[1];
  const r = await reg.refresh();
  assert.deepEqual([r.added, r.removed, r.changed], [[], [], []]);
  assert.equal(tools[1], before);
});

test('a failed or empty tools/list keeps the last good set', async () => {
  const { tools, reg } = setup([[ro('connect_lookup')], new Error('HTTP 502'), []]);
  await reg.refresh();
  assert.equal((await reg.refresh()).ok, false);
  assert.equal((await reg.refresh()).ok, false);
  assert.deepEqual(toolNames(tools), ['schedule_drop', 'connect_lookup']);
  assert.ok(reg.names.has('connect_lookup'));
});

test('an MCP tool cannot shadow a hardcoded tool', async () => {
  const { tools, reg } = setup([[ro('schedule_drop'), ro('connect_lookup')]]);
  await reg.refresh();
  assert.deepEqual(toolNames(tools), ['schedule_drop', 'connect_lookup']);
  assert.equal(tools[0].description, 'local');
  assert.equal(reg.names.has('schedule_drop'), false);
});

test('overlapping refreshes share one tools/list call', async () => {
  const { reg, listCalls } = setup([[ro('connect_lookup')]]);
  await Promise.all([reg.refresh(), reg.refresh(), reg.refresh()]);
  assert.equal(listCalls(), 1);
});

// ── plain types for the model (2026-09-23: a free model sent USDC's address as
// 7.49e+47 through tokenContract: ["string","null"]) ─────────────────────────

import { plainSchema } from '../connect-mcp.js';

test('unions the model misreads become plain types; nothing else changes', () => {
  const live = {
    type: 'object',
    properties: {
      tokenContract: { type: ['string', 'null'], description: 'mint' },
      amountInWeiPerRecipient: { anyOf: [{ anyOf: [{ not: {} }, { type: 'string' }] }, { type: 'null' }], description: 'amt' },
      chainId: { type: 'integer' },
      recipients: { type: 'array', items: { type: 'object', properties: { type: { type: 'string', enum: ['discord', 'wallet'] } } } },
      either: { anyOf: [{ type: 'string' }, { type: 'integer' }] },
    },
    required: ['chainId'],
  };
  const p = plainSchema(live);
  assert.deepEqual(p.properties.tokenContract, { type: 'string', description: 'mint' });
  assert.deepEqual(p.properties.amountInWeiPerRecipient, { type: 'string', description: 'amt' });
  assert.deepEqual(p.properties.chainId, { type: 'integer' });
  assert.deepEqual(p.properties.recipients, live.properties.recipients);
  assert.equal(p.properties.either.anyOf.length, 2, 'a real choice between types is kept');
  assert.deepEqual(p.required, ['chainId']);
  assert.equal(live.properties.tokenContract.type.length, 2, 'the input is not mutated');
});

test('registered tools are shown with plain types', async () => {
  const { tools, reg } = setup([[{ ...rw('connect_drop'), inputSchema: { type: 'object', properties: { tokenContract: { type: ['string', 'null'] } } } }]]);
  await reg.refresh();
  assert.equal(tools.find((t) => t.name === 'connect_drop').input_schema.properties.tokenContract.type, 'string');
});

test('the model is not shown connect_drop\'s idempotencyKey; other tools are unchanged', async () => {
  const schema = { type: 'object', properties: { idempotencyKey: { type: 'string' }, chainId: { type: 'integer' } }, required: ['idempotencyKey', 'chainId'] };
  const { tools, reg } = setup([[{ ...rw('connect_drop'), inputSchema: schema }, { ...ro('connect_lookup'), inputSchema: schema }]]);
  await reg.refresh();
  const drop = tools.find((t) => t.name === 'connect_drop').input_schema;
  assert.deepEqual(drop, { type: 'object', properties: { chainId: { type: 'integer' } }, required: ['chainId'] });
  assert.deepEqual(tools.find((t) => t.name === 'connect_lookup').input_schema, schema);
});

// ─── Records of what really ran, for the next turn (Kimi disowned three real
// Arc sends, 2026-11-11) ─────────────────────────────────────────────────────

import { formatToolRecord } from '../connect-mcp.js';

test('a submitted drop is recorded as real, with its tx hash and what was sent', () => {
  const rec = formatToolRecord('connect_drop',
    { chainId: 5042, amountInWeiPerRecipient: '50000000000000000', recipients: [{ type: 'telegram', username: 'guillaume' }] },
    JSON.stringify({ httpStatus: 201, transferHash: '0xb283' }));
  assert.ok(rec.startsWith('[Bot record'), 'uses the marker held-actions.js neutralises in user text');
  for (const s of ['REALLY RAN', 'chain 5042', 'token native', '50000000000000000', 'telegram:guillaume', 'tx 0xb283']) assert.ok(rec.includes(s), s);
});

test('a 4xx drop is recorded as nothing sent; anything else without a hash as unknown', () => {
  const bad = formatToolRecord('connect_drop', { chainId: 8453 }, JSON.stringify({ httpStatus: 400, error: 'Insufficient\nfunds]' }));
  assert.match(bad, /FAILED with 400 \(Insufficient funds \).*Nothing was sent\.\]$/);
  for (const out of [{ httpStatus: 202 }, { httpStatus: 502 }, { error: 'timeout' }]) {
    assert.match(formatToolRecord('connect_drop', { chainId: 8453 }, out), /may still go through — don't resend/);
  }
});

test('a balance is recorded only where amounts may be shown; other tools never', () => {
  const out = JSON.stringify({ assets: [{ symbol: 'USDC', balanceInWei: '5320524381614292000', decimals: 18 }] });
  assert.match(formatToolRecord('connect_drop_balance', { chainId: 5042 }, out, { showAmounts: true }), /chain 5042 returned USDC 5320524381614292000 \(decimals 18\)/);
  assert.equal(formatToolRecord('connect_drop_balance', { chainId: 5042 }, out), null);
  assert.equal(formatToolRecord('connect_lookup', {}, '{"results":[]}', { showAmounts: true }), null);
  assert.equal(formatToolRecord('connect_drop', {}, 'not json'), null);
});

// ── The bot's own tools follow Connect's live schema ─────────────────────────

const liveDrop = (types = ['email', 'telegram', 'bluesky', 'wallet'], extra = {}) => ({
  name: 'connect_drop',
  inputSchema: {
    type: 'object',
    properties: {
      idempotencyKey: { type: 'string' },
      chainId: { type: 'integer' },
      tokenContract: { type: ['string', 'null'] },
      recipients: { type: 'array', description: 'bluesky (DID or handle)', items: { type: 'object', properties: { type: { type: 'string', enum: types } }, required: ['type'] } },
      amountInWeiPerRecipient: { type: 'string' },
      trustFilter: { type: 'object' },
      ...extra,
    },
    required: ['idempotencyKey', 'chainId', 'recipients'],
    additionalProperties: false,
  },
});
const liveTrust = { name: 'connect_trust_create', inputSchema: { type: 'object', properties: { to: { type: 'array', maxItems: 50, items: { type: 'object', properties: { type: { type: 'string', enum: ['github', 'bluesky'] } } } }, level: { type: 'integer' } }, required: ['to', 'level'] } };
const botTools = () => [
  { name: 'schedule_drop', input_schema: { type: 'object', properties: {
    delayMinutes: { type: 'number', description: 'minutes' },
    recipients: { type: 'array', items: { type: 'object' } },
    amountInWeiPerRecipient: { type: 'string' }, tokenContract: { type: 'string' },
    chainId: { type: 'number', description: 'Default Base.' },
  }, required: ['delayMinutes', 'recipients', 'amountInWeiPerRecipient', 'tokenContract'] } },
  { name: 'create_watcher', input_schema: { type: 'object', properties: { triggerPhrase: { type: 'string' }, amountInWeiPerRecipient: { type: 'string' }, tokenContract: { type: 'string' } }, required: ['triggerPhrase', 'amountInWeiPerRecipient', 'tokenContract'] } },
  { name: 'trust_many', input_schema: { type: 'object', properties: { targets: { type: 'array', description: 'The people.', items: { type: 'object' } }, level: { type: 'integer' } }, required: ['targets', 'level'] } },
];
const links = [
  { tool: 'schedule_drop', from: 'connect_drop' },
  { tool: 'create_watcher', from: 'connect_drop', omit: ['recipients'], require: ['amountInWeiPerRecipient'] },
  { tool: 'trust_many', from: 'connect_trust_create', only: ['to'], rename: { to: 'targets' } },
];

test('a platform Connect adds reaches the bot\'s own tools on the next sync', () => {
  const tools = botTools();
  const sync = createToolSchemaSync({ tools, links, logger: quiet });
  sync.sync([liveDrop(['email', 'telegram']), liveTrust]);
  const types = () => tools[0].input_schema.properties.recipients.items.properties.type.enum;
  assert.deepEqual(types(), ['email', 'telegram']);
  sync.sync([liveDrop(['email', 'telegram', 'bluesky']), liveTrust]);
  assert.deepEqual(types(), ['email', 'telegram', 'bluesky']);
  assert.deepEqual(tools[2].input_schema.properties.targets.items.properties.type.enum, ['github', 'bluesky']);
});

test('synced schemas keep the bot\'s own fields and descriptions, take Connect\'s options, never idempotencyKey', () => {
  const tools = botTools();
  createToolSchemaSync({ tools, links, logger: quiet }).sync([liveDrop(), liveTrust]);
  const [sched, watch, trust] = tools.map((t) => t.input_schema);
  assert.deepEqual(sched.properties.delayMinutes, { type: 'number', description: 'minutes' });
  assert.ok(sched.properties.trustFilter, 'new connect_drop option offered');
  assert.equal(sched.properties.idempotencyKey, undefined);
  assert.equal(sched.properties.tokenContract.type, 'string', 'plain types, as the model is shown');
  assert.match(sched.properties.chainId.description, /^Default Base\./);
  assert.deepEqual(sched.required.sort(), ['delayMinutes', 'recipients'], 'chainId is filled by the bot; amount and token follow Connect (NFT and native sends)');
  assert.equal(watch.properties.recipients, undefined, 'the bot picks watcher recipients');
  assert.deepEqual(watch.required, ['triggerPhrase', 'amountInWeiPerRecipient'], 'require keeps an amount the bot tool needs');
  assert.match(trust.properties.targets.description, /^The people\./);
  assert.equal(trust.properties.targets.maxItems, 50);
  assert.deepEqual(trust.required, ['level', 'targets']);
});

test('until Connect answers, and if a source tool disappears, the bot keeps its current schema', () => {
  const tools = botTools();
  const before = structuredClone(tools);
  const sync = createToolSchemaSync({ tools, links, logger: quiet });
  sync.sync([]);
  assert.deepEqual(tools, before);
  assert.deepEqual(sync.pick({ chainId: 1, recipients: [], trustFilter: {}, delayMinutes: 5 }), { chainId: 1, recipients: [] });
  assert.deepEqual([...sync.dropFields].sort(), [...DROP_CORE_FIELDS].sort());
});

test('pick forwards exactly the connect_drop fields Connect accepts', () => {
  const sync = createToolSchemaSync({ tools: [], links: [], logger: quiet });
  sync.sync([liveDrop()]);
  const stored = { delayMinutes: 5, presenceFilter: {}, idempotencyKey: 'old', chainId: 8453, recipients: [{ type: 'bluesky', username: 'a.bsky.social' }], amountInWeiPerRecipient: '1', trustFilter: { mode: 'skip' }, tokenContract: undefined };
  assert.deepEqual(sync.pick(stored), { chainId: 8453, recipients: stored.recipients, amountInWeiPerRecipient: '1', trustFilter: { mode: 'skip' } });
});

test('derivedSchema: optional keeps a Connect-required field optional for the bot', () => {
  const out = derivedSchema({ type: 'object', properties: { presenceFilter: { type: 'object' } }, required: [] }, { properties: { recipients: { type: 'array' }, chainId: {} }, required: ['recipients', 'chainId'] }, { optional: ['recipients'] });
  assert.equal(out.required, undefined);
  assert.ok(out.properties.presenceFilter && out.properties.recipients);
});

test('a hook error never breaks the tool refresh', async () => {
  const tools = [];
  const reg = createMcpRegistry({ tools, listTools: async () => ({ tools: [ro('connect_lookup')] }), logger: quiet, onChange: () => { throw new Error('boom'); } });
  assert.equal((await reg.refresh()).ok, true);
  assert.ok(reg.names.has('connect_lookup'));
});

test('onChange runs on the first refresh and on changes, not on a no-op refresh', async () => {
  let v = 1; let seen = 0;
  const reg = createMcpRegistry({ tools: [], listTools: async () => ({ tools: [ro('connect_lookup', { description: `v${v}` })] }), logger: quiet, onChange: () => { seen++; } });
  await reg.refresh(); await reg.refresh();
  assert.equal(seen, 1);
  v = 2; await reg.refresh();
  assert.equal(seen, 2);
});

// ── trust_many outcome ───────────────────────────────────────────────────────

const people = [{ type: 'github', username: 'a' }, { type: 'bluesky', username: 'b.bsky.social' }, { type: 'wallet', id: '0x1' }];

test('trust outcome: all new or already trusted is a success', () => {
  const o = trustBatchOutcome(people, JSON.stringify({ results: [{ status: 'confirmed', txHash: '0xt' }, { status: 'confirmed', txHash: '0xt' }, { status: 'active', txHash: '0xold' }] }));
  assert.deepEqual([o.success, o.trusted, o.total], [true, 3, 3]);
  assert.deepEqual(o.alreadyTrusted, ['wallet:0x1']);
  assert.deepEqual(o.txHashes, ['0xt', '0xold']);
});

test('trust outcome: still provisioning is named, and not counted as trusted', () => {
  const o = trustBatchOutcome(people, { results: [{ status: 'confirmed' }, { status: 'processing' }, { status: 'confirmed' }] });
  assert.deepEqual([o.success, o.trusted], [false, 2]);
  assert.deepEqual(o.stillProvisioning, ['bluesky:b.bsky.social']);
});

test('trust outcome: an error status means nobody; an unreadable answer is never called a failure to resend', () => {
  const err = trustBatchOutcome(people, '{"httpStatus":400,"message":"signer not enrolled"}');
  assert.deepEqual([err.success, err.trusted], [false, 0]);
  assert.match(err.message, /signer not enrolled.*Nobody was trusted/);
  const odd = trustBatchOutcome(people, '{"ok":true}');
  assert.equal(odd.success, false);
  assert.equal(odd.trusted, undefined);
  assert.match(odd.message, /do not resend/);
});
