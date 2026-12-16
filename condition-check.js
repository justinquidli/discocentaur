// Conditional drops: which model checks the condition, and the check itself.
//
// The condition is checked on the SCHEDULER's model. Their own linked keys come
// first; the host's keys only if the host-key gate lets them through. Nobody
// else's key is ever spent on someone's drop.

// Providers whose clients do tool calling here. 'minds' has no tools.
export const CONDITION_PROVIDERS = ['anthropic', 'openai', 'gemini', 'openrouter', 'hermes'];

// Most model calls one check may make (each web search round costs one).
export const CONDITION_MAX_ROUNDS = 5;

/**
 * Pick the key that checks a condition. Returns null when there is none.
 *
 * ownKey(provider)  → { apiKey, model } | null — the scheduler's own linked key
 * hostKeys          → { provider: apiKey | null } — keys the bot holds
 * allowed           → mayUseHostKey() for the scheduler, right now
 * preferred         → the provider the scheduler was using, if known
 * defaultProvider   → the bot's DEFAULT_LLM_PROVIDER
 *
 * Result: { provider, apiKey, model, host }. model is the user's own choice
 * for that provider (or null for the bot's default).
 */
export function pickConditionModel({ ownKey, hostKeys = {}, allowed = false, preferred = null, defaultProvider = null }) {
  const order = [...new Set([preferred, defaultProvider, ...CONDITION_PROVIDERS])]
    .filter((p) => CONDITION_PROVIDERS.includes(p));
  // Allowed people run on the bot's own default, as chat does.
  if (allowed && CONDITION_PROVIDERS.includes(defaultProvider) && hostKeys[defaultProvider]) {
    return { provider: defaultProvider, apiKey: hostKeys[defaultProvider], model: null, host: true };
  }
  for (const p of order) {
    const own = ownKey?.(p);
    if (own?.apiKey) return { provider: p, apiKey: own.apiKey, model: own.model ?? null, host: false };
  }
  if (allowed) {
    for (const p of order) {
      if (hostKeys[p]) return { provider: p, apiKey: hostKeys[p], model: null, host: true };
    }
  }
  return null;
}

export function conditionPrompt(condition, now = new Date()) {
  return `You are a condition evaluator. Determine if the following condition is currently true or false.\n\nCurrent date/time: ${now.toUTCString()}\nCondition: "${condition}"\n\nInstructions:\n1. Search the web using specific, targeted queries. Include the current year (${now.getFullYear()}) in queries about events.\n2. After gathering evidence, output ONLY a raw JSON object on a single line — no markdown, no explanation:\n{"result": true} or {"result": false}`;
}

const SEARCH_TOOL = {
  name: 'web_search',
  description: 'Search the web for current information',
  schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
};

export function parseConditionResult(text) {
  const match = String(text ?? '').match(/\{.*"result"\s*:\s*(true|false).*\}/s);
  return match ? match[1] === 'true' : false;
}

/**
 * Check a condition. Returns true only on an explicit {"result": true}.
 *
 * model  → { kind: 'anthropic' | 'openai' | 'gemini', client, model }
 *          'openai' is any OpenAI-compatible client (OpenAI, OpenRouter, Nous).
 * search → async (query) => results; its errors propagate (the drop fails, not guesses).
 */
export async function evaluateCondition({ kind, client, model }, condition, { search, now = new Date(), maxRounds = CONDITION_MAX_ROUNDS } = {}) {
  const prompt = conditionPrompt(condition, now);
  const run = { anthropic: evalAnthropic, openai: evalOpenAI, gemini: evalGemini }[kind];
  if (!run) throw new Error(`No condition checker for ${kind}`);
  return run(client, model, prompt, search, maxRounds);
}

async function evalAnthropic(client, model, prompt, search, maxRounds) {
  const tools = [{ name: SEARCH_TOOL.name, description: SEARCH_TOOL.description, input_schema: SEARCH_TOOL.schema }];
  let messages = [{ role: 'user', content: prompt }];
  for (let i = 0; i < maxRounds; i++) {
    const res = await client.messages.create({ model, max_tokens: 1024, tools, messages });
    const calls = (res.content ?? []).filter((b) => b.type === 'tool_use');
    if (res.stop_reason === 'tool_use' && calls.length) {
      const results = await Promise.all(calls.map(async (tb) => ({
        type: 'tool_result', tool_use_id: tb.id, content: JSON.stringify(await search(tb.input?.query ?? '')),
      })));
      messages = [...messages, { role: 'assistant', content: res.content }, { role: 'user', content: results }];
      continue;
    }
    return parseConditionResult((res.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\n'));
  }
  return false;
}

async function evalOpenAI(client, model, prompt, search, maxRounds) {
  const tools = [{ type: 'function', function: { name: SEARCH_TOOL.name, description: SEARCH_TOOL.description, parameters: SEARCH_TOOL.schema } }];
  let messages = [{ role: 'user', content: prompt }];
  for (let i = 0; i < maxRounds; i++) {
    const res = await client.chat.completions.create({ model, messages, tools, tool_choice: 'auto' });
    const choice = res.choices?.[0] ?? {};
    const msg = choice.message ?? {};
    // Some compatible providers label tool calls 'stop', so act on them
    // whenever present; a truncated ('length') call is never run.
    if (msg.tool_calls?.length && choice.finish_reason !== 'length') {
      const results = await Promise.all(msg.tool_calls.map(async (tc) => {
        let args;
        try { args = JSON.parse(tc.function?.arguments ?? ''); } catch {
          return { role: 'tool', tool_call_id: tc.id, content: 'Error: arguments were not valid JSON.' };
        }
        return { role: 'tool', tool_call_id: tc.id, content: JSON.stringify(await search(args?.query ?? '')) };
      }));
      messages = [...messages, msg, ...results];
      continue;
    }
    return parseConditionResult(msg.content);
  }
  return false;
}

async function evalGemini(client, model, prompt, search, maxRounds) {
  const config = { tools: [{ functionDeclarations: [{ name: SEARCH_TOOL.name, description: SEARCH_TOOL.description, parameters: SEARCH_TOOL.schema }] }] };
  let contents = [{ role: 'user', parts: [{ text: prompt }] }];
  for (let i = 0; i < maxRounds; i++) {
    const res = await client.models.generateContent({ model, contents, config });
    const parts = res.candidates?.[0]?.content?.parts ?? [];
    const calls = parts.filter((p) => p.functionCall);
    if (calls.length) {
      const responses = await Promise.all(calls.map(async ({ functionCall: { name, args } }) => ({
        functionResponse: { name, response: { result: await search(args?.query ?? '') } },
      })));
      contents = [...contents, { role: 'model', parts }, { role: 'user', parts: responses }];
      continue;
    }
    return parseConditionResult(parts.filter((p) => p.text).map((p) => p.text).join('\n'));
  }
  return false;
}
