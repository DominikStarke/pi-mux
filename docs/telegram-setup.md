# Setting up the Telegram bot

pi-mux kann dir über einen Telegram-Bot schreiben und deine Nachrichten empfangen
(Polling), antworten (Reply-Context), Invite-Links bestehender Chats teilen und
neue private Chats per Deep-Link koppeln. One-time setup, dann Tools pro Agent
freischalten.

## 1. Create the bot (@BotFather)
1. Open **@BotFather** in Telegram (the official bot manager).
2. Send `/newbot`.
3. Pick a display name (e.g. "swarm notifications").
4. Pick a username — must end in `bot` (e.g. `your_swarm_bot`).
5. BotFather replies with the **bot token** — looks like
   `123456789:AAH...`. **Keep it secret** (it controls your bot).

## 2. Find your chat id
1. Open your new bot (`t.me/your_swarm_bot`) and send it any message (e.g. "hi").
2. Fetch the id:
   ```bash
   curl -s "https://api.telegram.org/bot<TOKEN>/getUpdates" \
     | python3 -c "import json,sys; print(json.load(sys.stdin)['result'][0]['message']['chat']['id'])"
   ```
   → a number (e.g. `433008781`). That is your **chat id**.

## 3. Store the credentials
Add to `~/.pi/agent/mux.env` (the pi-mux secrets file, `chmod 600`):
```
TELEGRAM_BOT_TOKEN=123456789:AAH...
TELEGRAM_CHAT_ID=433008781
```
The extension's secrets loader picks them up at session start. The token is a
secret — all tools/poller redact it from any error output and never return it.

Optional:
```
TELEGRAM_ALLOWED_CHATS=-100123,433008781   # additional allowed chats (comma separated)
TELEGRAM_ROUTE_TO=orchestrator             # inbound target agent (default: orchestrator)
TELEGRAM_POLL=1                            # opt-in for the inbound poller
```
Allowlist rule: only EXPLICITLY configured ids (env + confirmed pairing chats in
`<cwd>/.mux/telegram-allowlist.json`) — never automatically the last active chat.

## 4. Enable the tools for an agent
List them in the agent definition's `tools:` — only agents that name them get them:
```yaml
Name: orchestrator
tools:
  - message
  - telegram_send
  - telegram_invite_link
  - telegram_pairing_start
  - telegram_pairing_confirm
```

## 5. Start the agent
`MUX_AGENT=orchestrator.yaml pi` — the tools register at extension load.
The inbound poller starts separately (`ensurePoller`, opt-in via `TELEGRAM_POLL=1`);
until it is wired into the extension lifecycle, set the env and restart the agent.

> **One poller per token:** the poller holds a local lock per workspace and a
> global lock per bot token. If another workspace already polls the same token,
> the start refuses with an explicit diagnostic — stop the other workspace or use
> a separate token. (getUpdates and webhooks are mutually exclusive; polling is
> the only mode for now.)

## Inbound replies & pairing
- Incoming messages arrive at the routed agent (default `orchestrator`) as
  `[Telegram] chat … · message … · von …` with structured metadata; the agent
  replies with `telegram_send` (optionally `chat_id` + `reply_to_message_id`;
  `reply_to_message_id` requires an explicit allowlisted `chat_id` — message ids
  are only unique per chat).
- **New private chats**: a bot cannot open a chat with a user who never started
  it. Use `telegram_pairing_start` → send the shown deep link
  (`https://t.me/<bot>?start=<token>`, valid ~10 min) to the user; after they
  start the bot, confirm with `telegram_pairing_confirm(<chat_id>)`.
- **Existing groups/channels**: to invite the bot to a group, the group owner
  uses the bot invite link `https://t.me/botinvite/<bot_username>` (separate from
  `?startgroup`/`?startchannel` group/channel links). The bot must be admin with
  invite rights to share invite links of an existing chat (`telegram_invite_link`,
  on demand only).

> **Note:** tools register at extension load (factory), not per `/reload`.
> After adding tools to a def, start the agent fresh (or `/new`) —
> a plain `/reload` will not surface the new tools.

## Verify
Ask the agent to send a Telegram message, or check the bot delivered it. The
tool reports `{ok, message_id}` in its result details on success.
