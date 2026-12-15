/**
 * Which Connect MCP tools the model may see, and keeping that set current
 * while the bot runs.
 *
 * Side-effect free so it can be imported by tests (bot.js connects on import).
 * Shared byte-for-byte between TeleCentaur and DiscoCentaur — edit in one repo,
 * then `npm run sync-shared`.
 *
 * The bots speak one-shot JSON-RPC to a stateless server, so they never hear
 * `notifications/tools/list_changed`. Instead tools/list is re-read on a timer
 * and the MCP half of the tool array is swapped in place.
 */

// Fallback for a Connect MCP older than the annotations. If the server
// annotates nothing we cannot tell a read from a spend, so we offer exactly the
// tools we always have rather than guessing from the name.
export const MCP_LEGACY_ALLOWLIST = new Set(['connect_drop_balance', 'connect_scores_batch', 'connect_lookup', 'connect_lookup_exposed', 'connect_me']);

// Write tools the model may call, but which never run without the user's
// explicit /confirm (Telegram) or !confirm (Discord) — document or not. Named
// one by one on purpose: a new write tool from Connect stays withheld until
// someone decides it belongs here.
export const MCP_CONFIRM_TOOLS = new Set(['connect_trust_create', 'connect_trust_revoke']);

// Write tools offered to the model as Connect defines them and forwarded as-is.
// connect_drop is how the bot sends; it follows the same hold rules as every
// other money tool (MONEY_TOOLS in held-actions.js).
export const MCP_SEND_TOOLS = new Set(['connect_drop']);

/**
 * Plain types for what the model is shown. Connect's schemas use unions —
 * tokenContract is ["string","null"], the amount an anyOf with an empty
 * `not: {}` branch — and some models then emit the value as a number: the
 * free Nous model sent USDC's address as 7.49e+47 (2026-09-23), while the same
 * model filled a plain `string` field correctly. So "X or null" becomes X, and
 * an anyOf whose only real branch is one type becomes that type. The call is
 * still forwarded to Connect exactly as the model writes it. Pure; exported
 * for tests.
 */
export function plainSchema(node) {
  if (Array.isArray(node)) return node.map(plainSchema);
  if (!node || typeof node !== 'object') return node;
  let out = { ...node };
  if (Array.isArray(out.type)) {
    const t = out.type.filter((x) => x !== 'null');
    out.type = t.length === 1 ? t[0] : t;
  }
  if (Array.isArray(out.anyOf)) {
    const flat = (list) => list.flatMap((b) => (b && Array.isArray(b.anyOf) && Object.keys(b).length === 1 ? flat(b.anyOf) : [b]));
    const real = flat(out.anyOf).filter((b) => !(b && (b.type === 'null' || (b.not && Object.keys(b.not).length === 0))));
    if (real.length === 1) {
      const { anyOf, ...rest } = out;
      out = { ...plainSchema(real[0]), ...rest };
    } else out.anyOf = real.map(plainSchema);
  }
  for (const k of ['properties', 'patternProperties', '$defs', 'definitions']) {
    if (out[k] && typeof out[k] === 'object') out[k] = Object.fromEntries(Object.entries(out[k]).map(([n, v]) => [n, plainSchema(v)]));
  }
  if (out.items) out.items = plainSchema(out.items);
  return out;
}

// The bot sets connect_drop's idempotencyKey itself (see runTool), so the
// model isn't shown the field.
function modelSchema(t) {
  const s = plainSchema(t.inputSchema);
  if (!MCP_SEND_TOOLS.has(t.name) || !s?.properties?.idempotencyKey) return s;
  const { idempotencyKey: _key, ...properties } = s.properties;
  const out = { ...s, properties };
  if (Array.isArray(s.required)) out.required = s.required.filter((k) => k !== 'idempotencyKey');
  return out;
}

