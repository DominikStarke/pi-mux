# Spec: telegram_send tool

Let an agent notify the user (Dominik) via a Telegram bot. Outbound only
(send); a reply-from-Telegram path would need a poller/webhook and is out of
scope. Per-agent like the web tools: registered only when configured, and
filtered through the agent def's `tools:` list.

## Config (secrets, ~/.pi/agent/mux.env)

Setup walkthrough: [docs/telegram-setup.md](telegram-setup.md).
```
TELEGRAM_BOT_TOKEN=<bot token from @BotFather>
TELEGRAM_CHAT_ID=<target chat id>
```
- Loaded by the existing secrets loader (`secrets.ts → mux.env`) into
  `process.env` BEFORE tool registration (same pattern as `BRAVE_API_KEY`).
- The token is a secret: never logged, never returned to the model.

## Tool (src/telegram.ts)
- `registerTelegramTools(pi, Type)` — registered ONCE at extension load
  (factory), NOT per session_start (same as the other tools; duplicate
  registration on /reload would be wrong).
- **Gate**: registers only if BOTH `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`
  are present in the environment at registration time (graceful — without
  config the tool simply does not exist, like `web_search`).
- Values are read LIVE at registration (not frozen as module constants) — the
  BRAVE_API_KEY lesson: the mux.env loader may populate them after import.
- Input: `{ text: string }`.
- `sendTelegramMessage(token, chatId, text)` — exported core, fetch-mockable,
  never throws: POST JSON `{chat_id, text}` to
  `https://api.telegram.org/bot<token>/sendMessage`, 10s timeout. Success →
  `{ok:true, result.message_id}`; API error → `{ok:false, error: status+description}`.
- **Token redaction** (hardened beyond spec): error paths redact the token —
  Telegram/network error messages could contain the URL (token in path) →
  split/join redaction. The token never appears in any returned string.

## Wiring (src/index.ts)
`registerTelegramTools(pi, Type)` called after `registerWebTools(pi)`, once at
extension load. `telegram.ts` stays typebox-free (Type passed in via DI) →
standalone testable.

## Enabling an agent
List the tool in the agent def:
```yaml
Name: orchestrator
tools:
  - message
  - telegram_send
```
`applyAgentDef` filters to listed tools, so only agents that name it get it.

## Ownership
- src/telegram.ts (tool + sendTelegramMessage core)
- src/index.ts (one registration line)
- test/test-message.mjs (TELEGRAM section at the end)

## Tests (8 checks)
- Gate: not registered without token / without chat-id / registered only when both
- Call form: exact URL + body `{chat_id, text}`
- API error surfaces description; no token leak in error
- Network error redacts the token
- execute success → message_id in details
- execute failure → content without token

## Known limitation
Tools register at extension load (factory), not per session_start — so a NEW
tool requires a full pi restart (or /new) to appear, not just /reload. Same for
all tools; a "register at session_start" redesign is a separate future item.

## Status: ✅ IMPLEMENTIERT & VERIFIZIERT
(agent1, eb87c1a) merged. Host + Container 206/206 PASS. Live-verified:
sendMessage reached the configured chat.
