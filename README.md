# pi-mux

pi-mux is a communication layer for [pi](https://github.com/earendil-works/pi): it lets multiple pi instances discover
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

Start — or resume — with:

```bash
MUX_AGENT=worker.yaml pi    # same command starts a fresh agent or re-establishes an existing one;
                            # def lookup: <cwd>/agents/ → .mux/agents/ → $MUX_AGENT_DIR / repo agents/
```

**6. (Optional) Ask for a new agent** — the orchestrator has the `define_agent`
 tool: it writes the definition and hands you the start command.

```
you:           create an agent for task x
orchestrator:  (calls define_agent → writes agents/worker.yaml)
               prints: cd ~/projects/myproject && MUX_AGENT=worker.yaml pi
you:           runs that command yourself — until then no agent process exists
```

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
- **Agent creation** — the orchestrator can create agents on request: the
  `define_agent` tool writes `<cwd>/agents/<name>.yaml` deterministically and
  returns the start command; **the user runs it** (the agent is not started by
  the tool). Convention: [docs/spec-define-agent.md](docs/spec-define-agent.md).
- **Handoffs** — `save_handoff` / `load_handoff` / `list_handoffs` persist a
  task's state as Markdown so a successor can pick it up. Convention:
  [docs/spec-handoffs.md](docs/spec-handoffs.md).
- **Workspace groups (Telegram)** — one shared router per bot token serves all
  workspaces: bind a private group with the `startgroup` link (chat message +
  QR), confirm it with `telegram_group_confirm` (the bot only has to be a group
  **member** — admin rights are not required), and from then on messages and
  replies go to that group only — the global chat is disabled for that
  workspace. Convention: [docs/spec-telegram-groups.md](docs/spec-telegram-groups.md).
- **Message options** — `urgent: false` delivers "when the recipient is free"
  (follow-up) instead of interrupting; `context: ["path:start-end"]` attaches
  file excerpts the recipient receives inline.

## Tools

### Core

| Tool | Purpose |
|---|---|
| `message` | Send to an agent (name/uuid prefix) or `#room` (room broadcast); options: `urgent`, `context` |
| `list_agents` | Connected peers in your space (+ status presence: state, age; peers with known context usage also as `[ctx <percent>% · <used>/<window> tokens]`, older than 15 min marked `· stale`) |
| `save_handoff` | Write a handoff note (summary, next steps, context references) |
| `load_handoff` | Read the handoff note for a task |
| `list_handoffs` | List existing handoff notes (task, from, timestamp) |
| `define_agent` | Write `<cwd>/agents/<name>.yaml` deterministically (fixed field order, atomic, idempotent) and return `cd <cwd> && MUX_AGENT=<name>.yaml pi` — **the agent is not started**, the user runs that command himself |

### Optional

`define_agent` is only listed in `agents/orchestrator.yaml` — so only the
orchestrator sees it; worker defs are unchanged.

These register only when listed in an agent def's `tools:` **and** their
credential is present in `~/.pi/agent/mux.env` (otherwise the tool simply does
not exist):

| Tool | Purpose | Setup |
|---|---|---|
| `web_fetch` | Fetch a URL as readable text (Jina Reader) | none — works out of the box |
| `web_search` | Web search (Brave) | [docs/web-search-setup.md](docs/web-search-setup.md) |
| `telegram_send` | Send a message to the configured Telegram chat | [docs/telegram-setup.md](docs/telegram-setup.md) |
| `telegram_invite_link` | Create an invite link for an existing allowlisted chat (bot must be admin) | [docs/telegram-setup.md](docs/telegram-setup.md) |
| `telegram_pairing_start` | Short-lived pairing token + deep link (QR via optional local `qrencode`); workspace auto-pairing shows it as an expandable chat message | [docs/telegram-setup.md](docs/telegram-setup.md) |
| `telegram_pairing_confirm` | Allowlist a chat proposed via pairing (confirmation is mandatory) | [docs/telegram-setup.md](docs/telegram-setup.md) |
| `telegram_group_confirm` | Bind a proposed **group** to this workspace (checks proposal, chat id, space and bot **membership** — admin rights not required); afterwards only that group is used | [docs/telegram-setup.md](telegram-setup.md) |

> **Note on `web_fetch`:** it does not call the target site directly — it routes
> the URL through the **Jina Reader** service (`r.jina.ai`), which handles bot
> protection and JavaScript rendering and returns the page as clean Markdown.
> No key needed; the page content is read by Jina, not by pi.

## Secrets

Keys that tools need (e.g. `BRAVE_API_KEY` for `web_search`,
`TELEGRAM_BOT_TOKEN`+`TELEGRAM_CHAT_ID` for `telegram_send`) belong in
**`~/.pi/agent/mux.env`** — one line per entry (`KEY=value`, `chmod 600`).
The extension loads the file itself at startup; real environment variables always
win (CI/CLI special cases). No shell export needed; other programs cannot see the
key. If the file or the key is missing, the affected tool simply does not register
(`web_fetch` works regardless). Telegram pairing tools register with the bot token
alone (first-chat fix); send/invite report a configuration error at call time. For the Telegram bot setup (BotFather → token →
chat id), see [docs/telegram-setup.md](docs/telegram-setup.md).

### Telegram inbound (optional)

Receiving is **opt-in** and off by default. Add to `~/.pi/agent/mux.env`:

```
TELEGRAM_POLL=1                      # start the inbound poller with the agent session
TELEGRAM_ALLOWED_CHATS=-100123       # additional allowed chats (comma separated)
TELEGRAM_ROUTE_TO=orchestrator       # inbound target agent (default: orchestrator)
TELEGRAM_AUTO_PAIR=0                 # opt-out of workspace auto-pairing (on by default)
```

With `TELEGRAM_POLL=1` the poller starts after the mux server is up, runs
workspace-wide and detached (like the mux server) and keeps running past the
end of a session. Without the variable nothing starts and nothing is reported.
Routing goes through the existing delivery pipeline, so the space and family
filters apply: `TELEGRAM_ROUTE_TO` must name an agent **without** a `parent`
(the default `orchestrator` qualifies; a child agent would be rejected).

**Workspace auto-pairing** (default on, opt-out `TELEGRAM_AUTO_PAIR=0`): after
the poller starts, the routed parent-less agent shows a pairing **chat message**
(a normal, expandable pi chat message — not a widget, so the QR is not cut at the
10-line widget limit): collapsed the link plus a key hint from pi's global
`app.tools.expand` binding (default Ctrl+O), expanded the full deep link + QR +
expiry. The model content is a short token-free hint and the message starts no
turn (`triggerTurn:false`); the token is reused while valid, never replaced while
a proposal is pending, and the message is shown on EVERY session start by
design: `/reload` and `/new` re-show it (exactly one message per start). Once
the chat is confirmed the
workspace status `.mux/telegram-workspace.json` is written additively. The old
truncated widget is cleared on every start (no widget listener anymore). The
manual `telegram_pairing_start` remains for additional chats. Pairing tools
register with the bot token alone — `telegram_send`/`telegram_invite_link`
report a configuration error at call time when no target chat is configured.

> **After updating pi-mux:** restart the already running mux server (it is
> shared per workspace) so the new ingress route is active — otherwise the
> poller's deliveries have nowhere to go.

## Documentation

- [docs/architecture.md](docs/architecture.md) — implementation notes
  (components, flow, delivery, status, server routes, isolation)
- [docs/telegram-setup.md](docs/telegram-setup.md) — Telegram bot walkthrough
- [docs/web-search-setup.md](docs/web-search-setup.md) — Brave Search API key setup
- [docs/container.md](docs/container.md) — running pi in the test container
- `docs/spec-*.md` — per-feature specs (delivery, rooms, handoffs, skills,
  prompts, mcp, …)

## License

[MIT](LICENSE) © DominikStarke