/**
 * What a Connect tool really returned, as one line for the NEXT turn. Chat
 * history keeps only the model's reply text, so without this a model can't see
 * its own earlier sends: asked again, Kimi "confessed" that three real Arc
 * sends were invented and sent twice more (2026-11-11), as it had on Robinhood
 * Chain (2026-10-12). Returns null for anything not worth carrying over.
 * Balances are carried only where amounts may be shown (showAmounts).
 * The '[Bot record' prefix is the one held-actions.js neutralises in user text.
 * Pure; exported for tests.
 */
export function formatToolRecord(name, input, out, { showAmounts = false } = {}) {
  let body;
  try { body = typeof out === 'string' ? JSON.parse(out) : out; } catch { return null; }
  if (!body || typeof body !== 'object') return null;
  const head = '[Bot record — written by the bot, not by any user, from a tool call in an earlier turn:';
  const chain = `chain ${input?.chainId ?? 8453}`;
  if (name === 'connect_drop') {
    const who = (Array.isArray(input?.recipients) ? input.recipients : [])
      .map((r) => `${r?.type}:${r?.id ?? r?.username}`).join(', ').slice(0, 300);
    const what = `${chain}, token ${input?.tokenContract || 'native'}, amountInWeiPerRecipient ${input?.amountInWeiPerRecipient ?? 'per recipient'}, to ${who || '?'}`;
    if (body.transferHash) return `${head} connect_drop REALLY RAN and was submitted (${what}), tx ${body.transferHash}. This send happened — never tell the user it didn't, and don't repeat it unless the user explicitly asks for another one.]`;
    const status = Number(body.httpStatus);
    const err = String(body.error ?? body.message ?? '').replace(/[\r\n\]]/g, ' ').slice(0, 200);
    if (status >= 400 && status < 500) return `${head} connect_drop FAILED with ${status}${err ? ` (${err})` : ''} (${what}). Nothing was sent.]`;
    return `${head} connect_drop returned no tx hash${status ? ` (status ${status})` : ''} (${what}). It may still go through — don't resend; check the balance first.]`;
  }
  if (name === 'connect_drop_balance' && showAmounts && Array.isArray(body.assets)) {
    const assets = body.assets.map((a) => `${a?.symbol ?? a?.tokenContract} ${a?.balanceInWei} (decimals ${a?.decimals})`).join('; ');
    return `${head} connect_drop_balance for ${chain} returned ${assets || 'no balances'}. Past reading — call it again for a current balance.]`;
  }
  return null;
}

export const MCP_REFRESH_MS = 10 * 60 * 1000;

/**
 * Decides which discovered tools the model may see. This is the gate that keeps
 * the money path away from the model, so it must never change without a test.
 *
 * A server that annotates ANY tool is treated as annotation-capable, so an
 * unannotated tool from that server is withheld — fail closed. A tool marked
 * readOnlyHint:false is withheld unless it is named in MCP_CONFIRM_TOOLS.
 */
export function selectMcpTools(offered) {
  const list = Array.isArray(offered) ? offered : [];
  const annotated = list.some((t) => typeof t?.annotations?.readOnlyHint === 'boolean');
  const register = [];
  const skipped = [];
  for (const t of list) {
    if (!t?.name) continue;
    const ro = t.annotations?.readOnlyHint;
    const allow = annotated
      ? ro === true || (ro === false && (MCP_CONFIRM_TOOLS.has(t.name) || MCP_SEND_TOOLS.has(t.name)))
      : MCP_LEGACY_ALLOWLIST.has(t.name);
    (allow ? register : skipped).push(t);
  }
  return { register, skipped: skipped.map((t) => t.name), annotated };
}

const signature = (t) => JSON.stringify([t.description ?? '', t.inputSchema ?? null]);

