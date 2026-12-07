// DiscoCentaur wiring for !balance, the Solana SOL check, the owner note and
// AI error wording. The pure parts are in the shared wallet-balance test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { CHAINS } from '../default-chain.js';
import { solanaFeeCheck } from '../wallet-balance.js';

const SRC = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'bot.js'), 'utf8');
const grab = (name) => SRC.match(new RegExp(`^(?:async )?function ${name}\\b[\\s\\S]*?\\n}`, 'm'))[0];
const build = (names, deps) =>
  new Function(...Object.keys(deps), `${names.map(grab).join('\n')}\nreturn { ${names.join(', ')} };`)(...Object.values(deps));

const SOL_ID = CHAINS.solana.id;
const USDC_SOL = CHAINS.solana.usdc;
const check = (bal, calls = []) => build(['solanaSendCheck'], {
  DEFAULT_CHAIN_ID: 8453, SOLANA_CHAIN_ID: SOL_ID, solanaFeeCheck,
  mcpCallTool: async (name, args) => { calls.push([name, args]); return JSON.stringify(bal); },
}).solanaSendCheck;
const solBal = (lamports) => ({ walletAddress: 'W', assets: [{ type: 'native', decimals: 9, balanceInWei: String(lamports) }] });

test('Solana USDC send with no SOL is stopped before Connect sends', async () => {
  const r = await check(solBal(0))({ chainId: SOL_ID, tokenContract: USDC_SOL, amountInWeiPerRecipient: '1000000', recipients: [{}] }, 'k');
  assert.match(r.problem, /^⚠️ Not sent: your Connect wallet on Solana has no SOL for the network fee/);
});

test('Solana send with low SOL passes with a note', async () => {
  const r = await check(solBal(1_000_000))({ chainId: SOL_ID, tokenContract: USDC_SOL, amountInWeiPerRecipient: '1', recipients: [{}] }, 'k');
  assert.equal(r.problem, null);
  assert.match(r.note, /Low on SOL/);
  assert.equal(r.addr, 'W');
});

test('non-Solana sends skip the check without a balance call', async () => {
  const calls = [];
  const r = await check(solBal(0), calls)({ chainId: 8453, amountInWeiPerRecipient: '1', recipients: [{}] }, 'k');
  assert.deepEqual(r, { problem: null, note: null });
  assert.equal(calls.length, 0);
});

test('owner note explains BOT_OWNER_ID', () => {
  const note = (deps) => build(['hostKeyOwnerNote'], deps).hostKeyOwnerNote();
  assert.equal(note({ QUIDLI_API_KEY: '', BOT_OWNER_ID: '1' }), '');
  assert.match(note({ QUIDLI_API_KEY: 'k', BOT_OWNER_ID: '' }), /BOT_OWNER_ID is empty/);
  assert.match(note({ QUIDLI_API_KEY: 'k', BOT_OWNER_ID: '99' }), /only pays for its owner \(Discord ID 99\).*don't need a new one/);
  // The definition, the prompt note and two refusals.
  assert.equal((SRC.match(/hostKeyOwnerNote\(\)/g) ?? []).length, 4);
});

test('AI errors name the provider; temporary ones say keys are fine', () => {
  const { friendlyProviderError } = build(['friendlyProviderError'], {});
  assert.match(friendlyProviderError('anthropic', new Error('529 overloaded_error')), /Anthropic \(the AI provider\) had a temporary problem\. Your keys are fine/);
  assert.match(friendlyProviderError('openai', new Error('fetch failed')), /OpenAI.*temporary/);
  assert.match(friendlyProviderError('anthropic', new Error('401 invalid x-api-key')), /rejected its API key.*Connect key isn't affected/);
  assert.match(friendlyProviderError('anthropic', new Error('429 rate limit')), /quota/);
});

test('wiring: !balance before DMs and in help, DM-only amounts, SOL notes around the send, startup owner check', () => {
  assert.match(SRC, /const balanceCmd = parseBalanceCommand\(message\.content/);
  assert.ok(SRC.indexOf('const balanceCmd') < SRC.indexOf('handleDM(message).catch'));
  assert.match(SRC, /`!balance \[chain\]`/);
  assert.match(grab('handleBalance'), /message\.author\.send\(text\)/);
  assert.match(SRC, /if \(sol\.note\) heldNotices\?\.push\(sol\.note\)/);
  assert.match(SRC, /sol\?\.note\) heldNotices\?\.push\(solanaFailHint\(sol\.addr\)\)/);
  assert.match(SRC, /BOT_OWNER_ID is empty, so the bot\\'s Connect key pays for nobody/);
  assert.match(SRC, /tell them to type !balance/);
});
