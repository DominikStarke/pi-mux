# pi-mux architecture (implementation notes)

Internal design — for contributors / anyone debugging. End-user guide: the
[README](../README.md).

## Components

| File | Purpose |
|---|---|
| `index.ts` | Extension entry point: `session_start` → register session, boot server, start receiving |
| `message.ts` | Kompatibilitäts-Barrel: re-exportiert die öffentliche Client-API unverändert (Phase-1-Modularisierung) |
| `message/*.ts` | Client-Implementation: `config` (Port/Node-Bin), `session` (Registry/Identität), `rooms`, `server-boot` (ensureServer), `client` (HTTP), `receive` (SSE/Ingest), `format`, `context` (B3-Inlining), `tools` (Tool/Command-Registration) — typebox-free → standalone testbar |
| `server.ts` | Communication server (Node built-ins only; `node server.ts` runs directly) |
| `agent-def.ts` | Minimal YAML parser for agent definitions (no dependencies, standalone testable; quoted scalars top-level + list items roundtrip) and `resolveAgentDefPath` (`<cwd>/agents` → `.mux/agents` → global) |
| `status.ts` | Status presence in `<cwd>/.mux/status.json` (idle/busy + short task line) |
| `context-usage.ts` | Kontextauslastung-Helper (reine Funktionen): `readContextUsage(ctx)` liest pi's `ctx.getContextUsage()` (Validierung, keine Eigen-Schätzung), `isStaleUsage` (>15 min), `formatContextUsage(meta, stale?)` → `[ctx …]`-Anzeige für list_agents — ältere Werte bleiben als letzter bekannter Wert mit `· stale` (`CONTEXT_USAGE_STALE_MARKER`) sichtbar; wirft nie |
| `handoffs.ts` | Handoff notes per task in `<cwd>/.mux/handoffs/<task>.md` (pure fs/path functions) |
| `message/define-agent.ts` | `define_agent`: deterministischster Schreiber für `<cwd>/agents/<name>.yaml` (feste Feldreihenfolge, atomar, idempotent) + Shell-quotierter Startbefehl; startet NIE einen Agenten (Spec `docs/spec-define-agent.md`) |
| `tools/web.ts` | Web tools: `web_fetch` (Jina Reader, no key) + `web_search` (Brave, only with `BRAVE_API_KEY`) |
| `tools/telegram.ts` | Telegram tools: `telegram_send`, `telegram_invite_link`, `telegram_pairing_start`, `telegram_pairing_confirm` (registrieren ab `TELEGRAM_BOT_TOKEN`; First-Chat-Fix: send/invite melden Konfigurationsfehler beim Call, ohne Ziel-Chat konfiguriert) |
| `telegram/registry.ts` | Globale Workspace-Registry (`~/.mux/telegram/`): Workspaces, Chat-Claims (chat_id→Workspace, Kollision⇒ambivalent⇒deny), Token-Hash-Index (nur sha256), zentraler Offset + explizite Migrationsentscheidung, Router-State |
| `telegram/group.ts` | Workspace-Gruppe: Start-Group-Token (reuse/pending/lock), Confirm-Gates (pending/chatId/Space/Admin), Gruppen-Bindung, Claim-Spiegelung aus Workspace-Dateien |
| `telegram/router.ts` | Shared Router (ein Consumer pro Token): chat_id-Routing mit default-deny, `/start`-Disambiguierung (startTokens=Gruppe, pairTokens=privates Pairing), `my_chat_member` nur Health, zentraler Offset, Reload-Health |
| `telegram/*.ts` | Telegram-Ingress: `shared` (Pure-Helpers: Redaction, Allowlist, Replies, Pairing, Workspace-Status, Change-Registry), `api` (tgApi/getMe geteilt), `lock` (atomare Ownership-Locks), `poller` (getUpdates-Core), `runtime` (ensurePoller + Standalone-Loop), `autopair` (Workspace-Auto-Pairing + State), `chat` (Auto-Pairing als aufklappbare Chat-Nachricht), `ingress` (Server-Handler für `POST /ingress/telegram`), `integration` (Session-Schritte: Server→Poller→Auto-Pairing, State zurückgegeben) |
| `secrets.ts` | Loads `~/.pi/agent/mux.env` (KEY=VALUE) into `process.env`; the real environment always wins |
| `test/test-message.mjs` | Standalone smoke test (repo-root `test/`): `node test/test-message.mjs` (Node ≥ 23.6); own test server; port via `MUX_TEST_PORT` |
| `test/test-define-agent.mjs` | Standalone-Tests für `define_agent`: Byte-Determinismus, Idempotenz, Listenreihenfolge, Namens-/Thinking-Validierung, Quote-Roundtrip, Prompt-Block, Suchpräzedenz, Startbefehl, Orchestrator-Freigabe |
| `test/test-context-usage.mjs`, `test/test-telegram-integration.mjs` | Standalone-Tests für die Kontextauslastung und die Poller-Integration (injizierter Starter, keine Locks/Children) |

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
8. **Telegram-Ingress (opt-in)**: nach bestätigtem Serveraufruf startet
   `runTelegramSessionSteps()` (`telegram/integration.ts`) in der Reihenfolge
   Server → Poller → Auto-Pairing. Der Poller läuft nur mit `TELEGRAM_POLL=1`,
   sonst komplett still; Fehler werden als Warning gemeldet (Token redigiert)
   und lassen den Session-Start nie kippen. Das Workspace-Auto-Pairing
   (`telegram/autopair.ts`) zeigt auf dem elternlosen `TELEGRAM_ROUTE_TO`-Ziel
   (Default orchestrator, Opt-out `TELEGRAM_AUTO_PAIR=0`) eine aufklappbare
   **Chat-Nachricht** (`telegram/chat.ts`, eigener Renderer, kein Widget —
   pi-1.10 schneidet Widget-Arrays bei 10 Zeilen ab) mit Pairing-Link/QR/Ablauf;
   collapsed kurz, expanded voller QR ohne Limit; Modell-Content tokenfrei
   (`triggerTurn:false`); Anzeige bei JEDEM session_start (reload/new bewusst
   erneut, keine Dedup-Bedingung);
   bei Bestätigung wird der Workspace-Status additiv geschrieben
   (`.mux/telegram-workspace.json`). Das alte truncated Widget wird bei jedem
   Start gecleart (`clearTelegramWidget`), es gibt keinen Widget-Listener mehr.
   Zustellungen laufen durch `POST /ingress/telegram` und die üblichen
   space+family-Filter (siehe [docs/telegram-setup.md](telegram-setup.md)).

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
