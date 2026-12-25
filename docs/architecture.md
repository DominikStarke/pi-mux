# pi-mux architecture (implementation notes)

Internal design — for contributors / anyone debugging. End-user guide: the
[README](../README.md).

## Components

| File | Purpose |
|---|---|
| `index.ts` | Extension entry point: `session_start` → register session, boot server, start receiving |
| `message.ts` | Compatibility barrel: re-exports the public client API unchanged (phase-1 modularisation) |
| `message/*.ts` | Client implementation: `config` (port/node bin), `session` (registry/identity), `rooms`, `server-boot` (ensureServer), `client` (HTTP), `receive` (SSE/ingest), `format`, `context` (B3 inlining), `tools` (tool/command registration) — typebox-free → standalone testable |
| `server.ts` | Communication server (Node built-ins only; `node server.ts` runs directly) |
| `agent-def.ts` | Minimal YAML parser for agent definitions (no dependencies, standalone testable; quoted scalars top-level + list items roundtrip), `resolveAgentDefPath` (`<cwd>/agents` → `.mux/agents` → global) and `seedLocalOrchestratorDef` (copies the global orchestrator template into `<cwd>/.mux/agents/` once, never overwrites) |
| `status.ts` | Status presence in `<cwd>/.mux/status.json` (idle/busy + short task line) |
| `context-usage.ts` | Context usage helpers (pure functions): `readContextUsage(ctx)` reads pi's `ctx.getContextUsage()` (validation, no own estimation), `isStaleUsage` (>15 min), `formatContextUsage(meta, stale?)` → the `[ctx …]` display for list_agents — older values stay visible as the last known value with `· stale` (`CONTEXT_USAGE_STALE_MARKER`); never throws |
| `handoffs.ts` | Handoff notes per task in `<cwd>/.mux/handoffs/<task>.md` (pure fs/path functions) |
| `message/define-agent.ts` | `define_agent`: deterministic writer for `<cwd>/agents/<name>.yaml` (fixed field order, atomic, idempotent) + shell-quoted start command; never starts an agent (spec `docs/spec-define-agent.md`) |
| `tools/web.ts` | Web tools: `web_fetch` (Jina Reader, no key) + `web_search` (Brave, only with `BRAVE_API_KEY`) |
| `tools/telegram.ts` | Telegram tools: `telegram_send`, `telegram_invite_link`, `telegram_pairing_start`, `telegram_pairing_confirm`, `telegram_group_confirm`, `telegram_group_unbind` (register from `TELEGRAM_BOT_TOKEN` on; first-chat fix: send/invite report a configuration error at call time when no target chat is configured) |
| `telegram/registry.ts` | Global workspace registry (`~/.mux/telegram/<token-hash>/`): workspaces, chat claims (chat_id→workspace, collision⇒ambiguous⇒deny), token hash index (sha256 only), central offset + explicit migration decision, router state |
| `telegram/group.ts` | Workspace group: start-group token (reuse/pending/lock), confirm gates (pending/chatId/space/membership), group binding, unbind + disabled tombstones, claim mirroring from the workspace files |
| `telegram/router.ts` | Shared router (one consumer per token): chat_id routing with default-deny, `/start` disambiguation (startTokens=group, pairTokens=private pairing), `my_chat_member` health only, central offset, reload health |
| `telegram/*.ts` | Telegram ingress: `shared` (pure helpers: redaction, allowlist, replies, pairing, workspace state, change registry), `api` (shared tgApi/getMe), `lock` (atomic ownership locks), `poller` (getUpdates core), `runtime` (ensurePoller + standalone loop), `autopair` (workspace auto pairing + state), `group`/`registry`/`router` (workspace groups), `chat` (auto pairing as an expandable chat message), `ingress` (server handler for `POST /ingress/telegram`), `integration` (session steps: server→poller→pairing, state returned) |
| `secrets.ts` | Loads `~/.pi/agent/mux.env` (KEY=VALUE) into `process.env`; the real environment always wins |
| `test/test-message.mjs` | Standalone smoke test (repo-root `test/`): `node test/test-message.mjs` (Node ≥ 23.6); own test server; port via `MUX_TEST_PORT` |
| `test/test-define-agent.mjs` | Standalone tests for `define_agent`: byte determinism, idempotency, list order, name/thinking validation, quoting roundtrip, prompt block, search precedence, start command, orchestrator-only release |
| `test/test-agent-def-seed.mjs` | Standalone tests for template seeding: copy + local resolution, never overwriting, `<cwd>/agents` blocking, scope limits, byte-identical copy, missing template, idempotency, `$MUX_AGENT_DIR` |
| `test/test-context-usage.mjs`, `test/test-telegram-integration.mjs` | Standalone tests for context usage and the poller integration (injected starter, no locks/children) |

## Flow

