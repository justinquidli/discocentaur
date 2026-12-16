// Members sharing their own AI key with specific people.
//
// A share is a row (sharer, sharee, provider). No copy of the key is ever
// made: the sharer's encrypted key is looked up when the sharee's turn runs,
// so removing or replacing it ends access at once.
//
// Which key a user runs on, for a provider:
//   1. their own linked key;
//   2. else a key someone shared with them (the most recent share wins);
//   3. else nothing here. The bot then uses its host key only if
//      mayUseHostKey() allows, exactly as before. A shared key counts as
//      "has a key", so it never falls through to the host key.
//
// Sharing never opens a private bot: a sharee the access gate refuses gets no
// shared key, and neither does a share from someone the gate now refuses.
//
// Side-effect free so tests can import it: the database, the own-key lookup
// and the access gate are passed in.
// Shared byte-for-byte between TeleCentaur and DiscoCentaur.

// Only plain provider keys. Not Minds, /agent endpoints, Bankr or Connect
// (Quidli) keys: those control wallets or other people's agents.
export const SHAREABLE_PROVIDERS = ['anthropic', 'openai', 'gemini', 'hermes', 'openrouter'];

/** 'nous' → 'hermes' (the stored id); anything not shareable → null. */
export function shareableProvider(raw) {
  const p = String(raw ?? '').trim().toLowerCase();
  const id = ({ nous: 'hermes' })[p] ?? p;
  return SHAREABLE_PROVIDERS.includes(id) ? id : null;
}

/** "nous <who>" / "anthropic @alice" → { provider, rawProvider, who }. */
export function parseShareArgs(text) {
  const [rawProvider = '', ...rest] = String(text ?? '').trim().split(/\s+/).filter(Boolean);
  return { provider: shareableProvider(rawProvider), rawProvider, who: rest.join(' ').trim() };
}

/** How users see a provider id. */
export function shareProviderName(provider) {
  return provider === 'hermes' ? 'nous' : provider;
}

/**
 * Re-linking a key for a provider ends that key's shares unless it is the same
 * key (e.g. re-linked to change the Nous model). A new key is a new credential,
 * and the sharer agreed to share the old one, not whatever they link next.
 * When the old key can't be read, it counts as different.
 */
export function relinkEndsShares(before, newApiKey) {
  return !(before?.apiKey && before.apiKey === newApiKey);
}

/** Safe-to-log line for a turn on a shared key. Never includes key material. */
export function sharedKeyLog(userId, key, where = '') {
  if (!key?.sharedFrom) return null;
  return `[llm-share] user=${userId} provider=${key.provider} usingSharedKeyFrom=${key.sharedFrom}${where ? ` (${where})` : ''}`;
}

