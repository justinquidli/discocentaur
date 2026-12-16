/**
 * Answering the bot's question without @-mentioning or replying to it.
 *
 * When the bot ends an answer in a group chat with a question ("did you mean
 * Base?"), the person it answered can reply with a plain message ("yes") in
 * the same chat for the next two minutes. Only that person, only once, only
 * in that chat: anyone else's message is ignored as before.
 *
 * Side-effect free so tests can import it.
 * Shared byte-for-byte between TeleCentaur and DiscoCentaur.
 */

export const FOLLOW_UP_MS = 2 * 60 * 1000;

/** True when the answer's last line of text is a question. */
export function asksQuestion(text) {
  const lines = String(text ?? '')
    .split('\n')
    .map((l) => l.trim())
    // Footers and links aren't the question: "-# model", "— model", "🔗 url"
    .filter((l) => l && !/^(-#|—|🔗)/.test(l) && !/^https?:\/\/\S+$/.test(l));
  const last = (lines.at(-1) ?? '').replace(/[\s*_`~)\]>"'”’]+$/u, '');
  return last.endsWith('?') || last.endsWith('？');
}

export function createFollowUps({ windowMs = FOLLOW_UP_MS, now = () => Date.now() } = {}) {
  const open = new Map();
  const key = (chatId, userId) => `${chatId}:${userId}`;
  return {
    /** The bot just asked this person a question in this chat. */
    open(chatId, userId) {
      const t = now();
      for (const [k, until] of open) if (until < t) open.delete(k); // stays small
      open.set(key(chatId, userId), t + windowMs);
    },
    /** Is this message the answer? Used once: true at most one time per question. */
    take(chatId, userId) {
      const k = key(chatId, userId);
      const until = open.get(k);
      open.delete(k);
      return until !== undefined && until >= now();
    },
  };
}
