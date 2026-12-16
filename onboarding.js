// Guided first-time setup: the checklist a member sees in a DM (/setup,
// !setup) and the "paste your key here" step behind each of its buttons, so
// nobody has to learn /connect, /llm or /bankr to get going.
//
// Platform-neutral. A view is { text, buttons } where buttons are rows of
// { id, label }; each bot renders them (Telegram inline keyboard, Discord
// buttons), sends the text, and does the storing through `save`, exactly as
// its key commands do. Everything else lives here: what the checklist says,
// which button does what, who is waiting to paste which key, checking the
// key, and the once-a-day limit on the automatic prompt.
//
// Keys: a pasted key goes to its checker and to `save`, nowhere else. It is
// never put in a view, a log line or an error; a checker's message has the
// key cut out before it is shown.
//
// Side-effect free so tests can import it.
// Shared byte-for-byte between TeleCentaur and DiscoCentaur.

import { NO_MASTER_KEY_REPLY, HOST_ACCESS_NOTE } from './secrets.js';
import { shareProviderName } from './key-sharing.js';

/** How long the bot waits for a pasted key after a button is tapped. */
export const PASTE_WAIT_MS = 10 * 60 * 1000;
/** The automatic prompt (not /setup itself) shows at most this often per person. */
export const AUTO_PROMPT_EVERY_SECONDS = 24 * 60 * 60;

// The AI providers a member can bring a key for, in button order. ids are the
// stored provider ids (Nous Portal's is still 'hermes').
export const AI_CHOICES = [
  { id: 'anthropic', name: 'Anthropic', button: 'Anthropic (Claude)', where: 'https://console.anthropic.com/settings/keys' },
  { id: 'openai', name: 'OpenAI', button: 'OpenAI', where: 'https://platform.openai.com/api-keys' },
  { id: 'gemini', name: 'Gemini', button: 'Google Gemini', where: 'https://aistudio.google.com/apikey' },
  { id: 'hermes', name: 'Nous Portal', button: 'Nous Portal (free tier)', where: 'https://portal.nousresearch.com', note: 'It has a free tier.' },
  { id: 'openrouter', name: 'OpenRouter', button: 'OpenRouter', where: 'https://openrouter.ai/keys' },
];
const AI_IDS = AI_CHOICES.map((c) => c.id);
export const aiName = (id) => AI_CHOICES.find((c) => c.id === id)?.name ?? id;

const PLATFORMS = {
  telegram: {
    setup: '/setup',
    share: (p) => `/llm_share ${shareProviderName(p)}`,
    pasteNote: 'I\'ll delete your message right after.',
  },
  discord: {
    setup: '!setup',
    share: (p) => `!llm-share ${shareProviderName(p)} @teammate`,
    pasteNote: 'Discord won\'t let me delete it, so delete your message after.',
  },
};
const platformOf = (p) => PLATFORMS[p] ?? PLATFORMS.telegram;

const SERVICE = { connect: 'Quidli Connect', bankr: 'Bankr' };
const serviceName = (w) => (w.kind === 'ai' ? aiName(w.provider) : SERVICE[w.kind]);

// ─── The checklist ───────────────────────────────────────────────────────────

/**
 * What the bot knows about a member, as each bot works it out:
 *   connect  'linked' (their own key) | 'host' (the bot's key pays for them) | 'missing'
 *   ownAi    providers they linked their own key for
 *   sharedAi [{ provider, sharerName }] keys shared with them that work now
 *   hostAi   true only when mayUseHostKey allows them AND the bot has a key
 *   bankr    true when a Bankr key is linked
 */
export function setupState({ connect = 'missing', ownAi = [], sharedAi = [], hostAi = false, bankr = false } = {}) {
  const own = AI_IDS.filter((id) => ownAi.includes(id));
  const ai = own.length ? { kind: 'own', providers: own }
    : sharedAi.length ? { kind: 'shared', provider: sharedAi[0].provider, from: sharedAi[0].sharerName }
    : hostAi ? { kind: 'host' }
    : { kind: 'missing' };
  const connectOk = connect === 'linked' || connect === 'host';
  return {
    connect: connectOk ? connect : 'missing',
    ai,
    bankr: !!bankr,
    ready: connectOk && ai.kind !== 'missing',
    // Nothing linked and no AI they can use: the automatic prompt is for them.
    newcomer: !connectOk && ai.kind === 'missing' && !bankr,
  };
}

const list = (names) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

