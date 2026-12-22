# Spec: Telegram tools + inbound bridge (MVP phase 1)

> **Update (workspace groups):** normal operation is no longer a poller per
> workspace but **one shared router per bot token** with a global registry and
> chat_id→workspace routing. Group binding, legacy policy and offset migration are
> documented in [spec-telegram-groups.md](spec-telegram-groups.md); the private
> pairing flow below stays valid (the router disambiguates `/start <token>`
> through the global hash index).

Agents can write to the user through a Telegram bot (outbound) and receive their
messages (inbound via polling), reply with reply context, share invite links of
existing chats and pair new private chats via a deep link. Discord is NOT part of
this scope.

## Architecture — two layers, one delivery path

- **Tool layer** (`src/tools/telegram.ts`, extension process): `telegram_send`
  (existing, extended), `telegram_invite_link`, `telegram_pairing_start`,
  `telegram_pairing_confirm`. Registration: from `TELEGRAM_BOT_TOKEN` on
  (graceful, like web_search). First-chat fix: the pairing tools register with the
  token alone; send/invite report a configuration error at call time when no
  target chat is configured (instead of disappearing at registration).
- **Poller layer** (`src/telegram/runtime.ts` = ownership/start,
  `src/telegram/poller.ts` = poll core, separate detached process):
  `getUpdates` long polling, offset persistence, allowlist/pairing checks,
  delivery via `POST /ingress/telegram` to the running mux server.
- **Server layer** (`src/server.ts` + `src/telegram/ingress.ts`): the ingress
  route feeds external messages DIRECTLY into the existing delivery pipeline
  (resolveTarget with space + family filter, offline → outbox, dedup via the
  deterministic id `tg-<update_id>` + the client seen ring).

### Why the poller is its own process (ownership)

`ensureServer()` uses a GLOBAL host/port (default 9417) and adopts an already
healthy server — the server is therefore NOT reliably per workspace. The poller
lives standalone:

- **Local lock** `<cwd>/.mux/telegram-poller.lock` (atomic, O_EXCL): one poller
  per workspace; competing starters lose clearly. (Legacy mode only.)
- **Global lock** `$HOME/.mux/telegram/<token-hash>.lock`: one consumer per bot
  token. If a live foreign poller (another workspace) holds it, the start is
  refused with an explicit diagnosis — silent competition around getUpdates is
  excluded. Cross-machine collisions remain a documented limitation.
- The child process takes over ownership by handoff and checks it before every
  refresh; losing ownership ⇒ exit.

`ensurePoller(cwd, opts)` is exported but only wired in the central index
integration (opt-in `TELEGRAM_POLL=1`).

## Config (secrets, ~/.pi/agent/mux.env)

```
TELEGRAM_BOT_TOKEN=<bot token>          # required (tools + poller)
TELEGRAM_CHAT_ID=<default chat id>      # optional — default target (first-chat fix)
TELEGRAM_ALLOWED_CHATS=<id1,id2,...>    # optional, additional chats
TELEGRAM_ROUTE_TO=orchestrator          # ingress/auto-pairing target (default orchestrator)
TELEGRAM_POLL=1                         # opt-in for the poller
TELEGRAM_AUTO_PAIR=0                    # opt-out of the workspace auto pairing (default on)
TELEGRAM_POLL_INTERVAL_MS               # (reserved)
```
Allowlist rule: only EXPLICITLY configured ids (env + confirmed pairing chats in
`.mux/telegram-allowlist.json`) — never automatically the most recently active
chat.

## Flows

- **Inbound**: `getUpdates?offset=<nextOffset>`; dedup guard
  `update_id < nextOffset ⇒ skip`; covered: `message`, `edited_message`,
  `channel_post`, `edited_channel_post`. Allowed chats → a frame with context
  text (`[Telegram] chat … · message … · from … · channel post`) + structured
  metadata (`telegram:{chat_id, message_id, sender, is_channel_post,
  reply_to_message_id}`) to ingress. `nextOffset = uid+1` is persisted only after
  a successful ingress (failure ⇒ redelivery with the same id).
- **Pairing** (narrow exception BEFORE the allowlist): `telegram_pairing_start`
  creates a random short-lived token (TTL 10 min, `.mux/telegram-pairing.json`);
  the poller treats a formally valid `/start <token>` with a valid entry as
  pairing for EVERY chat — even when the chat is already allowlisted
  (confirmation stays mandatory: confirmPairing/workspace binding; confirmed
  chats are not silently re-paired). The poller consumes the token only AFTER a
  successful ingress (retry-safe). Allowlisted chats with an invalid/missing token
  stay normal messages; unknown chats without a valid token are dropped.
  Confirmation stays mandatory: `telegram_pairing_confirm(chat_id)`.
