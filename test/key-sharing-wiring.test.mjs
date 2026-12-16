// How bot.js uses key-sharing.js. bot.js connects on import, so the wiring is
// checked from source, and the !llm-share handlers are extracted and run
// against the real sharing store with a fake Discord client.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import * as sharingLib from '../key-sharing.js';

const SRC = readFileSync(new URL('../bot.js', import.meta.url), 'utf8');
const grab = (name) => {
  const m = SRC.match(new RegExp(`^(?:async )?function ${name}\\b[\\s\\S]*?\\n}`, 'm'));
  if (!m) throw new Error(`no ${name} in bot.js`);
  return m[0];
};
const constant = (name) => SRC.match(new RegExp(`^const ${name} =\\s[\\s\\S]*?;\\n`, 'm'))[0];
const build = (names, consts, deps) =>
  new Function(...Object.keys(deps), `${consts.map(constant).join('\n')}\n${names.map(grab).join('\n')}\nreturn { ${names.join(', ')} };`)(...Object.values(deps));

test('every model lookup goes through the resolver (own, then shared); the raw lookup is only for managing keys', () => {
  assert.match(grab('getUserLlmKeyFor'), /return keySharing\.resolveKey\(discordId, provider\);/);
  assert.match(SRC, /createKeySharing\(\{ db, getOwnKey: getOwnLlmKeyFor, allows: \(id\) => accessGate\.allows\(id\) \}\)/);
  // Its definition, !llm's "before", and !setup's checklist and "before": nothing that runs a model.
  assert.equal([...SRC.matchAll(/getOwnLlmKeyFor\(/g)].length, 4);
  assert.match(SRC, /ownAi: SHAREABLE_PROVIDERS\.filter\(\(p\) => getOwnLlmKeyFor\(id, p\)\)/);
  assert.match(SRC, /const before = getOwnLlmKeyFor\(userId, provider\);\n[\s\S]{0,400}relinkEndsShares\(before, key\) \? await endKeyShares\(author, provider, 'replaced'\)/);
  assert.match(SRC, /const before = getOwnLlmKeyFor\(message\.author\.id, provider\);/);
});

test('removing or replacing a key ends its shares', () => {
  assert.match(SRC, /relinkEndsShares\(before, apiKey\) \? await endKeyShares\(message\.author, provider, 'replaced'\)/);
  assert.match(SRC, /deleteUserLlmKey\(message\.author\.id, prov\);\n[\s\S]{0,120}await endKeyShares\(message\.author, prov, 'removed'\)/);
});

test('share commands: handleDM takes them in DMs, onMessageCreate in server channels', () => {
  assert.match(grab('handleDM'), /content\.trim\(\)\.match\(SHARE_CMD_RE\)/);
  assert.match(grab('onMessageCreate'), /const shareChannelCmd = message\.guild && message\.content\.trim\(\)\.match\(SHARE_CMD_RE\);/);
  // After the access gate.
  const omc = grab('onMessageCreate');
  assert.ok(omc.indexOf('accessGate.allows') < omc.indexOf('shareChannelCmd'));
  assert.match(grab('addressesBot'), /SHARE_CMD_RE\.test/);
});

test('turns on a shared key are logged with the sharer, never the key', () => {
  for (const p of ['gemini', 'openai', 'hermes']) {
    assert.match(SRC, new RegExp(`usingKey\\(message\\.author\\.id, getUserLlmKeyFor\\(message\\.author\\.id, '${p}'\\), 'chat'\\)`));
  }
  assert.match(SRC, /usingKey\(message\.author\.id, anthKey, 'chat'\)/);
  assert.match(SRC, /usingKey\(message\.author\.id, orKey, 'chat'\)/);
  assert.match(SRC, /usingKey\(userId, getUserLlmKeyFor\(String\(userId\), [a-z]+\.provider\), 'condition'\)/);
  for (const m of SRC.matchAll(/console\.log\(`\[llm-share\][^\n]*/g)) assert.doesNotMatch(m[0], /apiKey|api_key/);
});

// ── The handlers, run ────────────────────────────────────────────────────────

const ME = '100000000000000001', BOB = '100000000000000002', STRANGER = '100000000000000003', BOT = '100000000000000999', OTHERBOT = '100000000000000998';
const USERS = { [ME]: 'me', [BOB]: 'bob', [STRANGER]: 'stranger', [BOT]: 'centaur', [OTHERBOT]: 'otherbot' };
const SECRET = 'sk-ant-me-SECRET-000000000000000000';
const userObj = (id) => ({ id, username: USERS[id], bot: id === BOT || id === OTHERBOT });

function harness({ allowed = null } = {}) {
  const db = new DatabaseSync(':memory:');
  const keys = new Map([[`${ME}:anthropic`, { apiKey: SECRET, model: null }]]);
  const allows = (id) => !allowed || allowed.has(String(id));
  const keySharing = sharingLib.createKeySharing({ db, getOwnKey: (u, p) => keys.get(`${u}:${p}`) ?? null, allows });
  const dms = [];
  const client = {
    user: { id: BOT },
    users: {
      fetch: async (id) => {
        if (!USERS[id]) throw new Error('unknown');
        return { ...userObj(id), send: async (t) => { dms.push([id, t]); } };
      },
    },
  };
  const activeGuild = {
    name: 'Home',
    members: { fetch: async ({ query }) => new Map(Object.entries(USERS).filter(([, n]) => n.startsWith(query)).map(([id, n]) => [id, { id, user: { username: n, bot: false } }])) },
  };
  const logs = [];
  const fns = build(['shareName', 'resolveShareTarget', 'shareTargetFor', 'dmAboutShare', 'endKeyShares', 'shareListText', 'handleShareCommand'],
    ['SHARE_USAGE', 'shareUserCache', 'sharerLabel'], {
      client, activeGuild, keySharing, accessGate: { allows },
      console: { log: (l) => logs.push(l), error: () => {} },
      ...sharingLib,
    });
  // A message from ME: in a DM, or in a server channel with real mentions and
  // optionally a reply to someone's message.
  const message = ({ content = '', channel = false, mentions = [], replyTo = null, dmsClosed = false }) => {
    const replies = [];
    const m = {
      author: { id: ME, username: 'me', send: async (t) => { if (dmsClosed) throw new Error('closed'); dms.push([ME, t]); } },
      content,
      guild: channel ? { id: 'g1' } : null,
      mentions: { users: new Map(mentions.map((id) => [id, userObj(id)])) },
      reference: replyTo ? { messageId: 'm0' } : null,
      fetchReference: async () => ({ author: userObj(replyTo) }),
      reply: async (t) => { replies.push(typeof t === 'string' ? t : t.content); },
      replies,
    };
    return m;
  };
  const say = async (sub, rest = '', opts = {}) => {
    const m = message(opts);
    await fns.handleShareCommand(m, sub, rest);
    await new Promise((r) => setImmediate(r));
    return m.replies.join('\n');
  };
  return { say, keys, keySharing, dms, logs, fns };
}

test('DM: !llm-share, !llm-shares, !llm-unshare by mention, ID or username', async () => {
  const h = harness();
  assert.match(await h.say('share', `anthropic <@${BOB}>`, { mentions: [BOB] }), /Shared your anthropic key with @bob/);
  assert.equal(h.keySharing.resolveKey(BOB, 'anthropic').sharedFrom, ME);
  assert.match(h.dms.at(-1)[1], /@me \(100000000000000001\) shared their anthropic AI key with you/);
  assert.match(await h.say('share', 'anthropic bob'), /Still sharing/);
  const list = await h.say('shares');
  assert.match(list, /You share your key with:\n• anthropic: @bob \(100000000000000002\)/);
  assert.match(await h.say('unshare', `anthropic ${BOB}`), /Stopped sharing your anthropic key with @bob/);
  assert.match(h.dms.at(-1)[1], /stopped sharing their anthropic AI key with you/);
  assert.equal(h.keySharing.resolveKey(BOB, 'anthropic'), null);
  assert.match(await h.say('unshare', `anthropic ${BOB}`), /weren't sharing/);
});

test('channel: !llm-share <provider> @mention shares with the mentioned user and replies briefly', async () => {
  const h = harness();
  const out = await h.say('share', `anthropic <@${BOB}>`, { channel: true, mentions: [BOB] });
  assert.equal(out, `✅ Shared your anthropic key with @bob. Stop any time: \`!llm-unshare anthropic ${BOB}\``);
  assert.equal(h.keySharing.resolveKey(BOB, 'anthropic').sharedFrom, ME);
  assert.match(await h.say('unshare', `anthropic <@${BOB}>`, { channel: true, mentions: [BOB] }), /^🗑️ Stopped sharing your anthropic key with @bob\.$/);
  assert.equal(h.keySharing.resolveKey(BOB, 'anthropic'), null);
});

test('channel: a reply with !llm-share <provider> shares with the replied-to author', async () => {
  const h = harness();
  assert.match(await h.say('share', 'anthropic', { channel: true, replyTo: BOB }), /Shared your anthropic key with @bob/);
  assert.equal(h.keySharing.resolveKey(BOB, 'anthropic').sharedFrom, ME);
  // A mention wins over the reply.
  h.keys.set(`${ME}:gemini`, { apiKey: 'gem-SECRET' });
  await h.say('share', `gemini <@${STRANGER}>`, { channel: true, replyTo: BOB, mentions: [STRANGER, BOB] });
  assert.equal(h.keySharing.resolveKey(STRANGER, 'gemini').sharedFrom, ME);
  assert.equal(h.keySharing.resolveKey(BOB, 'gemini'), null);
  // Replying to the bot, or to yourself, shares nothing.
  assert.match(await h.say('share', 'gemini', { channel: true, replyTo: BOT }), /can't share a key with a bot/);
  assert.match(await h.say('share', 'gemini', { channel: true, replyTo: ME }), /That's you/);
  // No mention, no reply: how to do it.
  assert.match(await h.say('share', 'gemini', { channel: true }), /@mention them: `!llm-share gemini @teammate`, or reply to their message/);
});

test('channel: !llm-shares sends the list by DM, not to the channel', async () => {
  const h = harness();
  await h.say('share', `anthropic <@${BOB}>`, { channel: true, mentions: [BOB] });
  const out = await h.say('shares', '', { channel: true });
  assert.equal(out, '📬 Sent you a DM with who you share keys with.');
  assert.match(h.dms.find(([to]) => to === ME)[1], /You share your key with:\n• anthropic: @bob/);
  assert.match(await h.say('shares', '', { channel: true, dmsClosed: true }), /couldn't DM you/);
});

test('refused: no key linked, yourself, this bot, another bot, unknown people, providers outside the list', async () => {
  const h = harness();
  assert.match(await h.say('share', `gemini ${BOB}`), /haven't linked a gemini key/);
  assert.match(await h.say('share', `anthropic ${ME}`), /That's you/);
  assert.match(await h.say('share', `anthropic <@${BOT}>`, { channel: true, mentions: [BOT] }), /can't share a key with a bot/);
  assert.match(await h.say('share', `anthropic ${OTHERBOT}`), /can't share a key with a bot/);
  assert.match(await h.say('share', 'anthropic nobody_here'), /couldn't find the username nobody_here/);
  assert.match(await h.say('share', 'anthropic 100000000000000777'), /can't find a Discord user/);
  assert.match(await h.say('share', 'anthropic Bob Smith'), /can't tell who/);
  for (const p of ['minds', 'bankr', 'connect', 'quidli']) assert.match(await h.say('share', `${p} ${BOB}`), /keys can't be shared/);
  assert.match(await h.say('share', ''), /Share your own AI key/);
  assert.deepEqual(h.keySharing.given(ME), []);
});

test('removing the key ends the shares and tells the sharee', async () => {
  const h = harness();
  await h.say('share', `anthropic ${BOB}`);
  h.keys.delete(`${ME}:anthropic`);
  const note = await h.fns.endKeyShares({ id: ME, username: 'me' }, 'anthropic', 'removed');
  await new Promise((r) => setImmediate(r));
  assert.match(note, /sharing that key with 1 person\. That has stopped/);
  assert.match(h.dms.at(-1)[1], /stopped sharing their anthropic AI key with you \(they removed that key\)/);
  assert.deepEqual(h.keySharing.given(ME), []);
});

test('private bot: a sharee the allowlist refuses never gets the key, nor a DM about it', async () => {
  const h = harness({ allowed: new Set([ME, BOB]) });
  await h.say('share', `anthropic <@${STRANGER}>`, { channel: true, mentions: [STRANGER] });
  assert.equal(h.keySharing.resolveKey(STRANGER, 'anthropic'), null);
  assert.ok(!h.dms.some(([id]) => id === STRANGER));
});

test('no key material in any reply, DM or log', async () => {
  const h = harness();
  const out = [await h.say('share', `anthropic ${BOB}`), await h.say('shares'), await h.say('shares', '', { channel: true }),
    await h.say('share', 'anthropic', { channel: true, replyTo: STRANGER }), await h.say('unshare', `anthropic ${BOB}`)];
  for (const s of [...out, ...h.dms.map((d) => d[1]), ...h.logs]) assert.ok(!s.includes('SECRET'), s);
});