export function ensureShareTable(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS llm_key_shares (
    sharer_id  TEXT NOT NULL,
    sharee_id  TEXT NOT NULL,
    provider   TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    PRIMARY KEY (sharer_id, sharee_id, provider)
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS llm_key_shares_sharee ON llm_key_shares (sharee_id, provider)');
}

/**
 * db         node:sqlite DatabaseSync (or anything with exec/prepare)
 * getOwnKey  (userId, provider) → { apiKey, model } | null — the user's OWN key
 * allows     (userId) → boolean — the bot's access gate
 * now        () → unix seconds
 */
export function createKeySharing({ db, getOwnKey, allows = () => true, now = () => Math.floor(Date.now() / 1000) }) {
  ensureShareTable(db);
  const q = {
    del: db.prepare('DELETE FROM llm_key_shares WHERE sharer_id = ? AND sharee_id = ? AND provider = ?'),
    ins: db.prepare('INSERT INTO llm_key_shares (sharer_id, sharee_id, provider, created_at) VALUES (?, ?, ?, ?)'),
    byProvider: db.prepare('SELECT sharee_id, provider FROM llm_key_shares WHERE sharer_id = ? AND provider = ?'),
    bySharer: db.prepare('SELECT sharee_id, provider FROM llm_key_shares WHERE sharer_id = ?'),
    delProvider: db.prepare('DELETE FROM llm_key_shares WHERE sharer_id = ? AND provider = ?'),
    delSharer: db.prepare('DELETE FROM llm_key_shares WHERE sharer_id = ?'),
    given: db.prepare('SELECT sharee_id, provider, created_at FROM llm_key_shares WHERE sharer_id = ? ORDER BY provider, created_at DESC, rowid DESC'),
    received: db.prepare('SELECT sharer_id, provider, created_at FROM llm_key_shares WHERE sharee_id = ? ORDER BY provider, created_at DESC, rowid DESC'),
    forSharee: db.prepare('SELECT sharer_id FROM llm_key_shares WHERE sharee_id = ? AND provider = ? ORDER BY created_at DESC, rowid DESC'),
  };

  // Shares from a sharer who no longer has the key, or the gate now refuses,
  // are skipped rather than used, so the next most recent share applies.
  function sharedKeyFor(shareeId, provider) {
    const sharee = String(shareeId);
    if (!SHAREABLE_PROVIDERS.includes(provider) || !allows(sharee)) return null;
    for (const { sharer_id: sharer } of q.forSharee.all(sharee, provider)) {
      if (sharer === sharee || !allows(sharer)) continue;
      const key = getOwnKey(sharer, provider);
      if (key?.apiKey) return { provider, apiKey: key.apiKey, model: key.model ?? null, sharedFrom: sharer };
    }
    return null;
  }

  return {
    /**
     * Returns { ok: true, renewed } or { ok: false, reason } where reason is
     * 'provider' (not shareable), 'self', 'bot' or 'no-key' (not linked).
     */
    share({ sharerId, shareeId, provider, botId = null }) {
      const sharer = String(sharerId), sharee = String(shareeId);
      if (!SHAREABLE_PROVIDERS.includes(provider)) return { ok: false, reason: 'provider' };
      if (sharer === sharee) return { ok: false, reason: 'self' };
      if (botId != null && sharee === String(botId)) return { ok: false, reason: 'bot' };
      if (!getOwnKey(sharer, provider)?.apiKey) return { ok: false, reason: 'no-key' };
      // Delete then insert so a renewed share becomes the most recent one.
      const renewed = Number(q.del.run(sharer, sharee, provider).changes) > 0;
      q.ins.run(sharer, sharee, provider, now());
      return { ok: true, renewed };
    },

    /** True if there was a share to end. */
    unshare({ sharerId, shareeId, provider }) {
      return Number(q.del.run(String(sharerId), String(shareeId), provider).changes) > 0;
    },

    /**
     * Ends the sharer's shares of one provider (or all, with provider null),
     * e.g. when they remove or replace that key. Returns who lost access.
     */
    endShares(sharerId, provider = null) {
      const sharer = String(sharerId);
      const ended = (provider ? q.byProvider.all(sharer, provider) : q.bySharer.all(sharer))
        .map((r) => ({ shareeId: r.sharee_id, provider: r.provider }));
      if (provider) q.delProvider.run(sharer, provider); else q.delSharer.run(sharer);
      return ended;
    },

    given(sharerId) {
      return q.given.all(String(sharerId)).map((r) => ({ shareeId: r.sharee_id, provider: r.provider, createdAt: r.created_at }));
    },

    received(shareeId) {
      return q.received.all(String(shareeId)).map((r) => ({ sharerId: r.sharer_id, provider: r.provider, createdAt: r.created_at }));
    },

    sharedKeyFor,

    /**
     * The key a user runs on for a provider: own first, then shared. Never a
     * host key. { provider, apiKey, model, sharedFrom } (sharedFrom null for
     * their own key) or null.
     */
    resolveKey(userId, provider) {
      const own = getOwnKey(String(userId), provider);
      if (own?.apiKey) return { provider, apiKey: own.apiKey, model: own.model ?? null, sharedFrom: null };
      return sharedKeyFor(userId, provider);
    },
  };
}

/**
 * The /llm_shares (!llm-shares) reply. Names and IDs and providers only: there
 * is no key material in what it is given, so none can appear.
 *
 * nameOf(id) → how to show a person (should include the ID)
 * cmd        → { share, unshare } command names as typed on this platform
 */
export function formatShareList({ given, received, nameOf = (id) => id, cmd }) {
  const line = (id, provider) => `• ${shareProviderName(provider)}: ${nameOf(id)}`;
  const out = [];
  out.push(given.length
    ? `You share your key with:\n${given.map((g) => line(g.shareeId, g.provider)).join('\n')}`
    : 'You don\'t share any of your keys.');
  out.push(received.length
    ? `Shared with you:\n${received.map((r) => line(r.sharerId, r.provider)).join('\n')}`
    : 'Nobody shares a key with you.');
  out.push(`Share: ${cmd.share} <provider> <who>\nStop: ${cmd.unshare} <provider> <who>`);
  return out.join('\n\n');
}

/** DM to the person a key was just shared with. */
export function sharedWithYouText({ sharerName, provider }) {
  const p = shareProviderName(provider);
  return `🔑 ${sharerName} shared their ${p} AI key with you on this bot. ` +
    `When a chat here runs on ${p} and you have no ${p} key of your own, it runs on their key and spends their credits. ` +
    'You can\'t see the key.';
}

/** DM to a sharee who lost a shared key. why: 'unshared' | 'removed' | 'replaced'. */
export function shareEndedText({ sharerName, provider, why = 'unshared' }) {
  const p = shareProviderName(provider);
  const reason = why === 'removed' ? ' (they removed that key)' : why === 'replaced' ? ' (they replaced that key)' : '';
  return `🔑 ${sharerName} stopped sharing their ${p} AI key with you${reason}.`;
}
