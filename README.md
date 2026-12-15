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
rooms:              # optional — auto-join channels at startup
  - r3-verify
skills:             # optional — extra skills for this agent (additive)
  - web-research
prompts:            # optional — extra prompt templates (additive, → /-commands)
  - review
mcp:                # optional — MCP servers for this agent
  - jira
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

Inside the container pi loads `/opt/src/index.ts` automatically — agents live in
`/workspace` (mounted from `docker/workspace`):

```bash
cd /workspace
MUX_NAME=alpha pi                              # first agent boots the shared server (:9417)
MUX_NAME=beta pi                               # second agent joins the same space
/reload                                       # pick up host src/ changes without restart
```

The `pi-home` volume persists sessions across container restarts; several
containers in the same workspace share one server per `MUX_PORT`.

## Features

- **Rooms** — group channels. Declare `rooms: [name]` in an agent def; agents
  auto-join at startup. Message a whole room with target `#name` (fans out to
  all members under one id).
- **Skills** — declare `skills: [name]` to contribute a skill (a folder with
  `SKILL.md` + assets) for that agent; pi loads it when a task matches.
- **Prompts** — declare `prompts: [name]` to add reusable `/`-commands
  (prompt templates) for that agent.
- **MCP servers** — declare `mcp: [name]`; configs live in `.mux/mcp.yaml`
  (per machine, gitignored). Registered for that agent's session only.
- **Handoffs** — `save_handoff` / `load_handoff` / `list_handoffs` persist a
  task's state as Markdown so a successor can pick it up. Convention:
  [docs/spec-handoffs.md](docs/spec-handoffs.md).
- **Message options** — `urgent: false` delivers "when the recipient is free"
  (follow-up) instead of interrupting; `context: ["path:start-end"]` attaches
  file excerpts the recipient receives inline.

## Tools

| Tool | Purpose |
|---|---|
| `message` | Send to an agent (name/uuid prefix) or `#room` (room broadcast); options: `urgent`, `context` |
| `list_agents` | Connected peers in your space (+ status presence: state, task, age) |
| `set_status` | Set/clear your short status line (visible via `list_agents`) |
| `save_handoff` | Write a handoff note (summary, next steps, context references) |
| `load_handoff` | Read the handoff note for a task |
| `list_handoffs` | List existing handoff notes (task, from, timestamp) |
| `web_fetch` | Fetch a URL as readable text (Jina Reader, no key needed) |
| `web_search` | Web search (Brave; registers only with `BRAVE_API_KEY`) |
| `telegram_send` | Send a message to the configured Telegram chat (see [telegram setup](docs/telegram-setup.md)) |

## Secrets

Keys that tools need (e.g. `BRAVE_API_KEY` for `web_search`,
`TELEGRAM_BOT_TOKEN`+`TELEGRAM_CHAT_ID` for `telegram_send`) belong in
**`~/.pi/agent/mux.env`** — one line per entry (`KEY=value`, `chmod 600`).
The extension loads the file itself at startup; real environment variables always
win (CI/CLI special cases). No shell export needed; other programs cannot see the
key. If the file or the key is missing, the affected tool simply does not register
(`web_fetch` works regardless). For the Telegram bot setup (BotFather → token →
chat id), see [docs/telegram-setup.md](docs/telegram-setup.md).

## Documentation

- [docs/architecture.md](docs/architecture.md) — implementation notes
  (components, flow, delivery, status, server routes, isolation)
- [docs/telegram-setup.md](docs/telegram-setup.md) — Telegram bot walkthrough
- `docs/spec-*.md` — per-feature specs (delivery, rooms, handoffs, skills,
  prompts, mcp, …)