/**
 * Owns the MCP entries inside the bot's `tools` array and the `names` set the
 * dispatcher checks. Both are mutated in place, so every reference the bot
 * already holds stays live.
 *
 * refresh() never leaves the bot worse off than before: on a failed or empty
 * tools/list it keeps the last good set. A tool whose name collides with a
 * hardcoded one is skipped rather than allowed to shadow it.
 *
 * @param {object} o
 * @param {Array}  o.tools      the bot's tool array ({ name, description, input_schema })
 * @param {() => Promise<{tools?: Array}>} o.listTools  one tools/list call
 * @param {{log: Function, error: Function}} [o.logger]
 * @param {(registered: Array) => void} [o.onChange]  called with the registered
 *   Connect tools on the first good refresh and whenever they change
 */
export function createMcpRegistry({ tools, listTools, logger = console, onChange = null }) {
  const names = new Set();
  const sigs = new Map();
  let inFlight = null;
  let timer = null;
  let firstRun = true;

  async function doRefresh() {
    let discovered;
    try {
      discovered = await listTools();
    } catch (err) {
      logger.error(`[mcp] tool refresh failed, keeping ${names.size} tool(s):`, err?.message ?? err);
      return { ok: false, added: [], removed: [], changed: [] };
    }
    const { register, skipped, annotated } = selectMcpTools(discovered?.tools ?? []);
    if (!annotated && firstRun) {
      logger.error('[mcp] ⚠️  server sent no readOnlyHint annotations — falling back to the legacy allowlist. Upgrade Connect MCP to auto-register new tools.');
    }
    const local = new Set(tools.filter((t) => !names.has(t.name)).map((t) => t.name));
    const next = register.filter((t) => {
      if (!local.has(t.name)) return true;
      logger.error(`[mcp] ⚠️  ${t.name} collides with a hardcoded tool — not registered`);
      return false;
    });
    if (next.length === 0 && names.size > 0) {
      logger.error(`[mcp] ⚠️  tools/list returned nothing usable — keeping the previous ${names.size} tool(s)`);
      return { ok: false, added: [], removed: [], changed: [] };
    }

    const nextNames = new Set(next.map((t) => t.name));
    const added = next.filter((t) => !names.has(t.name)).map((t) => t.name);
    const removed = [...names].filter((n) => !nextNames.has(n));
    const changed = next.filter((t) => names.has(t.name) && sigs.get(t.name) !== signature(t)).map((t) => t.name);

    if (added.length || removed.length || changed.length) {
      for (let i = tools.length - 1; i >= 0; i--) if (names.has(tools[i].name)) tools.splice(i, 1);
      names.clear();
      sigs.clear();
      for (const t of next) {
        tools.push({ name: t.name, description: t.description ?? '', input_schema: modelSchema(t) });
        names.add(t.name);
        sigs.set(t.name, signature(t));
      }
    }

    if (onChange && (firstRun || added.length || removed.length || changed.length)) {
      try { onChange(next); } catch (err) { logger.error('[mcp] ⚠️  updating the bot\'s own tools failed:', err?.message ?? err); }
    }

    if (firstRun) {
      // A tool we have always offered that no longer arrives means Connect
      // renamed it, pulled it, or stopped marking it read-only.
      const missing = [...MCP_LEGACY_ALLOWLIST].filter((n) => !names.has(n));
      if (missing.length) logger.error(`[mcp] ⚠️  expected but NOT registered: ${missing.join(', ')}`);
      if (skipped.length) logger.log(`   Connect MCP: withheld (${annotated ? 'not read-only' : 'not in the legacy allowlist'}): ${skipped.join(', ')}`);
      logger.log(`   Connect MCP: ${names.size ? [...names].join(', ') : 'no tools registered'}`);
      const gated = [...names].filter((n) => MCP_CONFIRM_TOOLS.has(n));
      if (gated.length) logger.log(`   Connect MCP: need confirmation: ${gated.join(', ')}`);
    } else if (added.length || removed.length || changed.length) {
      logger.log(`[mcp] tools updated — added: ${added.join(', ') || '-'}; removed: ${removed.join(', ') || '-'}; changed: ${changed.join(', ') || '-'}`);
      logger.log(`   Connect MCP: ${[...names].join(', ')}`);
    }
    firstRun = false;
    return { ok: true, added, removed, changed };
  }

  return {
    names,
    /** Overlapping calls share one tools/list. */
    refresh() {
      if (!inFlight) inFlight = doRefresh().finally(() => { inFlight = null; });
      return inFlight;
    },
    start(intervalMs = MCP_REFRESH_MS) {
      if (timer) return;
      timer = setInterval(() => { this.refresh(); }, intervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

// ─── The bot's own tools that end in a Connect call ──────────────────────────
// Scheduled and conditional drops, watchers, claim links, swap-and-send and
// trust_many are the bot's tools, but what they finally do is call connect_drop,
// connect_lookup or connect_trust_create. Their recipient types and send options
// are therefore copied from Connect's live schema on every refresh rather than
// written out here, so a new platform (Bluesky, 2026-12) or option (trustFilter,
// tokenStandard) reaches them without a code change.

/** connect_drop fields the bot always forwards, before Connect's schema is known. */
export const DROP_CORE_FIELDS = ['chainId', 'tokenContract', 'recipients', 'amountInWeiPerRecipient'];

// Set by the bot itself, never by the model.
const BOT_SET_FIELDS = new Set(['idempotencyKey']);

/**
 * Keeps the bot's own tools in step with the Connect tools they wrap.
 *
 * Each link names a bot tool and the Connect tool it ends in:
 *   { tool: 'schedule_drop', from: 'connect_drop' }
 *   { tool: 'create_watcher', from: 'connect_drop', omit: ['recipients'] }   // the bot picks recipients
 *   { tool: 'bankr_swap_and_drop', from: 'connect_lookup', only: ['recipients'] }
 *   { tool: 'trust_many', from: 'connect_trust_create', only: ['to'], rename: { to: 'targets' } }
 *
 * Fields the bot tool defines that Connect does not (delayMinutes, condition…)
 * are kept as written. Fields Connect defines replace the bot's copy; a field
 * description the bot wrote is kept in front of Connect's. A field in
 * DROP_CORE_FIELDS that Connect no longer has is dropped. `optional` lists
 * Connect-required fields the bot fills itself (chainId always is); `require`
 * lists fields this bot tool needs even where Connect doesn't (an amount, for a
 * tool that can't send NFTs).
 *
 * Returns { sync(registered), pick(args) }:
 *   sync — call with the registered Connect tools (createMcpRegistry onChange)
 *   pick — the connect_drop arguments in `args`, limited to the fields Connect
 *          currently accepts (it rejects unknown ones), never idempotencyKey
 */
export function createToolSchemaSync({ tools, links, logger = console }) {
  const originals = new Map();
  let dropFields = new Set(DROP_CORE_FIELDS);

  function sync(registered) {
    const byName = new Map((registered ?? []).map((t) => [t.name, t]));
    const drop = byName.get('connect_drop');
    const dropProps = plainSchema(drop?.inputSchema)?.properties;
    if (dropProps) dropFields = new Set(Object.keys(dropProps).filter((k) => !BOT_SET_FIELDS.has(k)));

    for (const link of links) {
      const tool = tools.find((t) => t.name === link.tool);
      const src = plainSchema(byName.get(link.from)?.inputSchema);
      if (!tool || !src?.properties) {
        if (tool) logger.error(`[mcp] ⚠️  ${link.tool}: ${link.from} not available — keeping its current schema`);
        continue;
      }
      if (!originals.has(tool.name)) originals.set(tool.name, structuredClone(tool.input_schema));
      tool.input_schema = derivedSchema(originals.get(tool.name), src, link);
    }
  }

  function pick(args) {
    const out = {};
    for (const [k, v] of Object.entries(args ?? {})) if (dropFields.has(k) && v !== undefined) out[k] = v;
    return out;
  }

  return { sync, pick, get dropFields() { return new Set(dropFields); } };
}

/** Pure; exported for tests. */
export function derivedSchema(orig, src, { omit = [], only = null, rename = {}, optional = [], require = [] } = {}) {
  const as = (k) => rename[k] ?? k;
  const srcKeys = Object.keys(src.properties).filter((k) => !BOT_SET_FIELDS.has(k) && !omit.includes(k) && (!only || only.includes(k)));
  const fromSrc = new Set(srcKeys.map(as));
  const dropped = new Set(DROP_CORE_FIELDS.filter((k) => !(k in src.properties)).map(as));
  const origProps = orig?.properties ?? {};

  const properties = {};
  for (const [k, v] of Object.entries(origProps)) {
    if (fromSrc.has(k) || (dropped.has(k) && !only)) continue;
    properties[k] = v;
  }
  for (const k of srcKeys) {
    const live = src.properties[k];
    const mine = origProps[as(k)]?.description;
    properties[as(k)] = mine && live.description ? { ...live, description: `${mine} ${live.description}` }
      : mine ? { ...live, description: mine } : live;
  }

  const notOptional = new Set(['chainId', ...optional]);
  const required = [
    ...(orig?.required ?? []).filter((k) => k in properties && !fromSrc.has(k)),
    ...(src.required ?? []).filter((k) => srcKeys.includes(k) && !notOptional.has(k)).map(as),
    ...require.filter((k) => k in properties),
  ];
  const out = { ...(orig ?? { type: 'object' }), properties };
  if (required.length) out.required = [...new Set(required)];
  else delete out.required;
  return out;
}

/**
 * What one connect_trust_create call for a whole list did, for the model.
 * Connect attests the list in a single transaction and answers
 * { results: [{ status: 'confirmed' | 'active' | 'processing', txHash, … }] }
 * in the order of `to`. Pure; exported for tests.
 */
export function trustBatchOutcome(targets, out) {
  const list = Array.isArray(targets) ? targets : [];
  const who = (t) => `${t?.type}:${t?.id ?? t?.username}`;
  let body = null;
  try { body = typeof out === 'string' ? JSON.parse(out) : out; } catch { /* not JSON */ }
  const status = Number(body?.httpStatus ?? 0);
  const err = String(body?.error ?? body?.message ?? (body ? '' : out) ?? '').replace(/\s+/g, ' ').slice(0, 200);
  if (status >= 400) {
    return { success: false, trusted: 0, total: list.length, error: err, message: `Connect refused the request (${status}${err ? `: ${err}` : ''}). Nobody was trusted.` };
  }
  const results = Array.isArray(body?.results) ? body.results : null;
  if (!results) {
    return { success: false, total: list.length, error: err || 'no per-person results', message: 'Connect did not say who was trusted. Check with connect_trust_check before asking again — do not resend.' };
  }
  const by = (s) => list.filter((_, i) => results[i]?.status === s).map(who);
  const created = by('confirmed');
  const already = by('active');
  const processing = by('processing');
  const unknown = list.filter((_, i) => !['confirmed', 'active', 'processing'].includes(results[i]?.status)).map(who);
  const txHashes = [...new Set(results.map((r) => r?.txHash).filter(Boolean))];
  return {
    success: processing.length === 0 && unknown.length === 0,
    trusted: created.length + already.length,
    total: list.length,
    newlyTrusted: created,
    alreadyTrusted: already,
    stillProvisioning: processing,
    ...(unknown.length ? { unknown } : {}),
    txHashes,
    message: `Trusted ${created.length + already.length} of ${list.length}` +
      (already.length ? ` (${already.length} already trusted)` : '') +
      (processing.length ? `. Still setting up a wallet for ${processing.join(', ')} — ask again in a minute to trust them.` : '.') +
      (unknown.length ? ` Unclear for ${unknown.join(', ')}.` : ''),
  };
}
