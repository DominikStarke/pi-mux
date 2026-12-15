# pi-mux

pi-mux is a communication layer for pi: it lets multiple pi instances discover
each other, take on declared roles (orchestrator, worker, translator, …), and
delegate tasks by message. Everything is file-based and dependency-free — a
registry per project, one small server, and YAML agent definitions.

## Quick start

**1. Install** — add the `src` folder to pi's extension list in
`~/.pi/agent/settings.json` (Node ≥ 22.6 required; pi runs the server directly):

```json
{ "extensions": ["/home/you/projects/pi-mux/src"] }
```

**2. Start agent A** (terminal 1) — the first agent also boots the shared
server (port 9417, override via `MUX_PORT`):

```bash
cd ~/projects/myproject
MUX_NAME=alpha pi
```

**3. Start agent B** (terminal 2) — same folder means same project space:

```bash
cd ~/projects/myproject
MUX_NAME=beta pi
```

**4. Exchange messages** — inside any pi session, just ask:

```
you:      send beta a message saying hello
alpha:    (sends via the message tool)
beta:     reply arrives automatically as a new message — it even steers a
          running turn
/mux      shows your identity + connected peers (same space only)
```

**5. (Optional) Declarative roles** — give agents tools, prompts, channels
and parent/child links via a YAML definition:

```yaml
# agents/worker.yaml
Name: worker
parent: orchestrator
rooms:              # optional — auto-join channels at startup;
  - r3-verify       # membership: .mux/rooms/r3-verify.json;
                    # message target "#r3-verify" fans out to all members
skills:             # optional — extra skills for this agent (additive);
  - web-research    # resolved: def dir → <def>/skills/<name> → .pi/skills/
prompts:            # optional — extra prompt templates (additive, → /-commands);
  - review          # resolved: def dir → <def>/prompts/<name> → .pi/prompts/
mcp:                # optional — MCP servers for this agent (configs in .mux/mcp.yaml);
  - jira            # registered per-session via pi.registerMcpServer
tools:
  - read
  - bash
  - edit
  - message
prompt: |
  # Role: worker
  You implement tasks from the orchestrator and report results.
```

Start it with:

```bash
MUX_AGENT=worker.yaml pi    # search: .mux/agents/ → $MUX_AGENT_DIR / repo agents/
```

