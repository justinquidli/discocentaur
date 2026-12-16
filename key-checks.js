// Checks that a key works, with one tiny real request to the service it
// belongs to. Used by `npm run setup` (the host's keys) and by the bot's
// guided setup (/setup, !setup: a member's own keys), so both say the same
// thing about the same key.
//
// Nothing here logs, stores or returns a key. Each check returns
// { ok: true, ... } or { ok: false, why } where `why` is one plain sentence
// for the person who pasted the key. Network failures throw; callers decide
// what to say.
//
// Side-effect free (fetch is injectable) so tests can import it.
// Shared byte-for-byte between TeleCentaur and DiscoCentaur.
import { nousUserTag } from './nous-tags.js';
import { CHAINS } from './default-chain.js';

const CONNECT_MCP = 'https://mcp.connect.quid.li/';

// A real one-token request with the bot's default model, not just a key lookup:
// listing models works on an account with no credit, and the bot would then
// fail on its first message. Costs a fraction of a cent.
export const CHECK_MODEL = 'claude-sonnet-4-6';
export async function checkAnthropic(key, model = CHECK_MODEL, fetchImpl = fetch) {
  const res = await fetchImpl('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }),
  });
  if (res.ok) return { ok: true };
  let msg = '';
  try { msg = String((await res.json())?.error?.message ?? ''); } catch { /* no body */ }
  if (res.status === 401) return { ok: false, why: 'Anthropic rejected this key.' };
  if (/credit balance/i.test(msg)) {
    return { ok: false, noCredit: true, why: 'This key works, but the account has no credit. Add some at https://console.anthropic.com/settings/billing' };
  }
  if (res.status === 403 || res.status === 404) return { ok: false, why: `This key can't use ${model}. ${msg}`.trim() };
  if (res.status === 429 || res.status === 529) return { ok: true, busy: true }; // the key is fine; Anthropic is busy
  return { ok: false, why: `Anthropic answered ${res.status}${msg ? `: ${msg}` : ''}. Try again in a minute.` };
}

