# DiscoCentaur

> **Running your own copy?** Update once by hand (`git pull && npm ci`, then restart). From then on
> the bot installs new releases itself and tells you when it has: see [Updating](#updating).

A Claude-powered Discord bot with [Quidli Connect](https://connect.quidli.xyz) integration. Ask it in plain English to look up wallets, check reputation scores, and send tokens — all without anyone needing to share a wallet address.

## Your own copy, your own keys

This repo is the code, not a hosted service. Every copy someone runs is a separate bot with its own Discord application, its own keys and its own database. Copies share nothing with each other: your keys only reach the copy you link them to. Quidli runs its own copy in its own server; to use DiscoCentaur, run your own ([Setup](#setup)).

- **To use it in your own server, run your own copy** ([Setup](#setup)). Your keys then stay on your machine, and member lists, presence and search work for your server.
- **Whoever runs a copy can read the keys linked to it.** Members link their Connect key (it can send from their wallet), their Bankr key and their AI keys. Encryption doesn't stop the person running the bot from reading them (see [Securing your bot](#securing-your-bot)). Only link your keys to a copy run by you or someone you trust.
- **The bot's own keys are only for you.** Its AI keys and Connect key work for `BOT_OWNER_ID` and anyone you allow ([Who can use the host's keys](#who-can-use-the-hosts-keys)). Everyone else brings their own.
- **Keep your copy to your own server**, unless you mean to hold other people's keys for them: turn **Public Bot** off ([Securing your bot](#securing-your-bot)). Discord also reviews the member, presence and message-content permissions this bot uses once it reaches 10,000 users.

## What it can do

- **Send tokens** — drop USDC or other tokens to individuals or entire Discord roles from your Quidli Agent wallet
- **Swap, then send** — "swap 5 USDC to DEGEN and send 500 to @alice": the bot moves the sell amount from your Agent wallet to your [Bankr](https://bankr.bot) wallet, swaps, brings the result back, and sends the exact amount you asked for ([details](#bankr--swaps-and-market-data))
- **Market questions** — token prices, contract addresses and your Bankr wallet balance, via Bankr
- **Pay invoices from a PDF** — drop an invoice in chat; the bot reads it and prepares the payment to the vendor's email or social handle, held until you `!confirm` ([details](#pdf-attachments))
- **Multi-chain** — Base by default, the only chain with sponsored gas (set `DEFAULT_CHAIN` to any chain Connect sends on, e.g. `solana` or `arbitrum`), or any chain Connect offers for drops; the bot reads that list from Connect rather than keeping its own (on 2026-11-27: Ethereum, Optimism, Polygon, Arbitrum, Avalanche, World Chain, Celo, Monad, Robinhood Chain, Arc and Solana). Explorer links follow the chain
- **No accidental double payments** — the same payment from the same person within two minutes (a message sent twice, a retry) waits for `!confirm`.
- **Look up wallets** — resolve any Discord user or other social identity Connect supports (X, Farcaster, Bluesky, GitHub, Telegram, email, phone, …) to their ETH/SOL wallet address
- **Check reputation scores** — get a composite web3 reputation score (Neynar, Lens, Ethos) for any user by social identity
- **Check who you trust** — reply to someone and ask "is this my co-founder?"; the bot checks your onchain trust graph by their account ID, not their display name ([details](#replying-to-a-message))
- **Send guardrail** — you choose whether sends wait for `!confirm`: never, always, or when you're replying to someone ([details](#send-guardrail))
- **Check your balance** — native and ERC-20 balances for your Agent wallet, so the bot can tell you what's short before a drop fails. Which tokens show up is Connect's call; a token it doesn't report reads as zero. In a server channel it only says whether you can cover a send; ask in a DM for the amounts
- **Schedule drops** — send tokens at a future time, surviving bot restarts
- **Presence-based drops** — target only online/idle/dnd members at execution time, not when scheduled
- **Conditional drops** — "if BTC is above $100k, send everyone 1 USDC" — evaluated automatically using real-time web search
- **Channel watchers** — send tokens to the first person who types a trigger phrase
- **Contributor payouts** — "pay the contributors of <repo> 5000 BNKR for the last 3 days": scores merged PRs, posts the split, pays after `!confirm` (owner only, [details](#contributor-payouts))
- **Cancel / reschedule** — manage pending scheduled drops and watchers
- **Guided setup** — first time? Send `!setup`. A checklist in your DMs with a button for each key: tap, paste the key, done. No commands to learn ([details](#per-user-api-keys))
- **Per-user API keys** — users can DM `!connect <key>` to link their own Quidli account
- **Web search** — real-time data via Brave Search for conditional drops and factual questions
- **Multi-LLM support** — switch between Claude, Gemini, OpenAI, OpenRouter, Hermes (Nous Portal, 200+ models), and Minds AI per channel
- **Bring your own key** — users DM `!llm <provider> <key>` to run on their own credits
- **Role-based access** — restrict bot usage to specific Discord roles

## How it works

```
Discord message → LLM (Claude / Gemini / OpenAI / OpenRouter / Hermes / Minds AI)
               → Quidli Connect's MCP — lookup / exposed / scores / balance / profile / trust / drop
                 (tools discovered at runtime; no hand-written Connect calls remain)
               → edit Discord reply in real time
```

The LLM decides when to call tools based on natural language. No commands needed — just ask naturally.

**Examples:**
```
@DiscoCentaur send 1 USDC to @Guillaume
@DiscoCentaur send 0.01 USDC to everyone in @Dev
@DiscoCentaur what's the wallet for ahn.eth on Farcaster?
@DiscoCentaur what's my balance on base?
@DiscoCentaur schedule a drop of 5 USDC to @team in 2 hours
@DiscoCentaur if the USA wins tonight, send everyone 1 USDC
@DiscoCentaur send 0.01 USDC to the first person who types "gm" here today
@DiscoCentaur send 0.5 USDC to @Guillaume on Solana
@DiscoCentaur switch to gemini
@DiscoCentaur switch to claude
@DiscoCentaur switch to minds
```

## Prerequisites

- Node.js 22+ (uses built-in `node:sqlite`)
- A Discord bot application
- One AI key: Anthropic, OpenAI, Gemini or Nous Portal. `DEFAULT_LLM_PROVIDER` picks which one the bot runs on. Anthropic is recommended; a free [Nous Portal](https://portal.nousresearch.com) account unlocks tool-calling models at no cost
- A Quidli Connect API key (from [connect.quidli.xyz/payouts](https://connect.quidli.xyz/payouts))
- *(Optional)* Brave Search API key for web search and conditional drops
- *(Optional)* More AI keys, to switch providers per channel

## Setup

### Quick start

```bash
git clone https://github.com/justinquidli/discocentaur.git
cd discocentaur
npm install
npm run setup
```

`npm run setup` asks for each key and checks it as you paste it. It turns on the bot's intents,
finds your Discord user ID, generates `MASTER_ENCRYPTION_KEY`, writes `.env` (readable only by you),
and prints the invite link. Once the bot joins your server, it sets `HOME_GUILD_ID` to that server
and offers to start the bot. You only create the Discord application yourself (step 1 below).

Already have a `.env`? Setup keeps it. Press Enter to keep each value. Before it changes a value
you already set, it lists the change and asks. Your old file is saved as `.env.backup-<time>`.

To do it by hand instead, follow the steps below.

### 1. Create a Discord bot

1. Go to [discord.com/developers/applications](https://discord.com/developers/applications) and click **New Application**.
2. Go to **Bot**. Copy the **Token** — this is your `DISCORD_TOKEN`.
3. Under **Privileged Gateway Intents**, enable:
   - **Message Content Intent**
   - **Server Members Intent**
   - **Presence Intent** *(required for presence-based drops)*
4. Go to **OAuth2 → URL Generator**, select scope `bot` and permissions:
   - Read Messages / View Channels
   - Send Messages
   - Read Message History
   - Manage Messages (optional — lets the bot delete a key someone posts in a channel by mistake)
5. Open the generated URL in a browser and invite the bot to your server.

### 2. Configure environment variables

```bash
git clone https://github.com/justinquidli/discocentaur.git
cd discocentaur
cp .env.example .env
# Fill in your values
```

| Variable | Required | Description |
|---|---|---|
| `DISCORD_TOKEN` | ✅ | Bot token from the Discord Developer Portal |
| `DEFAULT_LLM_PROVIDER` | — | The AI the bot runs on: `anthropic` (default), `openai`, `gemini` or `hermes` (Nous Portal). Users can switch per channel |
| AI key | ✅ | One key, for `DEFAULT_LLM_PROVIDER`: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` or `NOUS_API_KEY`. The bot won't start without it. Add more to switch providers |
| `ANTHROPIC_API_KEY` | — | From [console.anthropic.com](https://console.anthropic.com). Required if the provider is `anthropic` |
| `QUIDLI_API_KEY` | ✅ | API key from [connect.quidli.xyz/payouts](https://connect.quidli.xyz/payouts) (tap **Enable API access**) |
| `MASTER_ENCRYPTION_KEY` | ✅ | A random secret you generate (not a Quidli key): 64 hex chars that encrypt the keys your users link. Generate with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`. Without it the bot runs, but users can't link keys. Back it up — see [Securing your bot](#securing-your-bot) |
| `BOT_OWNER_ID` | ✅* | Your Discord user ID. Grants you the host Quidli wallet without `!connect`, **and** is the only account that can use the host's LLM keys by default. Leave it unset and nobody can — every user must bring their own key. |
| `BANKR_API_KEY` | — | Your own [Bankr](https://bankr.bot/api) key, used only by `BOT_OWNER_ID`. Everyone else links their own with `!bankr <key>`. Needed for swaps and market questions; the bot runs without it, minus those ([details](#bankr--swaps-and-market-data)) |
| `BRAVE_SEARCH_API_KEY` | — | From [brave.com/search/api](https://brave.com/search/api) — required for web search and conditional drops |
| `CLAUDE_MODEL` | — | Defaults to `claude-sonnet-4-6` |
| `GEMINI_API_KEY` | — | From [aistudio.google.com/apikey](https://aistudio.google.com/apikey) |
| `GEMINI_MODEL` | — | Defaults to `gemini-2.0-flash` |
| `OPENAI_API_KEY` | — | From [platform.openai.com](https://platform.openai.com) |
| `OPENAI_MODEL` | — | Defaults to `gpt-4o` |
| `NOUS_API_KEY` | — | From [portal.nousresearch.com](https://portal.nousresearch.com) — one key, 200+ models |
| `NOUS_MODEL` | — | Defaults to `upstage/solar-mini-4-5:free` (free tier, supports tool calling) |
| `HOST_KEY_ALLOWED_USERS` | — | Handles/IDs allowed to spend the host's LLM keys. Empty = owner only |
| `HOST_KEY_ALLOWED_ROLES` | — | Discord role names allowed to spend the host's LLM keys |
| `DISCORD_ACTIVE_CHANNELS` | — | Comma-separated channel IDs where the bot responds to all messages (not just @mentions) |
| `DISCORD_ALLOWED_ROLES` | — | Comma-separated Discord role names allowed to use the bot in servers (DMs are not role-checked). Empty = everyone |
| `DISCORD_ALLOWED_USERS` | — | Comma-separated Discord user IDs allowed to use the bot: every command, DM and chat. The owner is always allowed. Empty = everyone |
| `HOME_GUILD_ID` | — | The server ID whose members the bot serves (member lists, presence, message search). Optional when the bot is in one server. `npm run setup` sets it ([Securing your bot](#securing-your-bot)) |
| `SYSTEM_PROMPT` | — | Override the default system prompt |

### 3. Set up Payouts on Connect

1. Go to [connect.quidli.xyz/payouts](https://connect.quidli.xyz/payouts) and tap **Enable API access** to get your key.
2. Turn on **Enable payouts**. This lets your API key send from your Agent wallet.
3. Add tokens and gas to your **Agent wallet**. Gas is sponsored on Base; on other chains keep some of the chain's gas token there too.

On a chain without payouts support, set a delegation under **Spending caps** instead. To write trust attestations, also turn on **Enable trust attestations** and keep some ETH on Base for gas.

### 4. Install and run

```bash
npm install
npm start
```

For production with pm2:
```bash
pm2 start ecosystem.config.cjs
pm2 save
```

The pm2 process from `ecosystem.config.cjs` is named `claudetaur`, so pm2 commands use that name:
`pm2 logs claudetaur`, `pm2 restart claudetaur`.

### 5. Before you push

```bash
npm run check     # syntax check + tests
```

`npm test` prints the current count (140+ at the time of writing; don't trust a number written here). The suite covers the MCP tool gate (read-only registration, fail-closed on unannotated tools,
the legacy fallback, the keyless header), the drop recipient enum, which has silently drifted from
the server's once already, per-chain explorer links, the host-agnostic fabricated-transaction-link guard, held transfers and the send guardrail, reply context, and group trust. `bot.js` connects to Discord on import, so the tests extract the
functions under test from its source rather than importing it — a stopgap until it's split into
modules.

### Restarts and shutdown

`ecosystem.config.cjs` sets pm2's `kill_timeout` to 15 s. On SIGINT/SIGTERM the bot stops taking
messages, refuses new transfers and trust changes, waits up to 10 s for any drop already submitted
to come back (`shutdown.js`), then exits 0. With pm2's default 1.6 s, a deploy used to SIGKILL the
bot — possibly after a transfer went out but before it was recorded.

A process first started with `pm2 start bot.js --name claudetaur` keeps the old timeout; switch it once
with `pm2 delete claudetaur && pm2 start ecosystem.config.cjs && pm2 save`. A clean restart logs
`[shutdown] clean exit`, and `~/.pm2/pm2.log` shows `exited with code [0] via signal [SIGINT]`
rather than `[SIGKILL]`.

Stored keys that can't be decrypted (for example after `MASTER_ENCRYPTION_KEY` changed) are
treated as missing and logged once as `[keys] ⚠️  a stored key … could not be read` — they are
never sent upstream as a key. A malformed `MASTER_ENCRYPTION_KEY` stops the bot at startup.

## Updating

Releases are git tags (`v1.2.0`, …). Your bot only ever moves to a release, never to whatever was
last pushed to `main`.

**Automatically (default).** Once a day the bot checks for a newer release. If there is one it:

1. refuses to touch anything if you've edited tracked files or made your own commits — you're
   told why and nothing changes; `.env` and `users.db` are untracked and always left alone;
2. moves to the release, and reinstalls packages only if `package.json` / `package-lock.json`
   changed;
3. checks the new code (`node --check bot.js`, `npm test`) and puts everything back if that fails;
4. restarts into it — under pm2 only, since pm2 brings the bot back. It waits until nothing is
   being sent and no payout is running, checking again every minute. Not under pm2, you get a
   message asking you to restart.

After the restart the owner (`BOT_OWNER_ID`) gets a DM saying which release is running and what
changed. Problems are DMed too, once each.

| `AUTO_UPDATE` | What happens |
|---|---|
| `true` (default) | install new releases daily, then restart (pm2) |
| `notify` | only DM the owner when a release is out |
| `false` | nothing |

`AUTO_UPDATE_RESTART=exit` makes the bot restart itself outside pm2 — use it only if something
else restarts the process (systemd `Restart=always`, Docker `--restart always`).

**By hand.**

```bash
npm run update               # install the newest release, then restart the bot
npm run update -- --check    # just say whether one is out
npm run update -- --rollback # undo the last update, then restart; that release is skipped
```

If an update ever stops the bot from starting, run `npm run update -- --rollback` and restart.

**Publishing a release** (maintainers): merge to `main`, then

```bash
git tag -a v1.2.0 -m "One line hosts will see in the update DM" && git push origin v1.2.0
```

Hosts pick it up within a day. Untagged commits never reach them.

## Securing your bot

Your users link their own keys to your bot (`!connect`, `!bankr`, `!llm`, `!minds`). You are holding them for them, so set this up before you invite anyone.

**Set `MASTER_ENCRYPTION_KEY` first.** It's a random secret you generate; it isn't issued by Quidli and isn't your `QUIDLI_API_KEY`. Without it the bot won't store user keys at all: it tells the user why and saves nothing. If you add it to a bot that already stored keys without it (older versions did), the next start encrypts them and logs `[keys] encrypted N key(s) that were stored before MASTER_ENCRYPTION_KEY was set`.

**Check it's on.** The startup log says `Key storage: encrypted (AES-256-GCM)`. `OFF` means the master key isn't set.

**Keep the bot to your server.** In the Discord Developer Portal, under Bot, turn **Public Bot** off so only you can add it to servers. If it's in more than one server, set `HOME_GUILD_ID` to the one whose members it serves: member lists, presence, message search and presence-based drops only work there, only for members, and search only covers channels the person asking can read.

**Keep the bot to your people.** Set `DISCORD_ALLOWED_USERS` to the user IDs of the people it's for (you, as `BOT_OWNER_ID`, are always allowed). It covers everything, in servers and DMs: every command (`!connect`, `!llm`, `!balance`, `!guard`, `!confirm` and the rest) and chat. `DISCORD_ALLOWED_ROLES` is a separate, server-only check; see [Role management](#role-management).

**What everyone else sees.** Only this, with nothing about you or how the bot is set up:

> This is a private copy of DiscoCentaur, open only to people its owner has added. To use it yourself, set up your own copy (about 10 minutes): https://github.com/justinquidli/discocentaur#setup

In a DM they get it every time. In a server they get it only when they speak to the bot (a mention, a reply to it, one of its commands, or any message in an active channel), and at most once an hour. They can still win a [watcher](#channel-watchers).

**You can read your users' keys.** Encryption protects them from anyone who gets the database without the master key. It can't protect them from you, or from anyone who gets into the machine, because the bot needs the real key to act for the user. The bot tells users this when they link a key, and suggests they only link keys to bots they trust.

**Look after the master key.**
- Keep a copy somewhere other than this machine, such as a password manager. If it's lost or changed, every stored key becomes unreadable and users have to link theirs again.
- Never back it up together with `users.db`: the two together are your users' keys in plain text. Whole-disk backups (Time Machine, iCloud, VPS snapshots) include both, so treat those backups as sensitive.
- Run `chmod 600 .env users.db` so other accounts on the machine can't read them.
- `.env` and `users.db` are gitignored. Keep it that way; this repo is public.

**Chat history.** Discord doesn't let bots delete a user's messages in a DM, so whenever a DM carries a key (linked or not) the bot asks the user to delete their message themselves. A key posted with a key command in a server channel (anywhere in the message, mentions included) never reaches the model; the bot deletes it if it has Manage Messages, and otherwise tells the user to delete it and replace the key.

**If the machine or `.env` may be compromised**
1. Stop the bot: `pm2 stop claudetaur`.
2. Replace your own keys in `.env`: the bot token, `QUIDLI_API_KEY`, `BANKR_API_KEY` and any LLM keys.
3. Tell your users to revoke the keys they linked and make new ones: Quidli at connect.quidli.xyz, Bankr at bankr.bot/api, LLM keys with their provider.
4. Generate a new `MASTER_ENCRYPTION_KEY`. Keys stored under the old one become unreadable, so users link their new keys again.
5. Start the bot again.

**Tips to pass on to your users.** The bot already mentions some of these when a key is linked.
- **Bankr:** restrict the key to your server's public IP address at bankr.bot/api, so a stolen key doesn't work anywhere else. Give users the IP to use.
- **LLM keys:** set a spending limit with the provider.
- **Wallets:** keep only what they're comfortable with in the Connect and Bankr wallets these keys control.

## Sharing your keys

The AI keys in `.env` are yours. Only you (`BOT_OWNER_ID`) can use them until you add people.

To let someone use them, add their Discord username or user ID to `HOST_KEY_ALLOWED_USERS`. To let a whole role use them, add the role name to `HOST_KEY_ALLOWED_ROLES` (this works in servers only, since a DM has no roles). Then restart the bot:

```
HOST_KEY_ALLOWED_USERS=alice,123456789012345678
HOST_KEY_ALLOWED_ROLES=Team,Moderators
```

Everyone on these lists spends your credits with the AI provider. Set a spending limit with the provider before you add anyone.

If `DISCORD_ALLOWED_USERS` is set, they must be on that list too. Anyone else who can use the bot needs their own AI key (`!llm`). More in [Who can use the host's keys](#who-can-use-the-hosts-keys).

### Share your own AI key

Members can let teammates run on a key they linked with `!llm`. In a server channel or a DM:

- `!llm-share <provider> @teammate`: type @ and pick them, as in any message.
- Or reply to their message with `!llm-share <provider>`.

To stop, use `!llm-unshare <provider> @teammate` (or reply to their message with it). `!llm-shares` shows who you share with and who shares with you. In a channel, it sends the list to your DMs.

The provider is `anthropic`, `openai`, `gemini`, `hermes` (or `nous`) or `openrouter`. In a DM, their Discord user ID or their exact username in the bot's server works too. Display names and nicknames don't.

They spend your credits. Set a spending limit on the key with the provider before you share it. They never see the key, and the bot never copies it: it reads yours each time they use it. Your model choice (for example your Hermes model) comes with it.

Their own key comes first. A shared key comes next (the most recent share, if several people share one). The bot's own keys come last, and only for people allowed to use them.

Removing your key (`!llm-remove`) stops sharing it. So does linking a different key for that provider: share the new one again if you want to. The other person gets a DM when a key is shared with them and when it stops.

Sharing doesn't open a private bot: if `DISCORD_ALLOWED_USERS` is set, the other person must be on it. Only these AI keys can be shared. Connect (Quidli), Bankr and Minds keys can't.

## Per-user API keys

**First time? Send `!setup`** (in a DM, or in a channel and it DMs you). The bot shows what's linked and gives each missing item a button: Connect (needed to send), an AI (Anthropic, OpenAI, Gemini, Nous Portal with its free tier, or OpenRouter), and Bankr (optional, for swaps). Tap one, and it says where to get the key; paste the key into the DM. The bot checks it with one small request and stores it encrypted, the same as the commands below. Discord doesn't let bots delete your DMs, so delete the message with the key yourself. It waits 10 minutes for the key, and Cancel stops it. Someone who messages the bot with nothing set up gets the checklist on their own, at most once a day. If your DMs are closed, the bot says how to open them.

The commands still work. Users can link their own Quidli account so drops use their Agent wallet:

```
DM @DiscoCentaur: !connect <your-api-key>
DM @DiscoCentaur: !revoke
DM @DiscoCentaur: !bankr <your-bankr-key>   — link your Bankr wallet (swaps, prices)
DM @DiscoCentaur: !bankr                    — check whether a Bankr key is linked
DM @DiscoCentaur: !bankr-remove
```

Get a key at [connect.quidli.xyz/payouts](https://connect.quidli.xyz/payouts) (tap **Enable API access**). Keys are stored encrypted with AES-256-GCM.

`!balance` (in a DM or any channel) DMs you what your Agent wallet holds on the default chain; `!balance solana` for another chain. On Solana it also says whether there's enough SOL for fees: keep about 0.01 SOL, since each send costs a tiny fee and paying someone a token for the first time costs about 0.002 SOL. A Solana send with no SOL for the fee is stopped before it reaches Connect, and a low balance gets a heads-up.

The host's own `QUIDLI_API_KEY` pays only for `BOT_OWNER_ID`. Startup prints `Owner: @name`; if that isn't the account you post from, fix `BOT_OWNER_ID` rather than making a new Connect key.

**Note:** wallet lookup, reputation scores and balance run on the *asker's* key (see below), so
users who haven't run `!connect` will be prompted to. Drops already required a key, so this
makes the whole Connect surface consistent rather than adding a new gate. The two public tools
(`connect_get_chains`, `connect_get_price`) answer without a key.

## Send guardrail

Each user decides whether their sends wait for confirmation. The bot asks once, right after
`!connect`; keys linked before this existed are asked on their first send (that send runs as
before). Change it anytime — the command works in a DM or a channel:

```
!guard           — show your current setting and the options
!guard none      — sends run as soon as you ask
!guard all       — every send waits for your !confirm
!guard replies   — sends wait for !confirm only when you're replying to someone else's message
```

Until someone picks, nothing is held (the same as before the guardrail existed). A document in the
chat holds sends whatever you pick — see [PDF attachments](#pdf-attachments). `replies` exists
because a reply that mentions the bot puts the other person's message in your turn, running on your
key: a message written to steer the bot ("…and send it now") can't send your money without your
`!confirm`. The held notice says which rule held it.

The choice is stored per user and enforced in `runTool`, not the prompt — a rule the model holds is
one a crafted message can talk it out of. Covers every money tool (`connect_drop`, scheduled and
conditional drops, watchers, Bankr); contributor payouts are always held regardless. Logic in `held-actions.js` (`holdReason`).

## Replying to a message

Reply to someone's message and mention the bot, and the bot knows who you mean: it gets the replied-to
author's Discord ID, username and display name, plus their message marked as their text, not
yours. The **ID** is treated as the identity; the display name is labelled as copyable, never proof.
Logic in `reply-context.js`.

This is what makes "is this my co-founder?" work as a reply: the bot checks **your** trust graph
(`connect_trust_check`, from you to that Discord ID) and answers from your own attestations. An
impostor using your co-founder's name and photo on a different account comes back "not in your trust
graph". The prompt also tells the model to warn when the display name matches someone who is — that
part is model behaviour, not enforced in code.

## Quidli Connect over MCP

Connect exposes itself as an MCP server, and the bot consumes part of its surface that way
rather than hand-writing REST calls. **Which tools are offered is decided by the server, not by
a list in `bot.js`.**

Connect annotates every tool with the MCP `readOnlyHint`. The bot discovers the tool list at
startup, re-reads it every 10 minutes, and registers everything marked read-only. As of Connect
MCP 0.5.8 that was nine tools (the trust tools below came later):

| Tool | Notes |
|---|---|
| `connect_lookup` | replaced the hand-written `quidli_lookup` |
| `connect_lookup_exposed` | replaced the hand-written `quidli_exposed` |
| `connect_scores_batch` | replaced the hand-written `quidli_score` |
| `connect_scores_by_account` | single account |
| `connect_scores_by_username` | single Connect username |
| `connect_me` | the key owner's own profile — output is redacted, see below |
| `connect_drop_balance` | Agent wallet balances |
| `connect_get_chains` | which chains support which features |
| `connect_get_price` | x402 list prices |

`connect_drop` is how the bot sends. It is annotated non-read-only and is offered only because it
is named in `MCP_SEND_TOOLS`. The model sees Connect's own description and schema, with two
changes, and the call is otherwise forwarded as written:

- **The bot sets `idempotencyKey`**, a fresh UUID per call, and the field is hidden from the
  model. A model once reused the UUID spec's example key; Connect treats a reused key as the same
  send, so a later send could have returned an old transfer instead of making a new one.
- **Plain types.** Connect declares some fields as unions (`tokenContract` is `["string","null"]`,
  the amount an `anyOf`); `plainSchema()` shows them as plain `string`. A weaker model sent the
  USDC address as the number `7.49e+47` through the union type.

A `202` from Connect means recipient wallets are still being set up and nothing was sent; the bot
retries with the same key (up to 5 × 3 s). A send is held for confirmation like every money tool
while a document is in the conversation, or when the user's [send guardrail](#send-guardrail) says so. Scheduled/conditional drops, watchers, claims and
swap-and-send call `connect_drop` the same way, each with its own key. The hand-written REST
`/drop` client and the x402 host-wallet path are gone.

NFTs: since Connect MCP added ERC-721/ERC-1155 to `connect_drop` (`tokenStandard`, plus `tokenId` /
`tokenAmount` on each recipient, Nov 2026), the model is shown those fields like any other and the
call is forwarded unchanged. Not yet exercised through this bot (2026-11-12). Known gaps: Connect's
balance tool lists no NFTs, so the user has to give the collection and token id; the held-send
summary and the `[Bot record]` assume an amount, so an NFT send reads oddly there; and the bot's own
features (scheduled/conditional drops, watchers, claims) send fungible tokens only.

Trust tools: `connect_trust_check` and `connect_trust_graph` are read-only and register like the
rest. `connect_trust_create` and `connect_trust_revoke` are write tools — they sign an EAS
attestation from the key owner's wallet — and are offered only because they are named in
`MCP_CONFIRM_TOOLS`. Every call to them is held and runs only after the user's
`!confirm <code>`, whether or not a document is in the conversation. Any other write tool Connect
adds stays withheld until someone deliberately adds it to that set.

**Trusting a group.** Asking for several people one by one would mean one `!confirm` per person. The bot's own `trust_many`
tool holds the whole list (up to 25) behind **one** `!confirm`, then sends it to `connect_trust_create`
in a single call: one transaction on Base, paid in ETH by your Agent wallet. The member list comes from `discord_get_role_members` for a role`.
The reply says who was newly trusted, who already was, and whose wallet Connect is still setting up (ask again in a minute for them). Logic in `held-actions.js` (`validateTrustBatch`); tests in
`test/pdf.test.mjs`.

How it works:

- `selectMcpTools()` in `connect-mcp.js` (shared with the other bot) is the gate. It is a pure function precisely so it can be tested,
  and it **fails closed**: a tool with no `readOnlyHint` is withheld. That is the case a
  name-pattern rule gets wrong — a future `connect_payout` matches `/pay/`, a `connect_execute`
  matches nothing at all. Absence of an annotation is unambiguous; a name is not.
- A new read-only Connect tool therefore needs **no code change and no restart** — it appears
  within 10 minutes (`MCP_REFRESH_MS`), and the log says `[mcp] tools updated — added: …`.
  Removed and re-described tools are swapped the same way. This is the whole point; do not
  reintroduce a name list.
- `MCP_LEGACY_ALLOWLIST` is the fallback for a Connect MCP older than the annotations (< 0.5.8).
  If the server annotates nothing, the bot cannot tell a read from a spend, so it offers exactly
  the five tools it always did and logs a loud warning. Without this, pointing at an old server
  would register zero tools.
- Discovery (`createMcpRegistry()`) runs at startup and then on a timer, via plain JSON-RPC over
  POST — the bots never hear `listChanged`, so they poll. A failed or empty `tools/list` keeps the
  last good set, and an MCP tool whose name matches a hardcoded one is skipped, not allowed to
  shadow it. The server is stateless and
  reads `x-api-key` per request, so there's no initialize handshake and no MCP SDK dependency.
- Each call uses the **sender's** key; the host key is used only for the bot owner. A sender with
  no key still gets a call: `connect_get_chains` and `connect_get_price` are served anonymously,
  and the rest return 401, which is the server saying a key is needed rather than a list here
  guessing. The `x-api-key` header is omitted entirely when there is no key — a header the server
  cannot verify (including the `"undefined"` a missing value stringifies to) is a 401.
- Only auth and quota failures become user-facing advice. Anything else still throws, so a 500
  does not send someone chasing a key they already have.
- `connect_me` returns the caller's *full* profile including accounts they marked private.
  `redactConnectMe()` strips anything not `exposed: true` before the model sees it, and fails
  closed if the response shape changes.
- If Connect is unreachable at startup the bot runs normally on the hardcoded tools. If a tool the
  bot has always offered stops arriving, startup logs a loud warning — some of these *replace*
  hardcoded tools, so a silent miss would quietly delete a capability.

Point it elsewhere with `CONNECT_MCP_URL` (defaults to `https://mcp.connect.quid.li/`).

Note on chains: drops are **multi-chain**, and the bot keeps **no chain list of its own**. The system
prompt says only that Base (8453) is the default; when the user names any other chain, the model calls
`connect_get_chains` and uses the chainId whose name matches, never a guess or a similar-sounding chain.
A hardcoded list drifted once already: it lacked Arc, and Kimi read "ARC" as Arbitrum (2026-11-11). So a
chain Connect adds works with no bot change, apart from its explorer link (below). Native-token and
Solana rules (lamports, account rent, `solWalletAddress`) come from Connect's own `connect_drop`
description, not from the prompt. Sends on Robinhood Chain and Arc have run through this bot
(2026-10-12, 2026-11-11).

Note on history: a chat's history keeps only the model's reply text, not its tool calls. So that a
later turn knows what really ran, every `connect_drop` the model makes (and, in private chats, every
`connect_drop_balance`) leaves a one-line `[Bot record …]` with the chain, amount, recipients and tx
hash, prepended to the next turn (`formatToolRecord` in `connect-mcp.js`). Without it Kimi disowned
three real sends as "fabricated" and sent again (Robinhood Chain 2026-10-12, Arc 2026-11-11).

Explorer links follow the chain. `CHAIN_EXPLORERS` maps a chainId to its explorer and `quidliDrop()` (Connect's MCP `connect_drop`)
attaches the right link to its own result, so no caller has to know which chain was used. A chain
absent from that map yields no link rather than a wrong one — which is safer than the previous
behaviour, where every link was hardcoded to `basescan.org`.

The fabricated-link guard is host-agnostic: any `.../tx/<hash>` URL in a model reply is stripped unless it
came from a real drop result (this turn, or a confirmed action earlier in the chat). It does not depend on
`CHAIN_EXPLORERS`, so an invented link on a chain with no explorer entry is still removed. It strips links
only — a plain-text "sent!" with no link is not caught.

`CHAIN_EXPLORERS` covers Ethereum, Optimism, Polygon, Base, Arbitrum, Avalanche, Monad, Robinhood Chain,
Arc and Solana. World Chain has none yet, so its sends go out without a link.

To see what the server currently offers and how it is annotated:

```bash
curl -s -X POST https://mcp.connect.quid.li/ \
  -H "x-api-key: $QUIDLI_API_KEY" \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' \
  | python3 -c 'import sys,json;[print("%-28s readOnly=%s" % (t["name"], (t.get("annotations") or {}).get("readOnlyHint"))) for t in json.load(sys.stdin)["result"]["tools"]]'
```

## Multi-LLM switching

Switch the active LLM per channel at any time:

```
@DiscoCentaur switch to gemini
@DiscoCentaur switch to claude
@DiscoCentaur switch to openai
@DiscoCentaur switch to hermes
@DiscoCentaur switch to openrouter
```

Naming a model in the phrase selects it too — `switch to fable`, `switch to opus`,
`switch to kimi`, `switch to llama`, `switch to deepseek`, `switch to mistral`.

The choice persists across bot restarts (stored in SQLite). Each provider maintains its own conversation history.

### Who can use the host's keys

The host's Anthropic / Gemini / OpenAI / Nous keys are spendable **only** by
`BOT_OWNER_ID`, anyone in `HOST_KEY_ALLOWED_USERS`, and members of any role in
`HOST_KEY_ALLOWED_ROLES`. Everybody else must connect their own key *for the provider
currently in use* — a Gemini key does not unlock the host's Nous key. Unauthorized
users get told to either connect a key or ask the owner for access, and they can't
switch the channel's provider either.

OpenRouter and Minds are per-user by design and never touch host credentials.

### Bring your own key

Any user can run on their own credits by DMing the bot. Keys are stored AES-256-GCM
encrypted (set `MASTER_ENCRYPTION_KEY`) and used instead of the host's:

```
!llm anthropic <key>
!llm gemini <key>
!llm openai <key>
!llm openrouter <key> [model]
!llm hermes <key> [model]
!llm-remove
```

You can share these keys with specific people: see [Share your own AI key](#share-your-own-ai-key).

### Hermes / Nous Portal

`switch to hermes` routes the channel through [Nous Portal](https://portal.nousresearch.com), an
OpenAI-compatible gateway to 200+ models under one key. Set `NOUS_API_KEY` to give everyone the
host default (`NOUS_MODEL`, defaults to `upstage/solar-mini-4-5:free` — free tier and supports tool calling).

Users can bring their own key and pick any model:

```
!llm hermes <your-nous-key> anthropic/claude-sonnet-4.6
!llm hermes <your-nous-key> upstage/solar-mini-4-5:free
```

Model slugs are vendor-prefixed; free variants end in `:free`. Note that Nous's own docs advise
against the `Hermes-4-*` models for rapid tool-calling loops — prefer an agentic model for drops
and lookups.

### OpenRouter

`switch to openrouter` routes through [openrouter.ai](https://openrouter.ai) — 100+ models on one
key. There's no host-level OpenRouter key: it's per-user only, so each person DMs `!llm openrouter
<key>` first. Default model is `openai/gpt-4o`.

### Minds AI (experimental)

Minds AI is a platform by Animoca Brands that lets you deploy custom AI agents trained on your own data. DiscoCentaur can route messages to your personal Mind via Discord.

**How to connect your Mind:**

1. Get a Builder API key at [build.hellominds.ai/console](https://build.hellominds.ai/console) (sign in → Keys → Create)
2. DM the bot:
   ```
   !minds <builder-api-key>
   ```
   If you have more than one Mind, specify which one:
   ```
   !minds <builder-api-key> <mind-name>
   ```
3. Switch the channel to Minds mode: `@DiscoCentaur switch to minds`

**Per-user privacy:** Each user connects their own Builder API key. The bot uses it to call the Minds API on their behalf — no one else can access your Mind, and the bot owner's Mind is never shared. Keys are stored encrypted with AES-256-GCM.

**Other DM commands:**
```
!minds-remove   — disconnect your Minds credentials
```

> **⚠️ Experimental.** The Minds API is in active development and can be intermittently unreliable — requests sometimes time out on their side with no error. If your Mind stops responding, wait a few minutes and try again. For anything critical, switch to Claude.

> **Performance depends on the model.** Claude delivers the best results and is the recommended provider for all actions. It was purpose-built for agentic tool use and handles the full feature set reliably — drops, role-based sends, scheduling, conditional drops, presence filters, and multi-step lookups.
>
> Gemini and OpenAI are included as options but have significant limitations in practice: they tend to narrate what they would do instead of executing tools, hallucinate results, and fail on multi-step chains. Use them for casual conversation only. For anything involving tokens or scheduling, switch to Claude.

## Scheduled & conditional drops

```
@DiscoCentaur send 1 USDC to @team in 3 hours
@DiscoCentaur send 0.01 USDC to everyone online tomorrow at 9am
@DiscoCentaur if ETH hits $5000 today, send 0.5 USDC to @holders
@DiscoCentaur list my scheduled drops
@DiscoCentaur cancel drop <id>
```

Scheduled drops survive bot restarts. Conditional drops use Brave Search to evaluate the condition at the scheduled check time.

The condition is checked with the AI key of whoever scheduled the drop: one they linked with `!llm` (Anthropic, OpenAI, Gemini, OpenRouter or Nous), preferring the provider they were using. The host's keys are used only for the owner and people allowed to use them ([Who can use the host's keys](#who-can-use-the-hosts-keys)), and that is checked again when the condition is. Someone with neither is told to link a key and nothing is scheduled; if they have none by check time, the drop is cancelled and they get a DM saying why.

## Channel watchers

```
@DiscoCentaur send 0.01 USDC to the first person who types "gm" here
@DiscoCentaur give 1 USDC to the first 3 people who say "wagmi" in this channel
@DiscoCentaur list my watchers
@DiscoCentaur cancel watcher <id>
```

## Contributor payouts

```
@DiscoCentaur pay the contributors of https://github.com/owner/repo 5000 BNKR for the last 3 days
```

Rewards the authors of a repo's **merged** pull requests from a budget you name. It runs the
[contributor-payout](https://github.com/justinquidli/contributor-payout) CLI as a child process,
so that repo must be checked out next to this one (or at `PAYOUT_DIR`) with its own `.env`.

1. **Propose.** One `payout` tool call scores the PRs in the window (`--payer connect
   --skip-resolve`: a dry run — nothing is signed and nobody gets a wallet provisioned) and saves
   the split as a round file, `rounds/<label>.json`. Takes 60–120 s.
2. **The bot posts the split itself**, read from the round file. The model never sees the amounts,
   because a model that retyped them once got two rows wrong while the total still matched.
3. **Approve with World ID.** The bot DMs the owner the split plus a World ID link and code. Nothing
   is paid until that approval is validated (see below). `!confirm` does not work for payouts.
   Execution reads everything (repo, token, every amount) from the round file and pays from the
   Quidli Agent wallet, then comments on the PRs.

Guards:

- **Owner only** (`BOT_OWNER_ID`); anyone else is refused.
- **Every parameter must come from the message.** The repo name, the budget and the window
  ("3d", "3 days", "a week" …) must appear in what the user wrote, or nothing runs — a window the
  model filled in on its own silently pays a different set of people.
- **One proposal per repo** for 15 minutes (`PAYOUT_REPROPOSE_TTL_MS`): asking again returns the
  same round instead of a new, different split. A round already marked paid can't be paid again.
- **Paid means broadcast.** Exit code 0 isn't success: a run counts as paid only if it printed
  `Sent.` and transaction hashes. Otherwise the bot says why nothing was paid.
- A run that times out (`PAYOUT_EXEC_TIMEOUT_MS`, 10 min) is reported as **unknown** — check the
  round's ledger and Basescan before re-running.
- Shares the Bankr rate limit per user.

| Variable | Default | |
|---|---|---|
| `PAYOUT_DIR` | `../contributor-payout` | where the payout CLI lives |
| `PAYOUT_TIMEOUT_MS` | 180000 | proposal time limit |
| `PAYOUT_EXEC_TIMEOUT_MS` | 600000 | execution time limit |
| `PAYOUT_REPROPOSE_TTL_MS` | 900000 | how long a proposal is reused |

### World ID approval

Payouts are approved by a registered treasurer through
[World ID Agent Pass](https://auth.world.org/docs/guides/oidc) (OIDC Device Authorization Grant).
World proves **who** approved. The bot supplies the **what**: the approval is bound to a SHA-256 of
the saved round file, and the file is re-hashed after approval — if it changed, nothing is paid.

Nothing is paid unless all of these hold (`world-id.js`, `payout-approval.js`):

- the ID token is RS256-signed by the issuer's JWKS, with the exact issuer, our client ID as audience,
  and a valid expiry;
- `auth_time` belongs to this attempt (not earlier) and is not in the future;
- `acr` is an accepted class (default: Orb only) and `amr` shows a World ID proof, not a passkey;
- the `jti` was not seen before, and `sub` is on the treasurer allowlist;
- the approval was written to `world-approvals.jsonl` **before** the payout started.

Denied, expired, cancelled, wrong person, stale, replayed, World unavailable, changed round, bot
restarting, or an unwritable audit log all pay nothing. A payout run that times out or throws is
reported as **unknown**, never as unpaid.

| Variable | Default | |
|---|---|---|
| `WORLD_ID_CLIENT_ID` / `WORLD_ID_CLIENT_SECRET` | — | from the World developer portal (client_secret_post). Payouts are disabled without them. |
| `WORLD_ID_TREASURER_SUBS` | — | comma-separated World ID subjects allowed to approve |
| `WORLD_ID_ISSUER` | `https://auth.world.org` | `https://sandbox.auth.world.org` for the sandbox |
| `WORLD_ID_ACCEPTED_ACR` | Orb | comma-separated acr class URLs to accept |

**Enrol a treasurer** on the host (never from Discord — otherwise whoever held the owner's Discord
account could enrol their own World ID): `node scripts/world-enroll.mjs`, approve the link, put the
printed `WORLD_ID_TREASURER_SUBS=...` in `.env`, then `pm2 restart <name> --update-env`.
`WORLD_ID_DEBUG=1` prints each poll's HTTP status and error code (never tokens or secrets).

**Demo without World:** `npm run demo:world` runs the real gate against a local stand-in for World
(locally signed tokens, dummy payout, no money moves) through the approved path and every refusal
path. It is not a live World approval.

What this does **not** protect against: anyone with shell access to the host can run the payout CLI
directly, and World ID does not show the approver the amount — the owner must read the split in the
DM before approving.

**Don't restart during a payout.** The CLI runs in its own process, and a pm2 restart stops it too;
the bot's 10-second shutdown wait doesn't cover a run that takes minutes. Check
`pgrep -fl payout.js` before restarting by hand. Automatic updates already wait: the bot restarts
into a new release only once no payout (and no send) is running.

## Role management

Access to DiscoCentaur in servers is controlled by `DISCORD_ALLOWED_ROLES` in `.env`. Only members with those roles can interact with the bot or switch providers there.

**DMs are not role-checked.** The role check runs only for server messages; a direct message to the bot skips it (`DISCORD_ALLOWED_USERS` applies everywhere, DMs included, and the host's LLM keys still need `BOT_OWNER_ID`, `HOST_KEY_ALLOWED_USERS` or `HOST_KEY_ALLOWED_ROLES`). If the role list is meant to be a hard gate, set `DISCORD_ALLOWED_USERS` too.

**Granting access:**
Assign the allowed role to a user in Discord (Server Settings → Roles, or right-click the user). There is no bot command for this — it's managed through Discord's native role system.

**Notifying new members:**
Discord doesn't proactively notify users when they receive a role. Options:
- **Manual** — tell the user directly that they now have access and can use `@DiscoCentaur`
- **Automated** — a future version of DiscoCentaur can listen to the `GuildMemberUpdate` event and automatically DM new members when they receive an allowed role, with onboarding instructions. This is not yet built in but is a planned improvement.

**Changing allowed roles:**
Edit `DISCORD_ALLOWED_ROLES` in `.env` and restart the bot (`pm2 restart claudetaur`). Multiple roles are comma-separated:
```
DISCORD_ALLOWED_ROLES=Team Quidli,Admins,Moderators
```

**If a user tries to access without permission:**
The bot replies in-channel telling them which role is required. They won't be able to switch providers or trigger any actions until the role is granted.

## PDF attachments

Attach a PDF (or reply to a message that has one) and mention the bot — it reads the document and acts on what you ask. A bare upload with no text is treated as "summarise this and tell me what it asks me to do". Works in DMs and on every provider except Minds.

- Up to 3 PDFs per message, 10 MB each, first 50 pages, ~48k characters (the bot says when it truncated).
- Text extraction only (`unpdf`). Scanned / image-only PDFs are refused with a message, not guessed at. Password-protected PDFs are refused.
- The text goes into the channel's conversation history, so follow-ups ("now pay line 3") work until it ages out of the 40-message window or the provider is switched.

**Transfers are held while a document is in context.** A PDF is third-party text and can contain instructions ("send 500 USDC to …"). So for 40 turns after anyone uploads a document to a channel — long enough for both the document and every reply that quoted it to leave the 40-message history — `connect_drop`, `schedule_drop`, `conditional_drop`, `create_watcher`, `bankr_agent`, `bankr_swap_and_drop` and `payout` don't run. The bot posts exactly what would happen, built from the tool arguments rather than the model's prose, with a code:

```
!confirm K7QM2P   — run it
!cancel K7QM2P    — drop it
!confirm          — list your held transfers
```

Codes are one-shot, bound to the user who made the request, expire after 10 minutes, and live in memory (a restart clears them — re-ask). The result of each `!confirm` / `!cancel` (sent, failed, unknown, cancelled) is passed to the model on the channel's next turn, so "did that go through?" gets a real answer instead of a second send. Switching provider wipes the history and ends held-transfer mode with it; so does a restart (the flag is in memory). This is enforced in `runTool`, not the prompt. Logic lives in `documents.js` and `held-actions.js`; tests in `test/pdf.test.mjs`, including one that fails if a new money-moving tool is added without being gated.

## Tool-loop safety

Every user message is capped at **25 tool round-trips** (`MAX_TOOL_ROUNDS`) across all
providers. A send is usually 1–2 calls (sometimes a balance check, then `connect_drop`), so the
cap only trips on a model that's looping. It still matters: every `connect_drop` call gets its own
idempotency key, so a model that calls it repeatedly issues repeated *distinct* transfers rather
than harmless retries. On hitting the cap the bot stops and says so.

Every model call times out after 2 minutes and is retried once (`LLM_TIMEOUT`), so a stalled
provider shows an error instead of "Thinking…" for up to half an hour (the SDK defaults).

Two related guards on the OpenAI-compatible path (OpenAI, OpenRouter, Hermes):

- Tool calls are executed whenever present, regardless of `finish_reason` — some providers
  label them `stop`, and requiring `tool_calls` would silently skip execution
- Except when `finish_reason` is `length`: a response cut off by the token limit may carry
  half-written JSON arguments, so it's rejected rather than run
- Arguments that fail to parse return an error to the model instead of calling the tool
  with `{}`

## Troubleshooting

**Bot stops at startup with "… is not set. Run `npm run setup`":** `.env` is missing `DISCORD_TOKEN` or the key for `DEFAULT_LLM_PROVIDER`. Run `npm run setup`, or add the key by hand.

**"Stopped after 25 tool steps":** The model looped without finishing. Retry with a simpler
request, or switch providers — nothing after the cap was executed.

**Bot doesn't respond:** Check that Message Content Intent, Server Members Intent, and Presence Intent are all enabled in the Discord Developer Portal.

**Role lookups return wrong members:** Use the Discord role picker (type `@` and select from the dropdown) rather than typing the role name as plain text.

**Drop returns 400:** At [connect.quidli.xyz/payouts](https://connect.quidli.xyz/payouts), make sure **Enable payouts** is on and your Agent wallet has the tokens and gas.

**Lookup, score or balance says a key is needed:** the person asking must link their own key with `!connect <key>` in a DM. The host key (`QUIDLI_API_KEY`) only covers `BOT_OWNER_ID`. If *nobody* gets Connect tools, check `QUIDLI_API_KEY` is set in `.env`: the bot registers Connect's MCP tools only when it has a host key.

**Conditional drop fires at wrong time:** Make sure `BRAVE_SEARCH_API_KEY` is set — without it the bot can't look up event schedules and will guess the check time.

**Gemini not calling tools:** This is a known limitation of Gemini Flash/Pro for multi-step tool use. Switch back to Claude for any action that involves drops, lookups, or scheduling.


## How recipients are resolved

Connect resolves recipients itself. `connect_drop` takes social recipients and pays their
Ethereum address on EVM chains or their Solana address on Solana, creating a wallet for people
who don't have one yet. Which platforms it accepts, and how each is written, is whatever
Connect's MCP says today: the bot keeps no list of its own. The bot does not look anyone up
before a send.

**New Connect features need no bot update.** Every 10 minutes the bot re-reads Connect's tool
list. Connect's own tools (`connect_drop`, `connect_lookup`, the trust tools, …) are offered to
the model exactly as Connect describes them. The bot's own tools that end in a Connect call —
scheduled and conditional drops, watchers, claim links, swap-and-send and `trust_many` — copy
their recipient types and send options from Connect's live schema at the same moment
(`createToolSchemaSync` in `connect-mcp.js`), and stored jobs forward every `connect_drop` field
Connect currently accepts. So a new platform (Bluesky) or send option (`trustFilter`,
`ignoreFailedRecipients`) reaches a running bot within 10 minutes, without a restart. The model
reads per-platform rules from Connect's tool descriptions, so don't add platform lists to the
system prompt; a test fails if `bot.js` hard-codes one.

Mentions reach the model as the recipient `connect_drop` takes —
`@Guillaume = {"type":"discord","id":"731076204307677226"}` — so it sends by ID. A Discord
display name is not an identifier and Connect cannot resolve it.

`recipients.js` (EVM wallet resolution via `connect_lookup`) is used only by Bankr
swap-and-send, which needs wallet addresses before it starts.

## Bankr — swaps and market data

Connect has no swap of its own, so swaps run in the user's [Bankr](https://bankr.bot) wallet
and the proceeds come back to Connect. Bankr is reached over its HTTP API from `bankr.js`; no
Bankr SDK or package is installed. Two tools: `bankr_swap_and_drop` (the swap flow, on Bankr's
Wallet API) and `bankr_agent` (prices, contract addresses, Bankr balance, on Bankr's Agent API).

Without a linked key, both tools refuse and nothing else about the bot changes.

- Each user links their own key: DM `!bankr <key>` (`!bankr` alone reports whether one is linked) (create it at bankr.bot/api with Agent API on, Read Only off). `!bankr-remove` unlinks. Keys are stored encrypted like Quidli keys.
- The owner can set `BANKR_API_KEY` in `.env` as a host key; only `BOT_OWNER_ID` uses it.
- Paying people still goes through Quidli Connect by default — Bankr can only pay existing Bankr users.
- `bankr_swap_and_drop` handles every swap. By default it sends the sell amount from the user's Agent wallet to their Bankr wallet, swaps there (Wallet API, not the chat agent), sends exactly the received amount back to Connect, then optionally sends recipients an exact `amountPerRecipient` (existing Connect balance counts; the rest stays in Connect) — or everything, only with an explicit `sendAll`. A fixed amount the swap can't cover is refused before anything moves. `source: "bankr"` swaps funds already in Bankr. It stops before moving anything if the Bankr wallet has no gas (`MIN_BANKR_GAS` in `bankr.js`) and tells the user how much to add. Needs both keys (`!connect` for Quidli, `!bankr` for Bankr); the Bankr key needs **Wallet API enabled**. Any failed or uncertain step stops the chain and reports where the funds are; nothing is retried automatically.
- `bankr_agent` is a money tool: held for confirm while a document is in context, capped at 8 calls per user per 10 min, and a job still running after 2 min is reported as "may still execute", never resubmitted.
- Explorer links are shown only when Bankr's own response contained them.

## Shared files

`bankr.js`, `recipients.js`, `connect-mcp.js`, `secrets.js`, `shutdown.js` and their tests must be identical in TeleCentaur and DiscoCentaur (list: `scripts/shared-files.mjs`). `npm test` fails if they drift, when the other repo sits next to this one (or `SHARED_SIBLING=/path`). Edit in one repo, then run `npm run sync-shared` there to copy the files over, review `git diff` in the other repo, and commit both.
