// Wallet balances for !balance, and the SOL a Solana send needs for fees.
// Numbers from Connect's connect_drop_balance notes: a Solana transaction fee
// is about 5000 lamports, and paying someone a token they've never held opens
// a token account for them, about 2039280 lamports (~0.002 SOL) each.

import { CHAINS, SOLANA_CHAIN_ID, findChain, gasNote } from './default-chain.js';

export const SOL_TX_FEE = 5000n;
export const SOL_TOKEN_ACCOUNT = 2039280n;
export const SOL_KEEP = 10_000_000n; // 0.01 SOL: what setup and the bot tell people to keep

const SOL_WHY = 'Each send costs a tiny fee in SOL, and paying someone a token for the first time costs about 0.002 SOL';

export function formatUnits(wei, decimals) {
  const d = BigInt(decimals);
  const base = 10n ** d;
  const whole = wei / base;
  const frac = (wei % base).toString().padStart(Number(d), '0').replace(/0+$/, '').slice(0, 6);
  return frac ? `${whole}.${frac}` : `${whole}`;
}

const big = (v) => { try { return BigInt(v ?? 0); } catch { return 0n; } };

/** Spendable SOL (lamports) in a connect_drop_balance result. */
export function solBalance(bal) {
  const sol = (Array.isArray(bal?.assets) ? bal.assets : []).find((a) => a?.type === 'native');
  return big(sol?.balanceInWei);
}

/**
 * The SOL check before a Solana send. Returns { problem, note }:
 * problem = it can't go (don't send); note = it may go, but SOL is low.
 * Whether a recipient needs a new token account isn't known up front, so a
 * token send with too little SOL for that is warned about, not stopped.
 */
export function solanaFeeCheck({ bal, tokenContract, need = 0n, recipients = 1, addr }) {
  const sol = solBalance(bal);
  const n = BigInt(Math.max(1, recipients));
  const top = `Add about 0.01 SOL to \`${addr}\``;
  if (!tokenContract) {
    if (sol < need + SOL_TX_FEE) {
      return { problem: `doesn't have enough SOL for this plus the network fee (needs about ${formatUnits(need + SOL_TX_FEE, 9)} SOL). Top up \`${addr}\` and try again.`, note: null };
    }
  } else if (sol < SOL_TX_FEE) {
    return { problem: `has no SOL for the network fee. ${SOL_WHY}. ${top} and try again.`, note: null };
  }
  const after = tokenContract ? sol : sol - need;
  if (tokenContract && after < SOL_TX_FEE + SOL_TOKEN_ACCOUNT * n) {
    return { problem: null, note: `-# ⚠️ Low on SOL for fees. ${SOL_WHY}, so this may fail. ${top}.` };
  }
  if (after < SOL_KEEP) return { problem: null, note: `-# SOL for fees is getting low. ${SOL_WHY}; keep about 0.01 SOL in \`${addr}\`.` };
  return { problem: null, note: null };
}

/** After a failed Solana send that was warned about: the likely cause. */
export function solanaFailHint(addr) {
  return `-# Likely cause: not enough SOL for fees. ${SOL_WHY}. Add about 0.01 SOL to \`${addr}\` and try again.`;
}

/**
 * "!balance", "!balance sol", "@Bot !balance base" → { chain: string|null }.
 * null = not a balance command.
 */
export function parseBalanceCommand(content, botId = null) {
  let text = String(content ?? '').trim();
  if (botId) text = text.replace(new RegExp(`^<@!?${botId}>\\s*`), '');
  const m = text.match(/^!(?:balance|bal)(?:\s+(.+?))?\s*$/i);
  if (!m) return null;
  return { chain: m[1] ? m[1].replace(/^on\s+/i, '') : null };
}

/** Picks the chain for !balance: the one named, else the default. { chain } or { error }. */
export function balanceChain(named, defaultChain) {
  if (!named) return { chain: defaultChain };
  const chain = findChain(named);
  if (chain) return { chain };
  return { error: `I don't know the chain "${named}". Try one of: ${Object.keys(CHAINS).join(', ')}.` };
}

/** The !balance reply, from a connect_drop_balance result. Only ever sent in a DM. */
export function formatBalance(bal, chain, { who = 'Your Connect wallet' } = {}) {
  const addr = bal?.walletAddress;
  const assets = (Array.isArray(bal?.assets) ? bal.assets : []).filter((a) => big(a?.balanceInWei) > 0n);
  // Native first, then the rest by name.
  assets.sort((a, b) => (a.type === 'native' ? -1 : b.type === 'native' ? 1 : String(a.symbol).localeCompare(String(b.symbol))));
  const lines = [`**${who} on ${chain.name}**${addr ? ` (\`${addr}\`)` : ''}`];
  if (!assets.length) lines.push(`Nothing here yet.${addr ? ` Send what you'll pay out to \`${addr}\` on ${chain.name}.` : ''}`);
  for (const a of assets) lines.push(`• ${formatUnits(big(a.balanceInWei), Number(a.decimals ?? 18))} ${a.symbol ?? a.name ?? 'unknown token'}`);
  if (chain.id === SOLANA_CHAIN_ID) {
    const sol = solBalance(bal);
    lines.push(sol < SOL_KEEP
      ? `⚠️ Under 0.01 SOL for fees. ${SOL_WHY}. Add some to \`${addr}\`.`
      : `-# SOL pays the network fees here. ${SOL_WHY}; keep about 0.01 SOL.`);
  } else if (!chain.sponsored && !chain.nativeIsUsdc && !assets.some((a) => a.type === 'native')) {
    lines.push(`⚠️ No ${chain.native} for gas. ${gasNote(chain)}`);
  } else {
    lines.push(`-# ${gasNote(chain)}`);
  }
  lines.push('-# Another chain: `!balance <chain>`, e.g. `!balance solana`.');
  return lines.join('\n');
}