// OpenAI and Nous Portal speak the same API.
export async function checkOpenAICompatible({ baseURL, key, model, billing }, fetchImpl = fetch) {
  const res = await fetchImpl(`${baseURL}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }),
  });
  if (res.ok) return { ok: true };
  let err = {};
  try { err = (await res.json())?.error ?? {}; } catch { /* no body */ }
  const msg = String(err.message ?? '');
  if (res.status === 401) return { ok: false, why: 'This key was rejected.' };
  if (err.code === 'insufficient_quota' || /quota|credit|billing|balance/i.test(msg)) {
    return { ok: false, noCredit: true, why: `This key works, but the account has no credit. Add some at ${billing}` };
  }
  if (res.status === 404 || err.code === 'model_not_found') return { ok: false, why: `This key can't use ${model}. ${msg}`.trim() };
  if (res.status === 429 || res.status >= 500) return { ok: true, busy: true };
  return { ok: false, why: `The provider answered ${res.status}${msg ? `: ${msg}` : ''}.` };
}

// Gemini: list the models this key can use, pick a Flash model, then make a
// one-token request with it (that is where a missing quota shows up).
export async function checkGemini(key, preferred, fetchImpl = fetch) {
  const base = 'https://generativelanguage.googleapis.com/v1beta';
  const list = await fetchImpl(`${base}/models?key=${encodeURIComponent(key)}&pageSize=200`);
  if (list.status === 400 || list.status === 401 || list.status === 403) return { ok: false, why: 'Google rejected this key.' };
  if (!list.ok) return { ok: false, why: `Google answered ${list.status}. Try again in a minute.` };
  const names = ((await list.json()).models ?? [])
    .filter((m) => (m.supportedGenerationMethods ?? []).includes('generateContent'))
    .map((m) => String(m.name).replace(/^models\//, ''));
  const model = [preferred, 'gemini-2.5-flash'].find((m) => m && names.includes(m))
    ?? names.find((n) => /^gemini-[\d.]+-flash$/.test(n)) ?? names.find((n) => /flash/.test(n));
  if (!model) return { ok: false, why: 'This key has no Gemini model it can use.' };
  const res = await fetchImpl(`${base}/models/${model}:generateContent?key=${encodeURIComponent(key)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ contents: [{ parts: [{ text: 'hi' }] }], generationConfig: { maxOutputTokens: 1 } }),
  });
  if (res.ok || res.status === 429 || res.status >= 500) return { ok: true, model, busy: !res.ok };
  let msg = '';
  try { msg = String((await res.json())?.error?.message ?? ''); } catch { /* no body */ }
  return { ok: false, why: `Google answered ${res.status}${msg ? `: ${msg}` : ''}.` };
}

// Nous Portal retires free models without notice, so setup reads the live list
// and uses the first model that both exists and answers a tool call (the bot
// can't look anyone up or send without tools).
const NOUS = 'https://inference-api.nousresearch.com/v1';
const TOOL_PROBE = [{ type: 'function', function: { name: 'ping', description: 'Reply with ok', parameters: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] } } }];
// The bot's default (NOUS_MODEL in bot.js). Tried right after the model in
// .env, so an old retired choice falls back to it before any other free model.
export const DEFAULT_NOUS_MODEL = 'upstage/solar-mini-4-5:free';
export async function checkNous(key, preferred, fetchImpl = fetch) {
  const list = await fetchImpl(`${NOUS}/models`);
  if (!list.ok) return { ok: false, why: `Nous Portal answered ${list.status}. Try again in a minute.` };
  const models = (await list.json()).data ?? [];
  const toolCapable = (m) => (m.supported_parameters ?? []).includes('tools');
  const ids = new Set(models.map((m) => m.id));
  const candidates = [
    ...[preferred, DEFAULT_NOUS_MODEL].filter((id) => id && ids.has(id)),
    ...models.filter((m) => m.id.endsWith(':free') && toolCapable(m)).map((m) => m.id),
  ].filter((id, i, a) => a.indexOf(id) === i);
  if (!candidates.length) return { ok: false, why: 'Nous Portal lists no free model that supports tools right now. Set NOUS_MODEL to a paid one in .env.' };
  for (const model of candidates) {
    const res = await fetchImpl(`${NOUS}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, max_tokens: 50, messages: [{ role: 'user', content: 'Call ping.' }], tools: TOOL_PROBE, tags: [nousUserTag(key)] }),
    });
    if (res.status === 401) return { ok: false, why: 'This key was rejected.' };
    let body = {};
    try { body = await res.json(); } catch { /* no body */ }
    const msg = String(body?.error?.message ?? body?.message ?? '');
    if (/quota|credit|balance/i.test(msg)) return { ok: false, noCredit: true, why: 'This key works, but the account has no credit. Add some at https://portal.nousresearch.com' };
    if (res.ok && body.choices) return { ok: true, model };
  }
  return { ok: false, why: `None of these models answered a tool call: ${candidates.join(', ')}. Try again later, or set NOUS_MODEL in .env.` };
}

/** Checks a key for the chosen provider. Gemini and Nous also return the model to use. */
export async function checkProvider(id, key, env = {}, fetchImpl = fetch) {
  if (id === 'anthropic') return checkAnthropic(key, env.CLAUDE_MODEL || CHECK_MODEL, fetchImpl);
  if (id === 'openai') return checkOpenAICompatible({ baseURL: 'https://api.openai.com/v1', key, model: env.OPENAI_MODEL || 'gpt-4o', billing: 'https://platform.openai.com/settings/organization/billing' }, fetchImpl);
  if (id === 'hermes') return checkNous(key, env.NOUS_MODEL, fetchImpl);
  if (id === 'gemini') return checkGemini(key, env.GEMINI_MODEL, fetchImpl);
  return { ok: false, why: `unknown provider ${id}` };
}

