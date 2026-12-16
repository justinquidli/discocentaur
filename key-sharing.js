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
// Share links (TeleCentaur's main path): the sharer gets a one-time link and
// forwards it; whoever taps it becomes the sharee, by their verified ID. Only
// a hash of the code is stored, so a copy of the database can't redeem one.
//
// Side-effect free so tests can import it: the database, the own-key lookup
// and the access gate are passed in.
// Shared byte-for-byte between TeleCentaur and DiscoCentaur.

import { createHash, randomBytes } from 'node:crypto';

export const SHARE_LINK_TTL_SECONDS = 24 * 60 * 60;
// What follows "share_" in a /start payload: Telegram allows A-Z a-z 0-9 _ -.
export const SHARE_LINK_CODE_RE = /^[A-Za-z0-9_-]{16,64}$/;

/** sha256 hex of a share-link code: what is stored instead of the code. */
export function hashShareCode(code) {
  return createHash('sha256').update(String(code)).digest('hex');
}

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
  db.exec(`CREATE TABLE IF NOT EXISTS llm_share_links (
    code_hash  TEXT PRIMARY KEY,
    sharer_id  TEXT NOT NULL,
    provider   TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    expires_at INTEGER NOT NULL,
    used_at    INTEGER,
    used_by    TEXT
  )`);
}

/**
 * db         node:sqlite DatabaseSync (or anything with exec/prepare)
 * getOwnKey  (userId, provider) → { apiKey, model } | null — the user's OWN key
 * allows     (userId) → boolean — the bot's access gate
 * now        () → unix seconds
 * newCode    () → a random, unguessable link code
 */
