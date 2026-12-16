// Who may use the bot. TELEGRAM_ALLOWED_USERS / DISCORD_ALLOWED_USERS name the
// people it's for; everyone else is refused before any command, chat, button
// or document reaches a handler. Each bot calls this once, at the very start
// of its update handling, so a new command can't forget the check.
//
// Shared byte-for-byte between TeleCentaur and DiscoCentaur.

export const REFUSAL_COOLDOWN_MS = 60 * 60 * 1000;

// "123, 456" → Set {'123', '456'}. Empty means everyone may use the bot.
// The owner is always added when a list is set, so the bot can't lock out
// the person running it.
export function parseAllowedUsers(raw, ownerId = '') {
  const ids = new Set(String(raw ?? '').split(',').map((s) => s.trim()).filter(Boolean));
  if (ids.size > 0 && ownerId) ids.add(String(ownerId).trim());
  return ids;
}

// What a refused person sees. It says only that this copy is private and how
// to run your own: nothing about the owner, who is on the list, or how this
// copy is set up.
export function refusalText({ name, url, minutes }) {
  return `This is a private copy of ${name}, open only to people its owner has added. ` +
    `To use it yourself, set up your own copy (about ${minutes} minutes): ${url}`;
}

// allows(id): may this person use the bot?
// shouldTell(id, { dm, addressed }): send the refusal now? Always in a DM. In a
// group or server channel only when the person addressed the bot (a command,
// a mention, a reply to it), and at most once per person per cooldown, so a
// busy group isn't spammed.
export function createAccessGate({ allowed, cooldownMs = REFUSAL_COOLDOWN_MS, now = () => Date.now() }) {
  const lastTold = new Map();
  return {
    get restricted() { return allowed.size > 0; },
    allows(userId) {
      return allowed.size === 0 || allowed.has(String(userId));
    },
    shouldTell(userId, { dm = false, addressed = false } = {}) {
      if (dm) return true;
      if (!addressed) return false;
      const id = String(userId);
      const t = now();
      const last = lastTold.get(id);
      if (last !== undefined && t - last < cooldownMs) return false;
      lastTold.set(id, t);
      if (lastTold.size > 5000) {
        for (const [k, v] of lastTold) if (t - v >= cooldownMs) lastTold.delete(k);
      }
      return true;
    },
  };
}