See [Agent definitions](#flow) below for all fields.

## Running pi in the container

A ready-made test container lives in `docker/` — the extension sources are
live-mounted, so host edits show up inside without a rebuild:

```bash
cd docker
docker compose build                           # once — and after Dockerfile changes
docker compose up -d                           # (up would build automatically if the image is missing)
docker compose exec agent bash                 # interactive shell inside the container
```

Note: `src/` source changes need NO rebuild — they are live-mounted. Only
Dockerfile/compose changes do.


Inside the container pi loads `/opt/src/index.ts` automatically — same behaviour
as the host install, with two twists:

```bash
# agents live in /workspace (mounted from docker/workspace)
cd /workspace
MUX_NAME=alpha pi                              # first agent boots the shared server (:9417)
MUX_NAME=beta pi                               # second agent joins the same space

# host changed src/ sources? pick them up without restart:
/reload
```

The `pi-home` volume persists sessions across container restarts; several
containers in the same workspace share one server per `MUX_PORT`.

## Components

| File | Purpose |
|---|---|
| `index.ts` | Extension entry point: `session_start` → register session, boot server, start receiving |
| `message.ts` | Client: `message` tool, SSE receiving, `ensureServer`, room expansion, context inlining (typebox-free → testable standalone) |
| `server.ts` | Communication server (Node built-ins only; `node server.ts` runs directly) |
| `agent-def.ts` | Minimal YAML parser for agent definitions (no dependencies, standalone testable) |
| `status.ts` | Status presence in `<cwd>/.mux/status.json` (idle/busy + short task line) |
| `handoffs.ts` | Handoff notes per task in `<cwd>/.mux/handoffs/<task>.md` (pure fs/path functions) |
| `tools/web.ts` | Web tools (originally from the old swarm archive): `web_fetch` (Jina Reader, no key) + `web_search` (Brave, only with `BRAVE_API_KEY`) — for the planned researcher agent |
| `secrets.ts` | Loads `~/.pi/agent/mux.env` (KEY=VALUE) into `process.env`; the real environment always wins |
| `test/test-message.mjs` | Standalone smoke test (repo-root `test/`): `node test/test-message.mjs` (Node ≥ 23.6); eigener Test-Server; Port via `MUX_TEST_PORT` |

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
   only — via `/mux-continue` → `ctx.switchSession`). If the name is unknown, the
   agent is created fresh (new UUID, new session). Recognizing an agent from
   foreign state (e.g. pi's transcript directory) is deliberately not done —
   agents come into existence only through the registry. `pi.setSessionName(MUX_NAME)`
   remains purely as a convenience (name in pi's status line/resume picker), but
   it is NOT a resume mechanism.
6. **Agent definitions** (`MUX_AGENT=<file>.yaml`): configure tools, prompt,
   model, and thinking level declaratively. Resolution: absolute path → otherwise
   search paths for relative names: `.mux/agents/<name>` (project-local, `.yaml`
   suffix optional) → global: `$MUX_AGENT_DIR/<name>` (if set) or else
   `<repo>/agents/<name>` — the single consolidated home for all agent defs
   (orchestrator/agent1..4/translator/web_research + the helper/mydev/reviewer
   examples). The project always wins. Fields: `Name:`
   (default for MUX_NAME), `parent:` (family channel: the agent talks only to its
   parent and its own children — siblings/strangers are blocked; without `parent`
   unrestricted within the space), `tools:` (unknown/nonexistent names are
   ignored), `rooms:` (room names — the agent auto-joins each one at session
   start; see [Rooms](#rooms)), `skills:` (extra skill paths/names contributed
   via `resources_discover`; additive, see Features), `prompts:` (prompt-template
   dirs contributed as `/`-commands; additive, mirrors skills), `mcp:` (MCP
   server names; configs in `.mux/mcp.yaml`, registered per agent via
   `registerMcpServer`), `prompt: |` (full system
   prompt replacement),
   `model: provider/modelId`, `thinking: off|minimal|low|…|max`. Unknown fields
   are ignored. Minimal examples: `agents/` (helper/mydev/reviewer).

## Features (Phases A–C)

### Delivery v1 — at-least-once with Outbox, Ack, Redelivery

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
  `delivered: []` + `queued: true` means “target offline, parked (delivered on
  reconnect)”; the `message` tool reports this to the model instead of pretending
  delivery. 404 remains 404 for targets never seen since server start AND
  without outbox history.

### Priority — the `urgent` parameter

- `urgent` omitted or `true` (default): deliver NOW — the recipient receives it
  as a steer mid-run; idle recipients start a turn immediately. This is the
  historical behaviour; the wire format is backwards compatible (the field is
  only transmitted when explicitly `false`).
- `urgent: false`: “when you are free” — the recipient injects it as a
  `followUp` (behind the running turn) instead of steering mid-run.

### Context references — `context` parameter

The `message` tool accepts `context: string[]` with references as `"path"` or
`"path:start-end"` (lines inclusive, relative to the sender's project root,
no `..`/absolute escapes). The server transports the field transparently (also
through the outbox); the **recipient** inlines the excerpts at receive time
(from the recipient's cwd and the CURRENT files — line numbers may have moved,
the snapshot timestamp in the block header makes that evident):

- bounded inlining: max **40 lines AND ~4 KB per reference**; with a line range
  exactly that slice, otherwise the file head
- overall cap: **3 references** inlined fully, further ones stay as visible
  reference lines (`[context] ref (not embedded: <reason>)`)
- embedded as a block in front of the reply note:
  `── src/server.ts:63-70 (snapshot 12:34:56) ──`

Example: `message {target: "agent2", message: "fix the parser",
context: ["src/agent-def.ts:63-70", "docs/spec-phase-b.md"]}`.

### Status presence — `.mux/status.json`

Best-effort presence per project: `<cwd>/.mux/status.json` holds one entry
per agent (`uuid, pid, space, parent, startedAt, state: idle|busy, since,
task, taskSince`). Lifecycle automates `state` (idle at session start, busy
during an agent run, idle after; entry removed at shutdown); the `set_status`
tool sets/clears the short `task` line manually. `list_agents` enriches its
output with state, task and age. Every agent writes only its own key
(read-merge-write, atomic) — last-write-wins windows are tolerated on purpose.

### Rooms

Channels for group messages, membership declared in agent definitions:

```yaml
# agents/worker.yaml
Name: worker
rooms:
  - r3-verify
```

- **Auto-join**: at session start the agent joins every room in its `rooms:`
  list — membership lands in `<cwd>/.mux/rooms/<name>.json` =
  `{"members": ["agent1", …]}` (append + dedup, atomic, membership is
  DURABLE: no auto-remove at shutdown; remove manually if needed).
- **Sending**: target `#r3-verify` expands LOCALLY in the `message` tool
  (client-side expansion — the server stays stateless): the sender's own name
  is removed, then `POST /msg` carries `targets: [member-names…]` + `room`.
  Unknown/empty room → error `unknown room #name`.
- **Fanout**: the server resolves EVERY target through the usual
  resolveTarget pipeline (space + family filters apply), fans out under ONE
  message id, parks offline members in the outbox (delivery v1 for free), and
  the frame carries the `room` field. The recipient renders it as
  `✉ #r3-verify` instead of `✉ <sender>`.

### Skills

Specialized instructions + supporting files, contributed per agent via
`resources_discover` (additive beside user/project skills):

```yaml
# agents/web_research.yaml
Name: web_research
skills:
  - web-research    # → agents/skills/web-research/ (SKILL.md + assets)
```

A skill is a directory with a `SKILL.md` (frontmatter `name`/`description` +
instructions, optional scripts/references/assets). pi advertises name+description
in the system prompt and loads the full instructions only when a task matches.
Resolution: absolute → relative to the def → def-local `skills/` dir →
`.pi/skills/` fallback; missing refs are skipped silently.

### Prompts

Reusable `/`-commands (prompt templates), contributed per agent via
`resources_discover` (`promptPaths`, additive beside user/project templates):

```yaml
# agents/reviewer.yaml
Name: reviewer
prompts:
  - review          # → agents/prompts/review/ (each .md becomes a /-command)
```

A template is a Markdown file with frontmatter (`description`, optional
`argument-hint`); its filename becomes the command (`/review`, with args like
`/review concurrency`). Resolution mirrors skills: absolute → relative to the
def → def-local `prompts/` dir → `.pi/prompts/` fallback. Templates are pure
prompt sugar — no executable behavior.

### MCP servers

Per-agent MCP servers, declared by name in the agent def:

```yaml
# agents/researcher.yaml
Name: researcher
mcp:
  - jira
```

Server configs live in the per-machine companion **`<cwd>/.mux/mcp.yaml`**
(gitignored — it may hold secrets in `env`/`headers`), parsed by a small
dependency-less YAML parser (no nesting needed in the agent def itself):

```yaml
mcpServers:
  jira:
    url: https://mcp.example.com/jira
  filesystem:
    command: npx
    args: ["-y", "@modelcontextprotocol/server-filesystem", "."]
```

At session start the extension registers each named server for **that agent's
session** via `pi.registerMcpServer` — unlike pi's own `mcp.json` (global to all
sessions in scope), this is per-agent. A missing file or name is skipped silently.

### Handoffs

Task handover notes (convention + small tools): Markdown per task under
`<cwd>/.mux/handoffs/<task>.md` with a front-matter block (task, from, ts,
next, open points) and an optional `## Context` section (B3-style references,
stored verbatim). Tools: `save_handoff` {task, summary, next?, context?[]},
`load_handoff` {task}, `list_handoffs`. Full convention and template:
[docs/spec-handoffs.md](docs/spec-handoffs.md).

### Tool overview

| Tool | Purpose |
|---|---|
| `message` | Send to an agent (name/uuid prefix) or `#room` (room broadcast); options: `urgent`, `context` |
| `list_agents` | Connected peers in your space (+ status presence: state, task, age) |
| `set_status` | Set/clear your short status line in `.mux/status.json` |
| `save_handoff` | Write a handoff note (summary, next steps, context references) |
| `load_handoff` | Read the handoff note for a task |
| `list_handoffs` | List existing handoff notes (task, from, timestamp) |
| `web_fetch` | Fetch a URL as readable text (Jina Reader, no key needed) |
| `web_search` | Web search (Brave; registers only with `BRAVE_API_KEY`) |
| `telegram_send` | Send a message to the configured Telegram chat (needs `TELEGRAM_BOT_TOKEN`+`TELEGRAM_CHAT_ID`; see [telegram setup](../docs/telegram-setup.md)) |

## Secrets

Keys that tools need (e.g. `BRAVE_API_KEY` for `web_search`, `TELEGRAM_BOT_TOKEN`+`TELEGRAM_CHAT_ID` for `telegram_send`) belong in
**`~/.pi/agent/mux.env`** — one line per entry (`KEY=value`, `chmod 600`).
The extension loads the file itself at startup; real environment variables always
win (CI/CLI special cases). No shell export needed; other programs cannot see the
key. If the file or the key is missing, the affected tool simply does not register
(`web_fetch` works regardless). For the Telegram bot setup (BotFather → token → chat id), see [docs/telegram-setup.md](../docs/telegram-setup.md).

## Server routes

- `GET /healthz` — liveness
- `GET /sessions` — connected sessions (incl. `space`, `parent` if provided)
- `POST /msg {from,to,text,space,parent,urgent?,context?,targets?,room?}` — delivery
  (404 = target unknown, 409 = ambiguous target;
  offline known targets are parked in the outbox → `{ok, id, delivered: [],
  queued: true}`; `targets[]` = pre-expanded fanout from a `#room` send — one
  message id for all members, space/family filters apply per target)
- `POST /ack {uuid, ids[]}` — confirm ingested message ids; removes them from
  the target's outbox (`{ok, removed: n}`; unknown ids are a silent no-op)
- `GET /events?uuid=&name=&pid=&space=&parent=` — SSE stream (on
  (re)connect the outbox is redelivered first: same ids, `queued: true`)

Server env overrides: `MUX_PORT` (default 9417), `MUX_OUTBOX_MAX`
(default 50 entries per target), `MUX_OUTBOX_TTL_SEC` (default 600).

**Space isolation:** clients derive their space UID deterministically from the full
absolute path of their working directory (`computeSpaceId`, e.g. `sp-3f9a2c1d0e`) and
pass it when connecting and sending. A space client only sees and talks to sessions
of its own space — two agents with the same name in two projects do not collide.
Legacy clients without a space remain globally visible (migration window); the UID is
a routing attribute, NOT a security attribute (derivable from cwd).

**Family channel (`parent`):** if an agent declares a parent (via agent def), its
visibility/messaging scope is limited to parent + own children (up/down);
siblings and strangers are blocked, even with `all`. Pairs without a `parent`
declaration behave as before. Applies within the respective space. Same here: an
organizational attribute, not a security boundary.