export function createKeySharing({
  db, getOwnKey, allows = () => true, now = () => Math.floor(Date.now() / 1000),
  newCode = () => randomBytes(18).toString('base64url'),
}) {
  ensureShareTable(db);
  const q = {
    del: db.prepare('DELETE FROM llm_key_shares WHERE sharer_id = ? AND sharee_id = ? AND provider = ?'),
    ins: db.prepare('INSERT INTO llm_key_shares (sharer_id, sharee_id, provider, created_at) VALUES (?, ?, ?, ?)'),
    byProvider: db.prepare('SELECT sharee_id, provider FROM llm_key_shares WHERE sharer_id = ? AND provider = ?'),
    bySharer: db.prepare('SELECT sharee_id, provider FROM llm_key_shares WHERE sharer_id = ?'),
    delProvider: db.prepare('DELETE FROM llm_key_shares WHERE sharer_id = ? AND provider = ?'),
    delSharer: db.prepare('DELETE FROM llm_key_shares WHERE sharer_id = ?'),
    delLinksProvider: db.prepare('DELETE FROM llm_share_links WHERE sharer_id = ? AND provider = ? AND used_at IS NULL'),
    delLinksSharer: db.prepare('DELETE FROM llm_share_links WHERE sharer_id = ? AND used_at IS NULL'),
    given: db.prepare('SELECT sharee_id, provider, created_at FROM llm_key_shares WHERE sharer_id = ? ORDER BY provider, created_at DESC, rowid DESC'),
    received: db.prepare('SELECT sharer_id, provider, created_at FROM llm_key_shares WHERE sharee_id = ? ORDER BY provider, created_at DESC, rowid DESC'),
    forSharee: db.prepare('SELECT sharer_id FROM llm_key_shares WHERE sharee_id = ? AND provider = ? ORDER BY created_at DESC, rowid DESC'),
    linkIns: db.prepare('INSERT INTO llm_share_links (code_hash, sharer_id, provider, created_at, expires_at) VALUES (?, ?, ?, ?, ?)'),
    linkGet: db.prepare('SELECT sharer_id, provider, expires_at, used_at FROM llm_share_links WHERE code_hash = ?'),
    linkUse: db.prepare('UPDATE llm_share_links SET used_at = ?, used_by = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?'),
    linkPrune: db.prepare('DELETE FROM llm_share_links WHERE expires_at <= ?'),
  };

  function share({ sharerId, shareeId, provider, botId = null }) {
    const sharer = String(sharerId), sharee = String(shareeId);
    if (!SHAREABLE_PROVIDERS.includes(provider)) return { ok: false, reason: 'provider' };
    if (sharer === sharee) return { ok: false, reason: 'self' };
    if (botId != null && sharee === String(botId)) return { ok: false, reason: 'bot' };
    if (!getOwnKey(sharer, provider)?.apiKey) return { ok: false, reason: 'no-key' };
    // Delete then insert so a renewed share becomes the most recent one.
    const renewed = Number(q.del.run(sharer, sharee, provider).changes) > 0;
    q.ins.run(sharer, sharee, provider, now());
    return { ok: true, renewed };
  }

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
    share,

    /**
     * A one-time link code for sharing a key, valid for ttlSeconds. Returns
     * { ok: true, code, expiresAt } or { ok: false, reason: 'provider'|'no-key' }.
     * The code is returned once and only its hash is stored.
     */
    createLink({ sharerId, provider, ttlSeconds = SHARE_LINK_TTL_SECONDS }) {
      if (!SHAREABLE_PROVIDERS.includes(provider)) return { ok: false, reason: 'provider' };
      if (!getOwnKey(String(sharerId), provider)?.apiKey) return { ok: false, reason: 'no-key' };
      const t = now();
      q.linkPrune.run(t);
      const code = newCode();
      q.linkIns.run(hashShareCode(code), String(sharerId), provider, t, t + ttlSeconds);
      return { ok: true, code, expiresAt: t + ttlSeconds };
    },

    /**
     * Someone tapped a share link: share the key with them. Returns
     * { ok: true, sharerId, provider, renewed } or { ok: false, reason } where
     * reason is 'unknown', 'expired', 'used', 'self', 'bot', 'not-allowed' or
     * 'no-key'. Only a successful redeem uses the link up, so the sharer
     * tapping their own link doesn't spend it.
     */
    redeemLink({ code, userId, botId = null }) {
      if (!SHARE_LINK_CODE_RE.test(String(code ?? ''))) return { ok: false, reason: 'unknown' };
      const hash = hashShareCode(code);
      const link = q.linkGet.get(hash);
      const t = now();
      if (!link) return { ok: false, reason: 'unknown' };
      if (link.used_at != null) return { ok: false, reason: 'used' };
      if (link.expires_at <= t) return { ok: false, reason: 'expired' };
      const user = String(userId);
      if (link.sharer_id === user) return { ok: false, reason: 'self' };
      if (!allows(user)) return { ok: false, reason: 'not-allowed' };
      if (!getOwnKey(link.sharer_id, link.provider)?.apiKey) return { ok: false, reason: 'no-key' };
      // Claim it first: of two taps at once, only one gets the share.
      if (Number(q.linkUse.run(t, user, hash, t).changes) !== 1) return { ok: false, reason: 'used' };
      const r = share({ sharerId: link.sharer_id, shareeId: user, provider: link.provider, botId });
      return r.ok ? { ok: true, sharerId: link.sharer_id, provider: link.provider, renewed: r.renewed } : r;
    },

    /** True if there was a share to end. */
    unshare({ sharerId, shareeId, provider }) {
      return Number(q.del.run(String(sharerId), String(shareeId), provider).changes) > 0;
    },

    /**
     * Ends the sharer's shares of one provider (or all, with provider null),
     * e.g. when they remove or replace that key, and cancels their unused
     * links for it. Returns who lost access.
     */
    endShares(sharerId, provider = null) {
      const sharer = String(sharerId);
      const ended = (provider ? q.byProvider.all(sharer, provider) : q.bySharer.all(sharer))
        .map((r) => ({ shareeId: r.sharee_id, provider: r.provider }));
      if (provider) {
        q.delProvider.run(sharer, provider);
        q.delLinksProvider.run(sharer, provider);
      } else {
        q.delSharer.run(sharer);
        q.delLinksSharer.run(sharer);
      }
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
 * footer     → how to share and stop on this platform
 */
export function formatShareList({ given, received, nameOf = (id) => id, footer = '' }) {
  const line = (id, provider) => `• ${shareProviderName(provider)}: ${nameOf(id)}`;
  const out = [];
  out.push(given.length
    ? `You share your key with:\n${given.map((g) => line(g.shareeId, g.provider)).join('\n')}`
    : 'You don\'t share any of your keys.');
  out.push(received.length
    ? `Shared with you:\n${received.map((r) => line(r.sharerId, r.provider)).join('\n')}`
    : 'Nobody shares a key with you.');
  if (footer) out.push(footer);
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