- **Replies**: shared mapping `.mux/telegram-replies.json`, key
  `chat_id:message_id` (a Telegram message_id is only unique per chat; no guessing
  about global ids). `telegram_send` with `reply_to_message_id` requires an
  explicit allowlisted `chat_id` (a group binding makes the target unambiguous).
- **Invite links**: `telegram_invite_link` calls `createChatInviteLink` for
  existing chats (the bot must be admin with the right permissions) — on demand
  only.

## Security

- The token/pairing token is never printed in a log/return string
  (`redactSecret`, tested for the send/poller/invite paths).
- The family filter applies to external messages (target with `parent` ⇒ 403,
  never silent); ingress is loopback-only and validates the payload (400 on
  missing fields).
- External content stays recognisable as external messages (`from: "telegram"`).

## Workspace auto pairing

After a successful poller start (`runTelegramSessionSteps` in
`telegram/integration.ts`, order server → poller → auto pairing) the parent-less
`TELEGRAM_ROUTE_TO` target (default orchestrator) shows an expandable
**chat message** (`telegram/chat.ts`, own renderer; NO widget — pi 1.10 cuts
widget arrays at 10 lines, renderers are not sliced):

- collapsed: pairing link + the resolved key hint from the global
  `app.tools.expand` binding (default **Ctrl+O**, user keybindings respected via
  `opts.keyHint` — expanding is a keypress, not a click/enter);
  expanded: the full pairing link + QR + expiry without a 10-line limit in the
  chat history.
- The model content is a short token-free hint; link/QR/token live only in the
  renderer details/UI (they never reach the LLM context); sent with
  `triggerTurn:false` (starts no turn).
- `telegram/autopair.ts`: a valid open token is reused; a pending proposal is
  never overwritten; expired tokens may be recreated; a short-lived workspace lock
  (O_EXCL) prevents competing links.
- Confirmation (`telegram_pairing_confirm`) writes the workspace state
  `.mux/telegram-workspace.json` (space/chatId/confirmedAt) ADDITIVELY (allowlist/
  manual chats stay untouched). Pending/confirm produce no duplicate QR message.
  `TELEGRAM_CHAT_ID` alone does NOT count as a pairing.
- Displayed on EVERY session start: `/reload` AND `/new` deliberately show the
  message again (no dedup condition); exactly one message per start
  (`triggerTurn:false`).
- Conditions: `TELEGRAM_POLL=1`, `TELEGRAM_AUTO_PAIR≠0`, the target name matches,
  no parent, no confirmed workspace chat. Errors never fail session_start
  (warning, token redacted). The manual `telegram_pairing_start` remains usable
  for additional chats (unchanged).
- No widget listener anymore: the poller is its own process and cannot inform the
  pi process directly — the confirm path runs without a listener through the
  pairing flow itself. The old truncated widget is cleared on every start via
  `clearTelegramWidget` (no leak/stale widget).

## Ownership / files

- `src/telegram/shared.ts` — pure helpers (allowlist/replies/pairing/redaction/
  frame text/workspace state/change registry), shared by tool + poller.
- `src/telegram/api.ts` — tgApi/getMe (one implementation, shared).
- `src/telegram/lock.ts` — lock primitive (O_EXCL, ownership refresh).
- `src/telegram/poller.ts` — poll core (`pollTelegramUpdates`, offset semantics,
  ingress POST), deliberately small.
- `src/telegram/runtime.ts` — `ensurePoller`, lock ownership/handoff, standalone
  start (`node src/telegram/runtime.ts`).
- `src/telegram/autopair.ts` — workspace auto pairing (token reuse/pending/
  expiry, workspace lock, widget state for the chat message build).
- `src/telegram/chat.ts` — auto pairing as an expandable chat message (renderer
  data, display on every session start, triggerTurn:false).
- `src/telegram/ingress.ts` — ingress handler factory (DI: conns/resolveTarget/…).
- `src/telegram/integration.ts` — `startTelegramPoller` +
  `runTelegramSessionSteps` (server→poller→auto pairing; state returned, no
  widget/listener).
- `src/server.ts` — only the route + wiring of the ingress factory.
- `src/tools/telegram.ts` — tools (gate: token alone; send/invite with a
  configuration error at call time).
- Tests: `test/test-telegram.mjs` (core), `test/test-telegram-tools.mjs` (tools),
  `test/test-telegram-autopair.mjs` (auto pairing).

## Known limitations

- Polling only (getUpdates/webhooks are mutually exclusive); webhooks later.
- One consumer per token on a machine; cross-machine is not covered.
- Tools register at extension load — new tools require a pi restart.