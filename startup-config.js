// The config check bot.js runs before anything else. A missing key stops the
// bot with one line that says what to do, not a stack trace.

// Placeholders from .env.example ("your_..._here") count as unset.
export const isUnset = (v) => !v || /^your_.*_here$/.test(String(v).trim());

// The key the host needs for each provider it can run on by default.
export const PROVIDER_KEYS = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  gemini: 'GEMINI_API_KEY',
  hermes: 'NOUS_API_KEY',
};
// Providers with no host key: every user brings their own (!minds, !llm openrouter).
const PER_USER_PROVIDERS = new Set(['minds', 'openrouter']);

/** Returns null when the bot can start, else the one line to print before exiting. */
export function startupProblem(env = process.env) {
  const provider = env.DEFAULT_LLM_PROVIDER || 'anthropic';
  if (!PROVIDER_KEYS[provider] && !PER_USER_PROVIDERS.has(provider)) {
    return `DEFAULT_LLM_PROVIDER is "${provider}". Use anthropic, openai, gemini or hermes, or run \`npm run setup\`.`;
  }
  const missing = ['DISCORD_TOKEN', PROVIDER_KEYS[provider]].filter((k) => k && isUnset(env[k]));
  if (!missing.length) return null;
  const why = missing.includes(PROVIDER_KEYS[provider])
    ? ` (DEFAULT_LLM_PROVIDER is ${provider}; ${Object.keys(PROVIDER_KEYS).filter((p) => p !== provider).join(', ')} work too)`
    : '';
  return `${missing.join(' and ')} ${missing.length > 1 ? 'are' : 'is'} not set${why}. Run \`npm run setup\` to set the bot up.`;
}