1. **Session start** (lifecycle hook `session_start`): the agent is registered/updated
   in the registry `<cwd>/.mux/session.json` (fresh UUID per pi process; map
   `{agents: {<name>: …}}` — multiple agents per directory).
2. **Server**: idempotent via `GET /healthz` — if nobody is listening,
   `node server.ts` is started detached (log: `<cwd>/.mux/server.log`).
   Port: default `9417`, override via env `MUX_PORT`. Multiple sessions in the
   workspace share one server; `session_shutdown` stops only its own receiving,
   never the server.
3. **Receiving**: SSE connection (`GET /events`) per session; incoming messages
   are injected via `pi.sendMessage` (active run → steer, idle → new run).
4. **Sending**: tool `message` (`target` = name, unique UUID prefix, `#room` for
   a room broadcast) → `POST /msg`. Additionally: `/mux` shows your
   own identity + connected peers.
5. **Auto-resume**: `.mux/session.json` is the ONLY resume source. If pi is
   started with `MUX_NAME=<name>` and the name is recorded in the registry, the
   `sessionFile` stored there is loaded (`session_start`, reason `startup`, TUI
   only — an internal, just-in-time registered command (`mux-continue`, NOT a
   user-facing slash command, never in autocomplete) hands off to `ctx.switchSession`). If the name is unknown, the
   agent is created fresh (new UUID, new session). Recognizing an agent from
   foreign state (e.g. pi's transcript directory) is deliberately not done —
   agents come into existence only through the registry. `pi.setSessionName(MUX_NAME)`
   remains purely as a convenience (name in pi's status line/resume picker), but
   it is NOT a resume mechanism.
6. **Agent definitions** (`MUX_AGENT=<file>.yaml`): configure tools, prompt,
   model, and thinking level declaratively. Resolution: absolute path → otherwise
   search paths for relative names: `<cwd>/agents/<name>` (project defs — what
   `define_agent` writes) → `.mux/agents/<name>` (project-local/runtime) →
   global: `$MUX_AGENT_DIR/<name>` (if set) or else `<repo>/agents/<name>`.
   The closest level wins. Fields: `Name:`, `parent:`,
   `tools:`, `rooms:`, `skills:`, `prompts:`, `mcp:`, `prompt: |`, `model:`,
   `thinking:`. Unknown fields are ignored; quoted scalars (top level and list
   items) are unquoted again, so the writer roundtrips exactly.

   **Template seeding** (before the resolution, `seedLocalOrchestratorDef`):
   `<repo>/agents/orchestrator.yaml` is a template. When `MUX_AGENT` is exactly
   the canonical spelling `orchestrator` or `orchestrator.yaml` (no trimming, no
   other case, no directory part, no absolute path — the target file is always
   the canonical one, so anything else would be a file the resolver never looks
   for) and neither `<cwd>/agents/orchestrator.yaml` nor
   `<cwd>/.mux/agents/orchestrator.yaml` exists, the global template is copied
   byte-identically to `<cwd>/.mux/agents/orchestrator.yaml` — once, never
   overwriting, no-clobber atomic (temp file + `link(2)`, exclusive copy as a
   fallback). Afterwards `.mux/agents` wins over the global fallback, so the
   workspace can adapt its own orchestrator prompt. Any error is silent and the
   global definition is used as before; `session_start` never fails because of
   it. Other names, absolute paths and paths with directories are never seeded.
   One `ctx.ui.notify(..., "info")` per actual copy.
7. **Agent creation** (`define_agent`, `message/define-agent.ts`):
   `"create an agent for X"` → the orchestrator calls the tool with the YAML
   fields → the tool writes `<cwd>/agents/<name>.yaml` **deterministically**
   (fixed field order `Name,parent,model,thinking,tools,rooms,skills,prompts,mcp,prompt`,
   list order preserved, LF, 2-space indent, no timestamps, atomic temp+rename,
   idempotent — same input ⇒ same bytes) → and returns relative path, name and
   the shell-quoted start command `cd <cwd> && MUX_AGENT=<name>.yaml pi`.
   The tool **never starts an agent**; the agent prints the command and says the
   user has to run it himself (never "already running"). Validation is narrow:
   only the name (no `/`, no `..`, `[A-Za-z0-9._-]`, max 64) and `thinking`
   (`THINKING_LEVELS`); other references are deliberately not environment-checked.
   Registration is unconditional — activated only where `tools:` lists it
   (`agents/orchestrator.yaml`); worker defs are unchanged. Details:
   [docs/spec-define-agent.md](spec-define-agent.md).
8. **Telegram ingress (opt-in)**: after the confirmed server call
   `runTelegramSessionSteps()` (`telegram/integration.ts`) runs in the order
   server → router → group → private auto pairing. The poller only runs with
   `TELEGRAM_POLL=1`, otherwise completely silent; errors are reported as a
   warning (token redacted) and never fail the session start. The workspace auto
   pairing (`telegram/autopair.ts`) shows an expandable **chat message**
   (`telegram/chat.ts`, own renderer, no widget — pi 1.10 cuts widget arrays at 10
   lines) with pairing link/QR/expiry on the parent-less `TELEGRAM_ROUTE_TO`
   target (default orchestrator, opt-out `TELEGRAM_AUTO_PAIR=0`); collapsed short,
   expanded full QR without a limit; token-free model content
   (`triggerTurn:false`); displayed on EVERY session start (reload/new re-show it
   deliberately, no dedup condition); group mode is the default, so the private
   pairing is suppressed (rollback `TELEGRAM_GROUP_MODE=0`). On confirmation the
   workspace state is written additively (`.mux/telegram-workspace.json`); the old
   truncated widget is cleared on every start (`clearTelegramWidget`), there is no
   widget listener anymore. Delivery runs through `POST /ingress/telegram` and the
   usual space+family filters (see [docs/telegram-setup.md](telegram-setup.md)).

## Delivery — at-least-once with Outbox, Ack, Redelivery

The server parks messages for offline targets instead of dropping them:

- **Outbox** per target UUID: max 50 entries per target, TTL 600 s
  (override via env `MUX_OUTBOX_MAX` / `MUX_OUTBOX_TTL_SEC`). A target that is
  offline (or whose connection write fails) gets the message queued.
- **Redelivery**: on every SSE (re)connect the unexpired outbox is delivered
  first — with the SAME message id and `queued: true` in the frame.
- **Ack**: the client confirms ingested ids via `POST /ack {uuid, ids[]}`;
  confirmed ids leave the outbox (unknown ids are a silent no-op).
- **at-least-once + dedup**: because redelivery reuses ids, clients keep a
  seen-id ring buffer and ignore duplicates — but a duplicate CAN arrive, so
  react idempotently when in doubt.
- **Honest answers**: `POST /msg` replies `{ok, id, delivered[], queued}` —
  `delivered: []` + `queued: true` means "target offline, parked (delivered on
  reconnect)"; the `message` tool reports this to the model instead of pretending
  delivery. 404 remains 404 for targets never seen since server start AND
  without outbox history.

## Status presence — `.mux/status.json`

Best-effort presence per project: `<cwd>/.mux/status.json` holds one entry
per agent (`uuid, pid, space, parent, startedAt, state: idle|busy, since`).
Lifecycle automates `state` (idle at session start, busy during an agent run,
idle after; entry removed at shutdown). `list_agents` enriches its output with
state and age. Every agent writes only its own key
(read-merge-write, atomic) — last-write-wins windows are tolerated on purpose.

## Server routes

- `GET /healthz` — liveness
- `GET /sessions` — connected sessions (incl. `space`, `parent` if provided)
- `POST /msg {from,to,text,space,parent,urgent?,context?,targets?,room?}` — delivery
  (404 = target unknown, 409 = ambiguous target; offline known targets are
  parked in the outbox → `{ok, id, delivered: [], queued: true}`; `targets[]` =
  pre-expanded fanout from a `#room` send — one message id for all members,
  space/family filters apply per target)
- `POST /ack {uuid, ids[]}` — confirm ingested message ids; removes them from
  the target's outbox (`{ok, removed: n}`; unknown ids are a silent no-op)
- `GET /events?uuid=&name=&pid=&space=&parent=` — SSE stream (on
  (re)connect the outbox is redelivered first: same ids, `queued: true`)

Server env overrides: `MUX_PORT` (default 9417), `MUX_OUTBOX_MAX`
(default 50 entries per target), `MUX_OUTBOX_TTL_SEC` (default 600).

## Space isolation

Clients derive their space UID deterministically from the full absolute path of
their working directory (`computeSpaceId`, e.g. `sp-3f9a2c1d0e`) and pass it when
connecting and sending. A space client only sees and talks to sessions of its own
space — two agents with the same name in two projects do not collide. Legacy
clients without a space remain globally visible (migration window); the UID is a
routing attribute, NOT a security attribute (derivable from cwd).

## Family channel (`parent`)

If an agent declares a parent (via agent def), its visibility/messaging scope is
limited to parent + own children (up/down); siblings and strangers are blocked,
even with `all`. Pairs without a `parent` declaration behave as before. Applies
within the respective space. Same here: an organizational attribute, not a
security boundary.

## Rooms (internal mechanics)

Membership declared in agent defs (`rooms:`), auto-joined at session start into
`<cwd>/.mux/rooms/<name>.json` = `{"members": [...]}` (append + dedup, atomic,
DURABLE — no auto-remove at shutdown). Sending to `#room` expands LOCALLY in the
`message` tool (server stays stateless): sender removed, then `POST /msg`
carries `targets: [...]` + `room`. The server resolves every target through the
usual pipeline (space + family filters), fans out under ONE message id, parks
offline members in the outbox. Recipient renders `✉ #room`.
