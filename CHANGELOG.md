# Changelog

Notable changes to this project (pi-mux + swarm_ctl). Format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

Older history (swarm-v1 era, German) lived in the removed archive.

## [Unreleased]
### Added — Orchestrator template seeding
- `<repo>/agents/orchestrator.yaml` is now treated as a **template**: on
  `session_start` a canonical `MUX_AGENT=orchestrator` / `orchestrator.yaml`
  copies it
  byte-identically to `<cwd>/.mux/agents/orchestrator.yaml` **once**, so the
  workspace can adapt its own orchestrator definition. Existing local files are
  never overwritten, `<cwd>/agents/orchestrator.yaml` still blocks the seeding,
  and any error falls back silently to the global definition (`session_start`
  never fails). See `docs/spec-define-agent.md`.

### Added — Telegram group unbind (offboarding)
- `telegram_group_unbind` removes a workspace's group binding: the registry
  claim is **disabled** (reason `unbound`) plus a disabled tombstone in
  `.mux/telegram-disabled-chats.json`, so no other workspace can take the chat
  over. The legacy binding stays disabled (no silent fallback) and the workspace
  returns to group onboarding.


### Changed — Telegram group confirm checks membership, not admin rights
- `telegram_group_confirm` verifies that the bot is a **member** of the group
  (any `getChatMember` status except `left`/`kicked`); admin rights are no
  longer required. API errors and an empty status stay fail-closed. The group
  health signal follows the same rule (`bot-not-member`).
- Receiving every message still needs Telegram privacy mode off (or the bot as
  admin) — a separate group setting, not part of the confirmation.


### Fixed — Telegram offboarding lock survives registry rebuilds
- Disabled chats are now persisted as workspace tombstones
  (`.mux/telegram-disabled-chats.json`, `{ chats: [{ chatId, reason }] }`).
  Deleting a binding file alone was NOT a safe offboarding lock: a stale
  `TELEGRAM_CHAT_ID`/allowlist env value re-allowed the old chat. `syncWorkspaceClaims`
  mirrors every tombstone as a disabled claim on every session start, outbound
  checks the tombstone before any owner/allowlist check, and invalid entries are
  ignored safely (no throw, never lifts a lock).
- Router defense-in-depth: `pollRoutedUpdates` checks the disabled lists of all
  registered workspaces right after the chat id is known and BEFORE `/start`
  disambiguation / normal routing, so a registry rebuild cannot re-deliver an
  old chat until the next claim sync.

### Added — Telegram workspace groups (shared router)
- **One shared router per bot token** (`src/telegram/router.ts`): a global
  registry (`src/telegram/registry.ts`) maps `chat_id` → workspace; unknown,
  ambiguous or disabled chats are denied by default. Token hashes only are
  global, raw tokens stay in the workspace file.
- **Group binding** (`src/telegram/group.ts`): `startgroup` deep link
  (`?startgroup=<token>&admin=…`, chat message + QR), `/start@<bot> <token>`
  disambiguation via the hash index, `telegram_group_confirm` (proposal, chat
  id, space, bot admin rights). After confirmation only the group is used —
  the legacy global chat is disabled inbound and outbound, with no
  `TELEGRAM_CHAT_ID` fallback and no retry against the global chat.
- **Ownership**: single global router lock (a live legacy workspace poller is
  refused with a migration diagnosis); `MUX_TG_MODE=legacy-poller` remains as a
  rollback. Offset takeover from the legacy holder (M1), otherwise fail-closed
  with an explicit `TELEGRAM_OFFSET_MIGRATION=skip-backlog|replay` decision.
- Reload health check for the group binding (no silent legacy fallback).
- Spec: [docs/spec-telegram-groups.md](docs/spec-telegram-groups.md).

### Added — pi-mux communication core
- Agent registry per project (`<cwd>/.mux/session.json`), auto-resume by
  `MUX_NAME` — the registry is the ONLY resume source.
- Shared local server (port 9417, `MUX_PORT` override): `/msg`, `/sessions`,
  `/events` (SSE), `/ack` — spawned idempotently by the first agent.
