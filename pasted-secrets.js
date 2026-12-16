/**
 * A key pasted anywhere except a key command: a bare key, a key after the
 * wrong prefix ("!connect" in Telegram, "/connect" in Discord), or a key in the
 * middle of a sentence. Without this check it went to the AI model as chat,
 * which sent it to the model's provider and kept it in the conversation.
 *
 * Each bot calls findPastedSecret() on every message that isn't a key command,
 * before anything else reads it. On a match the bot deletes the message where
 * it can, answers with pastedSecretReply(), and drops the message.
 *
 * Side-effect free so tests can import it.
 * Shared byte-for-byte between TeleCentaur and DiscoCentaur.
 */

// Most specific first: an Anthropic or OpenRouter key also starts with "sk-".
const SECRETS = [
  { service: 'Quidli Connect', re: /(?:^|[^A-Za-z0-9])QC_[A-Za-z0-9_-]{20,}/, command: 'connect <key>' },
  { service: 'Bankr', re: /(?:^|[^A-Za-z0-9])bk_[A-Za-z0-9_-]{20,}/, command: 'bankr <key>' },
  { service: 'Anthropic', re: /(?:^|[^A-Za-z0-9])sk-ant-[A-Za-z0-9_-]{20,}/, command: 'llm anthropic <key>' },
  { service: 'OpenRouter', re: /(?:^|[^A-Za-z0-9])sk-or-[A-Za-z0-9_-]{20,}/, command: 'llm openrouter <key>' },
  { service: 'OpenAI', re: /(?:^|[^A-Za-z0-9])sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}/, command: 'llm openai <key>' },
  { service: 'Google', re: /(?:^|[^A-Za-z0-9])AIza[0-9A-Za-z_-]{30,}/, command: 'llm gemini <key>' },
];

/** The service whose key appears in the text, or null. */
export function findPastedSecret(text) {
  const s = String(text ?? '');
  for (const { service, re, command } of SECRETS) {
    if (re.test(s)) return { service, command };
  }
  return null;
}

/**
 * What to tell the person. prefix is the bot's command prefix ('!' or '/').
 * deleted: the message is gone. isPrivate: a DM, where nobody else saw it.
 */
export function pastedSecretReply({ service, command }, { prefix, deleted, isPrivate }) {
  const where = deleted
    ? "I deleted your message and didn't read it."
    : "I didn't read it, but I can't delete your message here, so delete it yourself now.";
  const link = isPrivate
    ? `To link a ${service} key, send it in a DM like this: \`${prefix}${command}\` (that message gets handled without the AI seeing it).`
    : `Keys only go in a DM to me: \`${prefix}${command}\`. Others in this chat may have seen it, so replace the key.`;
  return `🔑 That looks like a ${service} key. ${where} ${link}`;
}
