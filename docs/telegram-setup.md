# Setting up the Telegram bot

The `telegram_send` tool lets an agent notify you (the user) via a Telegram
bot. One-time setup, then enable the tool per agent.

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
Add both to `~/.pi/agent/mux.env` (the pi-mux secrets file, `chmod 600`):
```
TELEGRAM_BOT_TOKEN=123456789:AAH...
TELEGRAM_CHAT_ID=433008781
```
The extension's secrets loader picks them up at session start. The token is a
secret — the tool redacts it from any error output and never returns it to the
model.

## 4. Enable the tool for an agent
List it in the agent definition's `tools:` — only agents that name it get it:
```yaml
Name: orchestrator
tools:
  - message
  - telegram_send
```

## 5. Start the agent
`MUX_AGENT=orchestrator.yaml pi` — the tool registers at extension load.

> **Note:** tools register at extension load (factory), not per `/reload`.
> After adding `telegram_send` to a def, start the agent fresh (or `/new`) —
> a plain `/reload` will not surface the new tool.

## Verify
Ask the agent to send a Telegram message, or check the bot delivered it. The
tool reports `{ok, message_id}` in its result details on success.