- `message` tool + `/mux` command; incoming messages injected immediately
  (mid-run steering via pi's native queue, `triggerTurn: true`).
- Declarative agent definitions (`MUX_AGENT=<def>.yaml`): `Name`, `parent`,
  `tools`, `prompt`, `model`, `thinking`. Search path: `<cwd>/agents/` →
  `.mux/agents/` → `$MUX_AGENT_DIR` / repo `agents/` (single consolidated home).
- **`define_agent` tool** (`src/message/define-agent.ts`, spec
  [docs/spec-define-agent.md](docs/spec-define-agent.md)): writes
  `<cwd>/agents/<name>.yaml` deterministically (fixed field order, atomic,
  idempotent — same input ⇒ same bytes) and returns the shell-quoted start
  command `cd <cwd> && MUX_AGENT=<name>.yaml pi`. It never starts an agent —
  the user runs the command himself. Activated only via
  `agents/orchestrator.yaml`.
- Standard agent defs in `agents/`: orchestrator, agent1..4, translator,
  web_research.

### Added — isolation & presence
- **Space isolation**: deterministic space UID from the full absolute cwd
  path (`computeSpaceId`); agents only see/talk within their own space;
  legacy clients remain globally visible (migration window).
- **Family channel** (`parent` in agent def): an agent reaches only its
  parent and its own children; siblings/strangers blocked (incl. `all`).
- **Status presence** (`<cwd>/.mux/status.json`): automatic idle/busy
  via agent_start/end, manual `task` line via new `set_status` tool,
  surfaced in `list_agents` (state, task, age).
- `list_agents` tool: connected peers in the same space (+ status).

### Added — delivery hardening (Phase A)
- **Outbox + redelivery**: messages to offline targets are parked per target
  UUID (max 50, TTL 600 s, `MUX_OUTBOX_MAX`/`MUX_OUTBOX_TTL_SEC` overrides)
  and re-delivered on reconnect with the SAME msg id (`queued: true`).
- **Ack protocol** (`POST /ack`): clients confirm processing; queued copies
  are removed. Delivery semantics: at-least-once.
- **Client dedup**: seen-msg-id ring buffer (200) — redeliveries never
  double-inject. Reply note documents idempotency expectation.
- Honest send responses: “delivered” vs. “queued (offline)”.

### Added — telegram send tool
- `telegram_send {text}`: posts to the configured Telegram chat
  (`TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID` in `~/.pi/agent/mux.env`).
  Registers only when both are present (graceful, like `web_search`);
  the token is never logged/returned. List the tool in an agent def to
  enable it for that agent.

### Added — MCP servers in agent defs
- Agent defs accept an `mcp:` list of server names; configs live in the
  per-machine companion `<cwd>/.mux/mcp.yaml` (gitignored, may hold secrets),
  parsed by a small dependency-less YAML parser.
  The extension registers each named server for that agent's session via
  `pi.registerMcpServer` — per-agent, unlike pi's global mcp.json. Missing
  file/name is skipped silently.

### Added — prompts (templates) in agent defs
- Agent defs accept a `prompts:` list (names or paths). Each agent contributes
  its prompt-template dirs at startup via `resources_discover` (`promptPaths`,
  additive beside `skillPaths`). Resolution mirrors skills: absolute → relative
  to the def → def-local `prompts/` dir → `.pi/prompts/` fallback.

### Added — skills in agent defs
- Agent defs accept a `skills:` list (names, relative or absolute paths).
  Each agent contributes its skills at startup via pi's `resources_discover`
  hook (additive — on top of global/project skills). Resolution: absolute →
  relative to the def file → def-local `skills/` dir → `.pi/skills/` fallback;
  missing refs are skipped silently.

### Added — rooms (channels) & handoffs (Phase C)
- **Rooms**: agent defs accept `rooms:` lists; agents auto-join the listed
  rooms at startup (`<cwd>/.mux/rooms/<name>.json`, durable membership).
  Messages to `#room` expand client-side (sender resolves members, strips
  self) and fan out through the standard target pipeline under ONE msg id —
  offline members ride the outbox (at-least-once for free). Renderer shows
  `✉ #room`.
- **Handoffs**: `save_handoff`/`load_handoff`/`list_handoffs` tools persist
  structured handovers (`<cwd>/.mux/handoffs/<task>.md`) incl. B3 context
  refs; conventions in `docs/spec-handoffs.md`.

### Added — context references in messages (B3)
- `message` tool accepts `context: ["path", "path:start-end", …]`; the
  RECEIVER inlines bounded excerpts (max 40 lines / ~4 KB per ref, max 3
  fully embedded) with snapshot timestamps before the reply note. Path
  validation: relative-only, no `..` escape. Unresolvable refs stay
  visible with reason. Transport is transparent through server + outbox
  (redelivery keeps the field).

### Added — priority & secrets & web
- **Priority parameter**: `message ... urgent:false` delivers as follow-up
  (“when free”) instead of steering mid-run; default stays immediate
  (wire-compatible: only explicit `false` changes framing).
- **Secrets**: `~/.pi/agent/mux.env` (KEY=VALUE, chmod 600) loaded by the
  extension at startup; real environment always wins.
- **Web tools** (`src/tools/web.ts`): `web_fetch` (Jina Reader, no key) and
  `web_search` (Brave, requires `BRAVE_API_KEY`). Key is read LIVE at
  registration time.

### Changed
- Agent-def folders consolidated: `src/agents/` examples moved into the repo
  `agents/` (single home); the resolver's built-in `src/agents/` step is gone —
  search is now `.mux/agents/` (project) → `$MUX_AGENT_DIR` / repo `agents/`.
- Agent-def search dropped cwd-relative resolution (two-step: project-local
  then global), later extended by repo fallback `agents/`.
- Full repository translated German → English (20 files, commit bb103be).

### Fixed
- `BRAVE_API_KEY` frozen at module import (before the mux.env loader ran) —
  agents without the key in their shell env never got `web_search`
  (commit a84e1a2).
- Ambiguous exact-name targets now return 409 with candidates instead of
  silent first-wins delivery.
- `web_search` registration is live-read, not constant-captured.
- Repo-fallback test derived its expected path from `import.meta.url`
  (false failure in foreign checkouts).

### Removed
- Audit log (`messages.jsonl`) — operational overhead without demand.
- Pending-queue delivery path (replaced by native immediate steering).
