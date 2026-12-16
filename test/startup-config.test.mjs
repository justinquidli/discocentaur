// Any AI provider can run the bot: the startup check, and the places that use
// the host's Anthropic client when there is none.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { startupProblem, isUnset } from '../startup-config.js';

const SRC = readFileSync(new URL('../bot.js', import.meta.url), 'utf8');
const grab = (name) => SRC.match(new RegExp(`^(?:async )?function ${name}\\b[\\s\\S]*?\\n}`, 'm'))[0];
const build = (name, deps) => new Function(...Object.keys(deps), `${grab(name)}\nreturn ${name};`)(...Object.values(deps));

test('starts with only a non-Anthropic provider key', () => {
  assert.equal(startupProblem({ DISCORD_TOKEN: 't', DEFAULT_LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'o' }), null);
  assert.equal(startupProblem({ DISCORD_TOKEN: 't', DEFAULT_LLM_PROVIDER: 'gemini', GEMINI_API_KEY: 'g' }), null);
  assert.equal(startupProblem({ DISCORD_TOKEN: 't', DEFAULT_LLM_PROVIDER: 'hermes', NOUS_API_KEY: 'n' }), null);
  assert.equal(startupProblem({ DISCORD_TOKEN: 't', ANTHROPIC_API_KEY: 'a' }), null, 'anthropic is the default');
  assert.equal(startupProblem({ DISCORD_TOKEN: 't', DEFAULT_LLM_PROVIDER: 'minds' }), null, 'Minds is per-user, no host key');
});

test('a missing key is one line pointing at npm run setup', () => {
  const one = startupProblem({ DISCORD_TOKEN: 't', DEFAULT_LLM_PROVIDER: 'openai', ANTHROPIC_API_KEY: 'a' });
  assert.match(one, /^OPENAI_API_KEY is not set \(DEFAULT_LLM_PROVIDER is openai;.*\)\. Run `npm run setup`/);
  assert.ok(!one.includes('\n'));
  const both = startupProblem({});
  assert.match(both, /^DISCORD_TOKEN and ANTHROPIC_API_KEY are not set .*npm run setup/);
  assert.ok(!both.includes('\n'));
  assert.equal(startupProblem({ ANTHROPIC_API_KEY: 'a' }), 'DISCORD_TOKEN is not set. Run `npm run setup` to set the bot up.');
  assert.match(startupProblem({ DISCORD_TOKEN: 't', DEFAULT_LLM_PROVIDER: 'claude' }), /^DEFAULT_LLM_PROVIDER is "claude"\. Use anthropic, openai, gemini or hermes/);
});

test('.env.example placeholders count as unset', () => {
  assert.ok(isUnset('your_discord_bot_token_here'));
  assert.ok(isUnset(''));
  assert.ok(isUnset(undefined));
  assert.ok(!isUnset('sk-ant-123'));
  assert.match(startupProblem({ DISCORD_TOKEN: 'your_discord_bot_token_here', ANTHROPIC_API_KEY: 'a' }), /^DISCORD_TOKEN is not set/);
});

test('bot.js runs the check before building any client or logging in', () => {
  const check = SRC.indexOf('startupProblem(process.env)');
  assert.ok(check > 0);
  assert.ok(check < SRC.indexOf('new Anthropic('));
  assert.ok(check < SRC.indexOf('client.login('));
  assert.ok(!/ANTHROPIC_API_KEY is required/.test(SRC), 'the old hard requirement is gone');
  assert.match(SRC, /const anthropic = isUnset\(ANTHROPIC_API_KEY\) \? null : new Anthropic\(/);
});

class FakeAnthropic { constructor(o) { this.apiKey = o.apiKey; } }

test('getAnthropicClient: no host key gives a clear message; a user key still works', () => {
  const get = build('getAnthropicClient', { anthropic: null, Anthropic: FakeAnthropic, LLM_TIMEOUT: {}, DEFAULT_LLM_PROVIDER: 'openai' });
  assert.throws(() => get(null), /This bot has no Claude key\. DM me `!llm anthropic <key>`.*switch to openai/);
  assert.equal(get('user-key').apiKey, 'user-key');
  const host = new FakeAnthropic({ apiKey: 'host' });
  assert.equal(build('getAnthropicClient', { anthropic: host, Anthropic: FakeAnthropic, LLM_TIMEOUT: {}, DEFAULT_LLM_PROVIDER: 'anthropic' })(null), host);
});

test('a due conditional drop with no host Anthropic key tells the sender instead of crashing', async () => {
  const sent = [];
  const job = { id: 'j', sender_id: 'u', drop_input: JSON.stringify({ condition: 'it rains', dropParams: {} }) };
  const db = { prepare: (sql) => ({ get: () => job, run: () => {} }) };
  const client = { users: { fetch: async () => ({ send: async (m) => { sent.push(m); } }) } };
  let dropped = false;
  const run = build('executeConditionalDrop', {
    db, client, anthropic: null, CLAUDE_MODEL: 'm', braveSearch: async () => [],
    BOT_OWNER_ID: 'u', QUIDLI_API_KEY: 'q', getUserApiKey: () => null, getMembersByStatus: async () => [],
    quidliDrop: async () => { dropped = true; },
  });
  await run('j');
  assert.equal(dropped, false, 'nothing is sent');
  assert.deepEqual(sent, ['⚠️ Conditional drop failed: no Anthropic key on this bot to check the condition']);
});

test('scheduling a conditional drop with no host Anthropic key is refused before anything is stored', () => {
  const block = SRC.slice(SRC.indexOf("if (name === 'conditional_drop') {"));
  const guard = block.indexOf("if (!anthropic) return JSON.stringify({ error: 'Conditional drops need ANTHROPIC_API_KEY on this bot");
  assert.ok(guard > 0);
  assert.ok(guard < block.indexOf('INSERT INTO scheduled_drops'));
});

test('"switch to claude" with no Claude key anywhere says so instead of switching', () => {
  assert.match(SRC, /switchTarget === 'anthropic' && !anthropic\s+&& !getUserLlmKeyFor\(message\.author\.id, 'anthropic'\) && !getUserLlmKeyFor\(message\.author\.id, 'openrouter'\)\) \{\s+await message\.reply\('⚠️ `ANTHROPIC_API_KEY` is not set/);
});