async function connectTool(key, name, args, fetchImpl) {
  const res = await fetchImpl(CONNECT_MCP, {
    method: 'POST',
    headers: { 'x-api-key': key, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  if (res.status === 401 || res.status === 403) return { ok: false, auth: true };
  if (!res.ok) return { ok: false, why: `Connect answered ${res.status}` };
  const body = await res.json();
  const text = (body.result?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  if (body.error || body.result?.isError) return { ok: false, why: body.error?.message ?? text.slice(0, 200) };
  try { return { ok: true, data: JSON.parse(text) }; } catch { return { ok: true, data: null }; }
}

// Solana sends cost the sender a small fee, and paying a token to someone for
// the first time opens their token account (about 0.002 SOL). Below this, warn.
export const MIN_SOL_LAMPORTS = 10_000_000n; // 0.01 SOL

export async function checkConnect(key, fetchImpl = fetch, chain = CHAINS.base) {
  const me = await connectTool(key, 'connect_me', {}, fetchImpl);
  if (me.auth) return { ok: false, why: 'Connect rejected this key. Get a new one at https://connect.quidli.xyz/payouts (Enable API access).' };
  if (!me.ok) return { ok: false, why: me.why ?? 'Connect did not answer. Try again in a minute.' };
  const bal = await connectTool(key, 'connect_drop_balance', { chainId: chain.id }, fetchImpl);
  const native = bal.ok ? (bal.data?.assets ?? []).find((a) => a.type === 'native') : null;
  let lowGas = false;
  try {
    const have = BigInt(native?.balanceInWei ?? 0);
    lowGas = !chain.sponsored && bal.ok && (chain.id === CHAINS.solana.id ? have < MIN_SOL_LAMPORTS : have === 0n);
  } catch { lowGas = true; }
  return {
    ok: true,
    username: me.data?.profile?.username ?? null,
    smartSendWallet: bal.ok ? (bal.data?.walletAddress ?? null) : null,
    lowGas,
  };
}

// The chains to offer: the known chains that Connect sends on right now,
// Base first. If Connect can't be asked, all of them.
export async function chainChoices(key, fetchImpl = fetch) {
  const all = Object.entries(CHAINS).map(([slug, c]) => ({ slug, ...c }));
  const r = await connectTool(key, 'connect_get_chains', {}, fetchImpl).catch(() => ({ ok: false }));
  const live = r.ok && Array.isArray(r.data?.chains) ? r.data.chains.filter((c) => !c.isTestnet && c.features?.drop !== false).map((c) => Number(c.chainId)) : null;
  return live?.length ? all.filter((c) => live.includes(c.id)) : all;
}

// OpenRouter speaks the OpenAI API. The bot's default model there is openai/gpt-4o.
export const OPENROUTER_DEFAULT_MODEL = 'openai/gpt-4o';
export function checkOpenRouter(key, model = OPENROUTER_DEFAULT_MODEL, fetchImpl = fetch) {
  return checkOpenAICompatible({ baseURL: 'https://openrouter.ai/api/v1', key, model, billing: 'https://openrouter.ai/settings/credits' }, fetchImpl);
}

// Bankr: a read-only wallet lookup, so checking a key never trades.
export async function checkBankr(key, fetchImpl = fetch) {
  const res = await fetchImpl('https://api.bankr.bot/wallet/portfolio?chains=base', { headers: { 'X-API-Key': key } });
  if (res.ok) return { ok: true };
  if (res.status === 401) return { ok: false, why: 'Bankr rejected this key.' };
  if (res.status === 403) return { ok: false, why: 'Bankr accepted this key but it can\'t use the wallet. At bankr.bot/api, turn on Agent API and Wallet API and turn off Read Only.' };
  if (res.status === 429 || res.status >= 500) return { ok: true, busy: true };
  return { ok: false, why: `Bankr answered ${res.status}. Try again in a minute.` };
}

/**
 * A member's AI key, for the provider they picked. models: the bot's own
 * defaults ({ anthropic, openai, gemini, hermes, openrouter }), so the check
 * uses the model the bot will run. Gemini and Nous also return the model that
 * answered.
 */
export function checkAiKey(provider, key, models = {}, fetchImpl = fetch) {
  if (provider === 'openrouter') return checkOpenRouter(key, models.openrouter || OPENROUTER_DEFAULT_MODEL, fetchImpl);
  return checkProvider(provider, key, {
    CLAUDE_MODEL: models.anthropic, OPENAI_MODEL: models.openai, GEMINI_MODEL: models.gemini, NOUS_MODEL: models.hermes,
  }, fetchImpl);
}