export function checklistLines(state) {
  const connect = {
    linked: '✅ Connect: linked',
    host: '✅ Connect: uses this bot\'s key',
    missing: '❌ Connect: not linked. You need it to send and look people up.',
  }[state.connect];
  const ai = {
    own: () => `✅ AI: your own ${list(state.ai.providers.map(aiName))} key${state.ai.providers.length > 1 ? 's' : ''}`,
    shared: () => `✅ AI: ${aiName(state.ai.provider)}, shared by ${state.ai.from}`,
    host: () => '✅ AI: uses this bot\'s AI',
    missing: () => '❌ AI: not set up. I need one to understand you.',
  }[state.ai.kind]();
  const bankr = state.bankr ? '✅ Bankr: linked' : '➖ Bankr (optional): not linked. Only for swaps.';
  return [connect, ai, bankr];
}

export function checklistButtons(state) {
  const rows = [];
  if (state.connect === 'missing') rows.push([{ id: 'setup:connect', label: 'Link Connect' }]);
  if (state.ai.kind === 'missing') rows.push([{ id: 'setup:ai', label: 'Pick an AI' }]);
  if (!state.bankr) rows.push([{ id: 'setup:bankr', label: 'Link Bankr (optional)' }]);
  return rows;
}

/** intro: a line shown above the list (the automatic prompt says hello). */
export function checklistView(state, { intro = '' } = {}) {
  const footer = state.ready
    ? 'You\'re all set. Just tell me what to do, like "send 1 USDC to @alice".'
    : 'Tap a button to set something up. It takes about two minutes.';
  return {
    text: [intro, checklistLines(state).join('\n'), footer].filter(Boolean).join('\n\n'),
    buttons: checklistButtons(state),
  };
}

export const WELCOME_INTRO = 'Hi! Before I can help, I need a couple of things from you.';

// ─── The steps behind the buttons ────────────────────────────────────────────

const CANCEL = [{ id: 'setup:cancel', label: 'Cancel' }];

export function pastePrompt(kind, provider, platform) {
  const paste = `Paste it here. ${platformOf(platform).pasteNote}`;
  if (kind === 'connect') {
    return '1. Go to https://connect.quidli.xyz/payouts and tap Enable API access to get your key.\n' +
      '2. Turn on Enable payouts.\n' +
      '3. Add tokens and gas to your Agent wallet.\n\n' +
      `Then paste your key here. ${platformOf(platform).pasteNote}`;
  }
  if (kind === 'bankr') {
    return 'Bankr is optional: it lets me swap tokens for you. Create a key at https://bankr.bot/api with Agent API and Wallet API on and Read Only off.\n\n' + paste;
  }
  const c = AI_CHOICES.find((x) => x.id === provider);
  return `Get a ${c.name} key at ${c.where}${c.note ? `. ${c.note}` : ''}\n\n${paste}`;
}

export function aiMenuView() {
  return {
    text: 'Which AI should I run on for you? Pick one. You\'ll need a key from them.',
    buttons: [
      ...AI_CHOICES.map((c) => [{ id: `setup:ai:${c.id}`, label: c.button }]),
      [{ id: 'setup:show', label: 'Back' }],
    ],
  };
}

/** What the bot says in a group or server channel after it DMs (or can't DM) the checklist. */
export function handoffText({ platform, sent, startLink = '' }) {
  if (sent) return 'I\'ve DMed you a quick setup.';
  if (platform === 'discord') {
    return 'I tried to DM you a quick setup, but your DMs are closed. To open them, tap the server name → Privacy Settings → turn on Direct Messages. Then send `!setup`.';
  }
  return `Let's get you set up in a private chat: open ${startLink || 'a chat with me'} and press Start.`;
}

// Notes on the message that carried a key.
export function scrubNote(platform, scrubbed) {
  if (platform === 'discord') return '🧹 Discord won\'t let me delete your message here. Please delete it yourself so the key isn\'t left in this DM.';
  return scrubbed
    ? '🧹 I deleted your message so the key isn\'t left in this chat.'
    : '⚠️ I couldn\'t delete your message. Please delete it yourself so the key isn\'t left in this chat.';
}

// ─── Pasted keys ─────────────────────────────────────────────────────────────

