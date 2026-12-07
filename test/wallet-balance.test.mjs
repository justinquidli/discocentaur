import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CHAINS } from '../default-chain.js';
import {
  SOL_TX_FEE, SOL_TOKEN_ACCOUNT, SOL_KEEP, formatUnits, solBalance, solanaFeeCheck, solanaFailHint,
  parseBalanceCommand, balanceChain, formatBalance,
} from '../wallet-balance.js';

const USDC_SOL = CHAINS.solana.usdc;
const solBal = (lamports, extra = []) => ({
  walletAddress: 'SoLwallet1111', assets: [{ type: 'native', symbol: 'SOL', decimals: 9, balanceInWei: String(lamports) }, ...extra],
});

test('SOL numbers match what Connect documents', () => {
  assert.equal(SOL_TX_FEE, 5000n);
  assert.equal(SOL_TOKEN_ACCOUNT, 2039280n);
  assert.equal(SOL_KEEP, 10_000_000n);
  assert.equal(solBalance(solBal(123)), 123n);
  assert.equal(solBalance({ assets: [] }), 0n);
});

test('token send: no SOL at all is stopped, with what to do', () => {
  const r = solanaFeeCheck({ bal: solBal(0), tokenContract: USDC_SOL, need: 1000000n, recipients: 1, addr: 'W' });
  assert.match(r.problem, /no SOL for the network fee/);
  assert.match(r.problem, /0\.002 SOL/);
  assert.match(r.problem, /`W`/);
});

test('token send: some SOL but not enough for a new token account warns and still sends', () => {
  const r = solanaFeeCheck({ bal: solBal(1_000_000), tokenContract: USDC_SOL, need: 1000000n, recipients: 1, addr: 'W' });
  assert.equal(r.problem, null);
  assert.match(r.note, /Low on SOL/);
  assert.match(r.note, /may fail/);
});

test('token send: covered for this send but under 0.01 SOL gets a gentle heads-up', () => {
  const r = solanaFeeCheck({ bal: solBal(5_000_000), tokenContract: USDC_SOL, need: 1n, recipients: 1, addr: 'W' });
  assert.equal(r.problem, null);
  assert.match(r.note, /getting low/);
  assert.match(r.note, /0\.01 SOL/);
});

test('token send: more recipients need more SOL', () => {
  const lamports = SOL_TX_FEE + SOL_TOKEN_ACCOUNT * 2n;
  assert.doesNotMatch(solanaFeeCheck({ bal: solBal(lamports), tokenContract: USDC_SOL, recipients: 2, addr: 'W' }).note ?? '', /Low on SOL/);
  assert.match(solanaFeeCheck({ bal: solBal(lamports), tokenContract: USDC_SOL, recipients: 3, addr: 'W' }).note, /Low on SOL/);
});

test('token send: plenty of SOL says nothing', () => {
  assert.deepEqual(solanaFeeCheck({ bal: solBal(50_000_000), tokenContract: USDC_SOL, need: 1n, recipients: 3, addr: 'W' }), { problem: null, note: null });
});

test('SOL send: the amount plus the fee must be there', () => {
  const short = solanaFeeCheck({ bal: solBal(1_000_000), tokenContract: undefined, need: 1_000_000n, addr: 'W' });
  assert.match(short.problem, /plus the network fee/);
  const ok = solanaFeeCheck({ bal: solBal(100_000_000), tokenContract: undefined, need: 1_000_000n, addr: 'W' });
  assert.deepEqual(ok, { problem: null, note: null });
  const low = solanaFeeCheck({ bal: solBal(12_000_000), tokenContract: undefined, need: 5_000_000n, addr: 'W' });
  assert.match(low.note, /getting low/);
});

test('fail hint names SOL and the wallet', () => {
  assert.match(solanaFailHint('W'), /not enough SOL for fees.*`W`/);
});

test('!balance parsing: bare, with chain, with "on", with a mention; other text is not it', () => {
  assert.deepEqual(parseBalanceCommand('!balance'), { chain: null });
  assert.deepEqual(parseBalanceCommand('  !BALANCE  '), { chain: null });
  assert.deepEqual(parseBalanceCommand('!balance sol'), { chain: 'sol' });
  assert.deepEqual(parseBalanceCommand('!bal on solana'), { chain: 'solana' });
  assert.deepEqual(parseBalanceCommand('<@42> !balance world chain', '42'), { chain: 'world chain' });
  assert.equal(parseBalanceCommand('what is my !balance'), null);
  assert.equal(parseBalanceCommand('!balances'), null);
  assert.equal(parseBalanceCommand('!confirm'), null);
});

test('!balance chain: default when none named, any alias, a clear error otherwise', () => {
  assert.equal(balanceChain(null, CHAINS.base).chain, CHAINS.base);
  assert.equal(balanceChain('sol', CHAINS.base).chain, CHAINS.solana);
  assert.equal(balanceChain('8453', CHAINS.solana).chain, CHAINS.base);
  assert.match(balanceChain('dogechain', CHAINS.base).error, /don't know the chain "dogechain".*solana/);
});

test('!balance on Solana: SOL first, tokens by symbol, zero balances hidden, fee advice', () => {
  const bal = solBal(45_576_241, [
    { type: 'erc20', symbol: 'USDC', decimals: 6, balanceInWei: '1830694', tokenContract: USDC_SOL },
    { type: 'erc20', symbol: 'Bonk', decimals: 5, balanceInWei: '67237324730' },
    { type: 'erc20', symbol: 'ZERO', decimals: 6, balanceInWei: '0' },
  ]);
  const out = formatBalance(bal, CHAINS.solana);
  const lines = out.split('\n');
  assert.match(lines[0], /Your Connect wallet on Solana.*SoLwallet1111/);
  assert.equal(lines[1], '• 0.045576 SOL');
  assert.equal(lines[2], '• 672373.2473 Bonk');
  assert.equal(lines[3], '• 1.830694 USDC');
  assert.doesNotMatch(out, /ZERO/);
  assert.match(out, /SOL pays the network fees/);
});

test('!balance on Solana under 0.01 SOL warns', () => {
  assert.match(formatBalance(solBal(2_000_000), CHAINS.solana), /⚠️ Under 0\.01 SOL/);
});

test('!balance on Base says gas is sponsored; Polygon without POL warns; empty wallet says how to fund', () => {
  const usdc = { type: 'erc20', symbol: 'USDC', decimals: 6, balanceInWei: '5000000' };
  assert.match(formatBalance({ walletAddress: '0xabc', assets: [usdc] }, CHAINS.base), /sponsored/);
  assert.match(formatBalance({ walletAddress: '0xabc', assets: [usdc] }, CHAINS.polygon), /No POL for gas/);
  assert.match(formatBalance({ walletAddress: '0xabc', assets: [] }, CHAINS.base), /Nothing here yet\. Send what you'll pay out to `0xabc` on Base/);
  assert.match(formatBalance({ walletAddress: '0xabc', assets: [usdc] }, CHAINS.base, { who: "The bot's wallet" }), /^\*\*The bot's wallet on Base/);
});

test('formatUnits trims and caps decimals', () => {
  assert.equal(formatUnits(1500000n, 6), '1.5');
  assert.equal(formatUnits(1n, 9), '0.000000');
  assert.equal(formatUnits(10n ** 18n, 18), '1');
});
