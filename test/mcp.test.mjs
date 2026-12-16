/**
 * DiscoCentaur's first tests. Scope is deliberately narrow: the gate that
 * decides which Connect MCP tools the model is allowed to see, and the drop
 * recipient enum that has drifted from the server once already.
 *
 *   npm test
 *
 * bot.js connects to Discord on import, so these extract the functions under
 * test from its source rather than importing it — same approach as TeleCentaur.
 * Replace `grab()` with real imports when bot.js is split into modules.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { selectMcpTools } from '../connect-mcp.js';

const SRC = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'bot.js'), 'utf8');
const grab = (name) => {
  const m = SRC.match(new RegExp(`^(?:async )?function ${name}[\\s\\S]*?\\n}`, 'm'));
  if (!m) throw new Error(`Could not find function ${name} in bot.js — was it renamed?`);
  return m[0];
};
const build = (body, ret, args = {}) =>
  new Function(...Object.keys(args), `${body}\nreturn ${ret};`)(...Object.values(args));

// selectMcpTools lives in connect-mcp.js now; more cases in connect-mcp.test.mjs.
const buildSelect = () => selectMcpTools;

test('read-only tools auto-register, and connect_drop registers as the send tool', () => {
  const selectMcpTools = buildSelect();
  const { register, skipped, annotated } = selectMcpTools([
    { name: 'connect_lookup', annotations: { readOnlyHint: true } },
    { name: 'connect_get_chains', annotations: { readOnlyHint: true } },
    { name: 'connect_drop_balance', annotations: { readOnlyHint: true } },
    { name: 'connect_drop', annotations: { readOnlyHint: false, destructiveHint: true } },
  ]);

  assert.equal(annotated, true);
  assert.deepEqual(skipped, [], 'connect_drop is offered as Connect defines it');
  assert.ok(register.map((t) => t.name).includes('connect_get_chains'));
  assert.equal(register.length, 4);
});

test('an unannotated tool from an annotating server is withheld', () => {
  const selectMcpTools = buildSelect();
  const { register, skipped } = selectMcpTools([
    { name: 'connect_lookup', annotations: { readOnlyHint: true } },
    { name: 'connect_execute' },
    { name: 'connect_settle', annotations: {} },
  ]);

  assert.deepEqual(register.map((t) => t.name), ['connect_lookup']);
  assert.deepEqual(skipped, ['connect_execute', 'connect_settle']);
});

test('a server with no annotations falls back to the legacy allowlist', () => {
  const selectMcpTools = buildSelect();
  const { register, skipped, annotated } = selectMcpTools([
    { name: 'connect_lookup' },
    { name: 'connect_me' },
    { name: 'connect_drop' },
    { name: 'connect_get_chains' },
  ]);

  assert.equal(annotated, false);
  assert.deepEqual(register.map((t) => t.name), ['connect_lookup', 'connect_me']);
  assert.ok(skipped.includes('connect_drop'));
  assert.ok(skipped.includes('connect_get_chains'), 'unknown tools stay out until annotated');
});

test('selectMcpTools survives a malformed tools/list', () => {
  const selectMcpTools = buildSelect();
  assert.deepEqual(selectMcpTools(undefined).register, []);
  assert.deepEqual(selectMcpTools([null, {}, { name: '' }]).register, []);
});

test('no hand-kept platform list: recipient types come from Connect', () => {
  // A hand-written list drifted twice: Slack (connect_lookup had it, the drop
  // schema did not) and Bluesky (Connect added it, the bot never heard). The
  // bot's own tools now copy their recipient schema from Connect's live tools
  // (createToolSchemaSync), so no platform enum may be written in bot.js.
  const enums = [...SRC.matchAll(/enum: \[([^\]]*)\]/g)].map((m) => m[1]);
  const platformEnum = enums.find((e) => /'(farcaster|github|telegram|bluesky)'/.test(e));
  assert.equal(platformEnum, undefined, `bot.js hard-codes platforms: [${platformEnum}]`);
  assert.doesNotMatch(SRC, /Supported identity types:/);
  assert.match(SRC, /createToolSchemaSync\(\{/);
  assert.match(SRC, /onChange: toolSchemaSync\.sync/);
});

test('a keyless call omits the api-key header entirely', async () => {
  // A header the server cannot verify — including the literal "undefined" a
  // missing value stringifies to — is a 401, so the public tools would fail for
  // exactly the users who have no key. No header is not a bad header.
  const seen = [];
  const env = build(
    ['const MCP_URL = "https://mcp.example/";', grab('mcpRpc')].join('\n'),
    'mcpRpc',
    { fetch: async (_url, init) => {
        seen.push(init.headers);
        return { ok: true, json: async () => ({ result: { tools: [] } }) };
      },
      AbortController, setTimeout, clearTimeout },
  );

  await env('tools/list', {}, null);
  await env('tools/list', {}, 'real-key');

  assert.equal('x-api-key' in seen[0], false, 'no key must mean no header');
  assert.equal(seen[1]['x-api-key'], 'real-key');
});

test('only auth and quota failures are turned into user-facing advice', () => {
  const mcpFailureReason = build(
    [SRC.match(/^const MCP_AUTH_ERROR_RE = .*$/m)[0],
     SRC.match(/^const MCP_QUOTA_ERROR_RE = .*$/m)[0],
     grab('mcpFailureReason')].join('\n'),
    'mcpFailureReason',
  );

  assert.equal(mcpFailureReason(new Error('MCP tools/call HTTP 401: no key')), 'auth');
  assert.equal(mcpFailureReason(new Error('Unauthorized')), 'auth');
  assert.equal(mcpFailureReason(new Error('MCP tools/call HTTP 429: slow down')), 'quota');
  assert.equal(mcpFailureReason(new Error('rate limit exceeded')), 'quota');
  // Anything else must keep throwing — swallowing a 500 as "get a key" would
  // send the user chasing the wrong problem.
  assert.equal(mcpFailureReason(new Error('MCP tools/call HTTP 500: upstream down')), null);
  assert.equal(mcpFailureReason(new Error('The operation was aborted')), null);
  assert.equal(mcpFailureReason(undefined), null);
});

// ── multi-chain explorer links ────────────────────────────────────────────────
// The bot was confined to Base because every link it produced was a basescan
// link, so a transfer on another chain would be reported with a URL that does
// not resolve. quidliDrop now attaches the right link for the chain it used.
test('explorer links follow the chain the drop was sent on', () => {
  const map = SRC.match(/^const CHAIN_EXPLORERS = \{[\s\S]*?\n\};/m);
  assert.ok(map, 'CHAIN_EXPLORERS not found in bot.js');
  const url = new Function(`${map[0]}; ${grab('explorerTxUrl')}; return explorerTxUrl;`)();

  assert.equal(url(8453, '0xabc'), 'https://basescan.org/tx/0xabc');
  assert.equal(url(1399811149, '5xTr'), 'https://solscan.io/tx/5xTr');
  assert.equal(url(143, '0xabc'), 'https://monadscan.com/tx/0xabc');
  assert.equal(url(4663, '0xabc'), 'https://robinhoodchain.blockscout.com/tx/0xabc');
  assert.equal(url('8453', '0xabc'), 'https://basescan.org/tx/0xabc', 'chainId may arrive as a string');
  assert.equal(url(999999, '0xabc'), null, 'unknown chains get no link rather than a wrong one');
  assert.equal(url(8453, undefined), null, 'no hash, no link');
});

test('the hand-written drop tool and the REST + x402 client are gone', () => {
  assert.ok(!/name: '(quidli|connect)_drop'/.test(SRC), 'connect_drop comes from the MCP, not a local definition');
  assert.ok(!/quidliFetch|walletClient/.test(SRC));
});

// ── fabricated transaction links ──────────────────────────────────────────────
// Kimi K2.6 was observed narrating a "transaction sent" message with an invented
// hash instead of calling the drop tool. TeleCentaur has stripped those since;
// DiscoCentaur runs the same model and had no such guard until now.
test('invented transaction links are stripped, real ones survive', () => {
  const reLine = SRC.match(/^const EXPLORER_TX_RE = .*$/m);
  assert.ok(reLine, 'EXPLORER_TX_RE not found in bot.js');
  const sanitize = new Function(`${reLine[0]}; ${grab('sanitizeUnverifiedTxClaims')}; return sanitizeUnverifiedTxClaims;`)();

  const realEvm = `https://basescan.org/tx/0x${'a'.repeat(64)}`;
  assert.ok(sanitize(`done ${realEvm}`, [realEvm]).includes(realEvm), 'a real link must survive');

  const invented = `https://basescan.org/tx/0x${'b'.repeat(64)}`;
  const out = sanitize(`sent it! ${invented}`, [realEvm]);
  assert.ok(!out.includes(invented), 'an invented link must be stripped');
  assert.match(out, /unverified transaction link removed/);

  // nothing sent this turn means nothing may be claimed
  assert.ok(!sanitize(`sent it! ${realEvm}`, []).includes(realEvm));

  // Solana signatures are case-sensitive base58, not hex
  const realSol = 'https://solscan.io/tx/4KmXsPqRt9vBnW2gYzLc';
  assert.ok(sanitize(`done ${realSol}`, [realSol]).includes(realSol), 'real Solana links survive');
  assert.ok(!sanitize('done https://solscan.io/tx/9zzFAKE11', [realSol]).includes('9zzFAKE11'));
});

// ── connect_me: private accounts are hidden, but said to exist ───────────────
test('connect_me says private accounts exist: a count elsewhere, platform names only in a DM', () => {
  const redact = new Function(`${grab('redactConnectMe')}; return redactConnectMe;`)();
  const raw = JSON.stringify({ accounts: [
    { platform: 'bluesky', username: 'secret.bsky.social', exposed: false },
    { platform: 'phone', socialId: '+33600000000', exposed: false },
    { platform: 'github', username: 'justinquidli', exposed: true },
  ] });
  const group = JSON.parse(redact(raw));
  assert.deepEqual(group.privateAccounts, { count: 2 });
  assert.doesNotMatch(JSON.stringify(group), /bluesky|phone|secret|\+336/, 'no private platform or identifier in a group');
  assert.match(group.note, /Never say an account is not linked/);
  const dm = JSON.parse(redact(raw, { privateChat: true }));
  assert.deepEqual(dm.privateAccounts, { count: 2, platforms: ['bluesky', 'phone'] });
  assert.doesNotMatch(JSON.stringify(dm), /secret\.bsky|\+336/, 'never handles or numbers, even in a DM');
  assert.equal(JSON.parse(redact(JSON.stringify({ accounts: [{ platform: 'github', exposed: true }] }))).privateAccounts, undefined);
});

// ── DM key commands never reach the model (2026-12-16) ───────────────────────
// "!Connect KEY", "!connect\nKEY" or "!LLM openai sk-…" didn't match the
// handlers and went to the AI provider as chat, key included.

test('DM key commands are recognised however they are typed', () => {
  const RE = SRC.match(/const DM_KEY_COMMAND_RE = (\/.*\/i);/)[1];
  const norm = build(`const DM_KEY_COMMAND_RE = ${RE};\n${grab('normalizeDmCommand')}`, 'normalizeDmCommand');
  assert.equal(norm('!Connect abc123'), '!connect abc123');
  assert.equal(norm('!connect\nabc123'), '!connect abc123');
  assert.equal(norm('  !CONNECT:  abc123 '), '!connect abc123');
  assert.equal(norm('!LLM openai sk-123'), '!llm openai sk-123');
  assert.equal(norm('!llm\topenai\nsk-123 gpt'), '!llm openai sk-123 gpt');
  assert.equal(norm('!Minds key mind'), '!minds key mind');
  assert.equal(norm('!LLM-Remove Nous'), '!llm-remove Nous');
  assert.equal(norm('!connect'), '!connect ', 'bare command still reaches its handler (which asks for the key)');
  assert.equal(norm('!connectivity check'), '!connectivity check', 'other words are left alone');
  assert.equal(norm('hello there'), 'hello there');
});

test('a key command anywhere else in a DM is refused, not sent to the model', () => {
  const i = SRC.indexOf('async function handleDM(');
  const body = SRC.slice(i, SRC.indexOf('\n}\n', i));
  assert.match(body, /const content = normalizeDmCommand\(message\.content\)/);
  const guard = body.indexOf('if (KEY_IN_CHANNEL_RE.test(content))');
  assert.ok(guard > 0 && guard < body.indexOf('await handleMessage(message)'));
});

test('!llm-remove maps nous to hermes and reports what really happened', () => {
  const i = SRC.indexOf("content.startsWith('!llm-remove ')");
  const block = SRC.slice(i, i + 1200);
  assert.match(block, /\{ nous: 'hermes' \}/);
  assert.match(block, /nothing was removed/);
});

// ── Server tools: home server only, and only what the asker can see ──────────

test('message search only covers home-server channels the asker can read', () => {
  const fn = grab('searchDiscordMessages');
  assert.match(fn, /channel\.guildId !== activeGuild\?\.id/);
  assert.match(fn, /permissionsFor\(requester\)/);
  assert.match(fn, /PermissionFlagsBits\.ViewChannel, PermissionFlagsBits\.ReadMessageHistory/);
  assert.ok(fn.indexOf('permissionsFor') < fn.indexOf('messages.fetch'), 'checked before reading anything');
});

test('member, presence and search tools require a home-server member', () => {
  for (const tool of ['discord_get_role_members', 'discord_get_members_by_status', 'discord_search_messages']) {
    const i = SRC.indexOf(`if (name === '${tool}')`);
    assert.match(SRC.slice(i, i + 500), /await requireHomeMember\(senderId, currentChannelId\)/, tool);
  }
  assert.equal((SRC.match(/if \(input\.presenceFilter\) await requireHomeMember/g) ?? []).length, 2, 'presence-based scheduled and conditional drops');
});

test('requireHomeMember refuses other servers and non-members', async () => {
  const home = { id: 'home', members: { fetch: async (id) => (id === 'member' ? { id } : Promise.reject(new Error('Unknown Member'))) } };
  const client = { channels: { fetch: async (id) => ({ guildId: id === 'other-chan' ? 'other' : 'home' }) } };
  const req = build(grab('requireHomeMember'), 'requireHomeMember', { activeGuild: home, client });
  assert.deepEqual(await req('member', 'home-chan'), { id: 'member' });
  await assert.rejects(req('member', 'other-chan'), /home server/);
  await assert.rejects(req('stranger', 'home-chan'), /Only members/);
  await assert.rejects(req('stranger', null), /Only members/, 'a DM from outside the server');
});