const strip = (t) => t.replace(/^[`'"<]+|[`'">.,;]+$/g, '');

/**
 * The key in a pasted message: its one key-length word (16+ characters),
 * with quotes or brackets around it removed. null when there is none, or more
 * than one so it isn't clear which.
 */
export function extractKey(text) {
  const words = String(text ?? '').trim().split(/\s+/).map(strip).filter((w) => w.length >= 16);
  return words.length === 1 ? words[0] : null;
}

/** Could this message hold a key? Then it is deleted (Telegram) before anything else. */
export const mayHoldKey = (text) => /\S{16,}/.test(String(text ?? ''));

/** A checker's message with the key, and anything that looks like part of it, cut out. */
export function redactKey(text, key) {
  let out = String(text ?? '');
  const k = String(key ?? '');
  if (!k) return out;
  out = out.split(k).join('[your key]');
  if (k.length >= 12) {
    const head = k.slice(0, 6), tail = k.slice(-4);
    out = out.split(/(\s+)/).map((w) => (w.includes(head) || (w.includes(tail) && /\*{2,}|…|\.\.\./.test(w)) ? '[your key]' : w)).join('');
  }
  return out;
}

// Messages written for whoever runs the bot, not a member pasting a key.
function memberWhy(w, why) {
  if (w.kind === 'ai' && w.provider === 'hermes' && /NOUS_MODEL/.test(why)) {
    return 'Nous Portal has no free model that works with me right now. Try another AI, or try again later.';
  }
  return why;
}

/**
 * The flow for one bot.
 *
 * platform  'telegram' | 'discord'
 * facts     async (userId, ctx) → what setupState takes
 * check     { connect(key), ai(provider, key), bankr(key) } → { ok, why?, ... }; may throw (unreachable)
 * save      async (userId, { kind, provider, key, model, result }, ctx) → { note?, followUps? }
 *           stores the key the way the matching command does
 * encKeyEnabled () → boolean: false means MASTER_ENCRYPTION_KEY is unset and nothing may be stored
 */
export function createSetupFlow({
  platform = 'telegram', facts, check, save, encKeyEnabled = () => true,
  now = () => Date.now(), waitMs = PASTE_WAIT_MS, log = console,
}) {
  const waiting = new Map(); // userId → { kind, provider, until, busy }

  const prune = () => {
    if (waiting.size < 5000) return;
    const t = now();
    for (const [k, w] of waiting) if (t >= w.until) waiting.delete(k);
  };

  async function checklist(userId, { intro = '' } = {}, ctx) {
    return checklistView(setupState(await facts(String(userId), ctx)), { intro });
  }

  async function withChecklist(userId, text, ctx) {
    const view = await checklist(userId, {}, ctx);
    return { text: `${text}\n\n${view.text}`, buttons: view.buttons };
  }

  function startWaiting(userId, kind, provider = null) {
    if (!encKeyEnabled()) {
      waiting.delete(String(userId));
      return { text: NO_MASTER_KEY_REPLY, buttons: [] };
    }
    prune();
    waiting.set(String(userId), { kind, provider, until: now() + waitMs, busy: false });
    return { text: pastePrompt(kind, provider, platform), buttons: [CANCEL] };
  }

  /**
   * A button was tapped. Returns the view to show in place of the message the
   * button was on, or null for a button this flow doesn't know.
   */
  async function press(userId, id, ctx) {
    const uid = String(userId);
    const [, step, provider] = String(id ?? '').split(':');
    if (!String(id ?? '').startsWith('setup:')) return null;
    if (step === 'show') { waiting.delete(uid); return checklist(uid, {}, ctx); }
    if (step === 'cancel') {
      // A Cancel left on an old message, after the key went in: just the checklist.
      if (!waiting.delete(uid)) return checklist(uid, {}, ctx);
      return withChecklist(uid, 'OK, nothing was saved.', ctx);
    }
    if (step === 'connect') return startWaiting(uid, 'connect');
    if (step === 'bankr') return startWaiting(uid, 'bankr');
    if (step === 'ai' && !provider) { waiting.delete(uid); return aiMenuView(); }
    if (step === 'ai' && AI_IDS.includes(provider)) return startWaiting(uid, 'ai', provider);
    return null;
  }

  /** True while this person has tapped a button and their key hasn't arrived yet. */
  function isWaiting(userId) {
    const w = waiting.get(String(userId));
    return !!w && now() < w.until;
  }

  /** Waiting, or was until the wait ran out: their next DM goes to receive(). */
  const hasPending = (userId) => waiting.has(String(userId));

  async function verify(w, key) {
    if (w.kind === 'connect') return check.connect(key);
    if (w.kind === 'bankr') return check.bankr(key);
    return check.ai(w.provider, key);
  }

  /**
   * A DM from userId. Returns null when it isn't a pasted key (nobody is
   * waiting for one from this person, or it's a command), so the bot handles
   * it as it always has. Otherwise { views } to send, in order.
   *
   * scrub: async () → boolean. Deletes the message (Telegram); called before
   * the key is checked or stored, and only when the message may hold a key.
   */
  async function receive(userId, text, { scrub = async () => false } = {}, ctx) {
    const uid = String(userId);
    const w = waiting.get(uid);
    if (!w) return null;
    const raw = String(text ?? '').trim();
    if (/^[/!]/.test(raw)) return null; // a command: it runs as usual, and the wait goes on

    const p = platformOf(platform);
    const scrubbed = mayHoldKey(raw) ? await scrub().catch(() => false) : null;
    const note = scrubbed === null ? '' : `\n\n${scrubNote(platform, scrubbed)}`;

    if (now() >= w.until) {
      waiting.delete(uid);
      // Ten minutes on, an ordinary message is just a message. A key isn't
      // sent on to the AI: say what happened instead.
      if (scrubbed === null) return null;
      return { views: [await withChecklist(uid, `I stopped waiting for that key after 10 minutes, so I didn't save it. Tap the button again to link it.${note}`, ctx)] };
    }
    if (w.busy) return { views: [{ text: `Still checking the last one, one moment.${note}`, buttons: [] }] };
    if (!encKeyEnabled()) {
      waiting.delete(uid);
      return { views: [{ text: NO_MASTER_KEY_REPLY + note, buttons: [] }] };
    }
    const key = extractKey(raw);
    if (!key) {
      return { views: [{ text: `That doesn't look like a key. Paste just the key, or tap Cancel.${note}`, buttons: [CANCEL] }] };
    }

    w.busy = true;
    let result;
    try {
      result = await verify(w, key);
    } catch (err) {
      result = { ok: false, unreachable: true };
      log.warn?.(`[setup] user=${uid} could not check a ${w.kind} key: ${err?.name ?? 'error'}`);
    } finally {
      w.busy = false;
    }
    // Cancelled, or another button tapped, while it was being checked.
    if (waiting.get(uid) !== w) return { views: [{ text: `That key wasn't saved: you cancelled.${note}`, buttons: [] }] };

    if (!result?.ok) {
      w.until = now() + waitMs; // they're still at it: give them the full time again
      const why = result?.unreachable
        ? `I couldn't reach ${serviceName(w)} to check it. Paste it again in a minute, or tap Cancel.`
        : `That key didn't work. ${redactKey(memberWhy(w, String(result?.why ?? '')), key)}\nPaste another one, or tap Cancel.`;
      log.log?.(`[setup] user=${uid} ${w.kind}${w.provider ? `:${w.provider}` : ''} key not accepted`);
      return { views: [{ text: why + note, buttons: [CANCEL] }] };
    }

    waiting.delete(uid);
    const model = result.model ?? null;
    let saved;
    try {
      saved = (await save(uid, { kind: w.kind, provider: w.provider, key, model, result }, ctx)) ?? {};
    } catch (err) {
      log.error?.(`[setup] user=${uid} could not store a ${w.kind} key: ${redactKey(err?.message ?? 'error', key)}`);
      return { views: [{ text: `The key works, but I couldn't save it. Tap the button to try again.${note}`, buttons: [] }] };
    }
    log.log?.(`[setup] user=${uid} linked ${w.kind}${w.provider ? `:${w.provider}` : ''}`);

    let done;
    if (w.kind === 'connect') {
      done = `✅ Connect linked${result.username ? ` (${result.username})` : ''}.` +
        (result.smartSendWallet === null ? ' Before you send, turn on Enable payouts at https://connect.quidli.xyz/payouts and add tokens and gas to your Agent wallet.' : '');
    } else if (w.kind === 'bankr') {
      done = '✅ Bankr linked. I can trade and check balances on your Bankr wallet when you ask.';
    } else {
      done = `✅ Your ${aiName(w.provider)} key works. I'll use it for your chats.` +
        `\nWant your team to use it too? ${p.share(w.provider)}`;
    }
    done += `${saved.note ?? ''}\n\n${HOST_ACCESS_NOTE}${note}`;
    const views = [await withChecklist(uid, done, ctx)];
    for (const t of saved.followUps ?? []) views.push({ text: t, buttons: [] });
    return { views };
  }

  return { checklist, press, isWaiting, hasPending, receive };
}

/**
 * At most one automatic prompt per person per day, kept in the database so a
 * restart doesn't prompt again. /setup itself is never limited.
 */
export function createAutoPrompt({ db, now = () => Math.floor(Date.now() / 1000), everySeconds = AUTO_PROMPT_EVERY_SECONDS }) {
  db.exec('CREATE TABLE IF NOT EXISTS setup_prompts (user_id TEXT PRIMARY KEY, last_at INTEGER NOT NULL)');
  const q = db.prepare(`INSERT INTO setup_prompts (user_id, last_at) VALUES (?, ?)
    ON CONFLICT(user_id) DO UPDATE SET last_at = excluded.last_at WHERE setup_prompts.last_at <= ?`);
  return {
    /** True (and recorded) when this person may be prompted now. */
    claim(userId) {
      const t = now();
      return Number(q.run(String(userId), t, t - everySeconds).changes) > 0;
    },
  };
}
