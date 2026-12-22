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
   → a number (e.g. `424242`). That is your **chat id**.

## 3. Store the credentials
Add to `~/.pi/agent/mux.env` (the pi-mux secrets file, `chmod 600`):
```
TELEGRAM_BOT_TOKEN=123456789:AAH...
TELEGRAM_CHAT_ID=424242
```
The extension's secrets loader picks them up at session start. The token is a
secret — all tools/poller redact it from any error output and never return it.

Optional:
```
TELEGRAM_ALLOWED_CHATS=-100123,424242   # additional allowed chats (comma separated)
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
The inbound poller starts **with the agent session**: after the mux server is
confirmed reachable, the extension starts it when `TELEGRAM_POLL=1` is set
(`startTelegramPoller` → `ensurePoller`, detached). It then lives workspace-wide
like the mux server and is not stopped when a session ends.

> **Restart needed after an update:** the poller delivers via the shared mux
> server's ingress route (`POST /ingress/telegram`). An update adds/changes that
> route, so **restart the already running mux server** (e.g. delete/stop the old
> process so the next session starts it fresh) — otherwise deliveries have
> nowhere to go. Agent restart alone is not enough.

> **One poller per token, per machine:** the poller holds a local lock per
> workspace and a global lock per bot token **on this machine** (the global lock
> directory is under `$HOME`). Two machines polling the same token are therefore
> NOT detected by the lock — `getUpdates` is exclusive anyway, so use a separate
> token per machine. If another workspace on the same machine already polls the
> token, the start refuses with an explicit diagnostic — stop the other workspace
> or use a separate token. (getUpdates and webhooks are mutually exclusive;
> polling is the only mode for now.)

> **Routing target:** inbound messages go through the normal delivery pipeline
> with space **and family** filter. An agent whose def declares `parent:` is
> therefore unreachable from Telegram (explicit `403`, never a silent drop) —
> `TELEGRAM_ROUTE_TO` must point at a parent-less agent; the default
> `orchestrator` qualifies.

## Inbound replies & pairing
- Incoming messages arrive at the routed agent (default `orchestrator`) as
  `[Telegram] chat … · message … · von …` with structured metadata; the agent
  replies with `telegram_send` (optionally `chat_id` + `reply_to_message_id`;
  `reply_to_message_id` requires an explicit allowlisted `chat_id` — message ids
  are only unique per chat).
- **New private chats**: a bot cannot open a chat with a user who never started
  it. Use `telegram_pairing_start` → it shows the deep link
  (`https://t.me/<bot>?start=<token>`, valid ~10 min) **and — if the optional
  local `qrencode` binary is installed — a scannable QR code of the same link**
  (QR-Text contains the same secret short-lived token; generation is local,
  token goes to the binary via stdin only, never argv/network). If `qrencode`
  is missing or fails, the tool falls back to the plain text link with a clear
  notice. After the user starts the bot via link/QR, confirm with
  `telegram_pairing_confirm(<chat_id>)`. A valid `/start <token>` is treated as
  a pairing request for EVERY chat (before the allowlist check) — also for an
  already-allowlisted chat; confirmation stays mandatory (confirmed chats are
  never re-paired silently). An allowlisted chat with an invalid/missing token
  stays a normal message; an unknown chat without a valid token is dropped.
- **Existing groups/channels**: a bot cannot read a group it was never added to.
  `https://t.me/botinvite/<bot_username>` is the **owner invite link**: the group
  owner uses it to invite up to 10 users into the bot's **private** bot chats — it
  is NOT "invite the bot to a group". To add the bot itself to a group/channel the
  owner must use the group/channel start links (`https://t.me/<bot>?startgroup=…`
  / `?startchannel=…`) or add it as admin via the group settings. Once the bot is
  in the group, `telegram_invite_link` creates invite links **for users to an
  existing chat** (bot must be admin with invite rights, on demand only).
  Owner-invited chats still have to be **allowlisted explicitly** — either via
  `TELEGRAM_ALLOWED_CHATS`/`TELEGRAM_CHAT_ID` or by confirming the chat with
  `telegram_pairing_confirm`; being a member of the chat is never enough.

### Workspace auto-pairing (default on)

With `TELEGRAM_POLL=1` the routed parent-less target agent (default
`orchestrator`) shows a pairing **chat message** (a normal, expandable pi chat
message — not a widget) after the poller starts:

- collapsed: the pairing link plus a keyboard hint resolved from pi's global
  `app.tools.expand` binding (default **Ctrl+O**, user keybindings respected) —
  expansion is a keypress, not a click/Enter; expanded: the full pairing deep
  link + QR + expiry — the QR is NOT subject to the 10-line widget limit in the
  chat history;
- the model content is a short token-free hint; link/QR/token live only in the
  renderer details/UI, and the message is sent with `triggerTurn:false` (it
  starts no turn);
- a valid open token is **reused** across restarts (never replaced on every
  start), a pending proposal is never overwritten by a new token, expired
  tokens are re-created;
- a short-lived workspace lock prevents competing processes from generating
  conflicting links;
- shown on EVERY session start: `/reload` AND `/new` deliberately re-show the
  message (no dedup); exactly one message per start (`triggerTurn:false`);
- once the chat is confirmed (`telegram_pairing_confirm`), the workspace status
  `.mux/telegram-workspace.json` (space/chatId/confirmedAt) is written
  additively (other allowlisted chats stay untouched); pending/confirm produce
  no duplicate QR message; `TELEGRAM_CHAT_ID` alone does **not** count as a
  workspace pairing;
- opt-out: `TELEGRAM_AUTO_PAIR=0`. The manual `telegram_pairing_start` remains
  for additional chats (their confirmations are also allowlisted additively).

> Note: the old truncated pairing widget is cleared on every start (no new
> widget, no widget listener). The poller is a separate process and cannot ping
> the pi process directly — the confirm path works in-process via the pairing
> flow itself (no listener leak).

Pairing tools register with the bot token alone (first-chat fix): with a token
only, `telegram_send`/`telegram_invite_link` report a configuration error at
call time when no target chat is configured, instead of silently not registering.

> **Note:** tools register at extension load (factory), not per `/reload`.
> After adding tools to a def, start the agent fresh (or `/new`) —
> a plain `/reload` will not surface the new tools.

## Verify
Ask the agent to send a Telegram message, or check the bot delivered it. The
tool reports `{ok, message_id}` in its result details on success.

## Workspace-Gruppe (empfohlen)

Statt des globalen privaten Chats bindet jeder Workspace eine **eigene private
Gruppe**. Der Bot wird von allen Workspaces geteilt; ein **einziger** Router
pollt und verteilt pro `chat_id` an den richtigen Workspace
([spec-telegram-groups.md](spec-telegram-groups.md)).

1. Private Gruppe anlegen und den Bot als **Mitglied** hinzufügen — Admin-Rechte
   sind nicht erforderlich. Damit der Bot alle Nachrichten sieht, muss die
   Gruppen-**Privacy-Mode** deaktiviert sein (alternativ Bot als Admin); das ist
   separate Gruppen-Konfiguration, kein Teil der Bestätigung.
2. Pi-Session mit `TELEGRAM_POLL=1` starten (`/new` oder `/reload`): die Session
   zeigt Link **und QR** (`https://t.me/<bot>?startgroup=<token>&admin=…`, 10 min
   gültig, einmalig benutzbar).
3. Link öffnen/QR scannen → **Gruppe auswählen** → in der Gruppe entsteht
   `/start@<bot> <token>` (kein `/startgroup@…`-Befehl).
4. In der Session bestätigen: `telegram_group_confirm("<chat_id>")` — geprüft
   werden Proposal, Chat-ID, Workspace-Space und die Bot-**Mitgliedschaft**
   (jeder Status außer left/kicked; Admin-Rechte nicht erforderlich).
5. Danach: Nachrichten und Replies nur in dieser Gruppe. Die bisherige globale
   Chat-Bindung dieses Workspaces ist deaktiviert (inbound und outbound);
   `TELEGRAM_CHAT_ID` wird ignoriert, ein fehlgeschlagener Gruppen-Versand fällt
   **nicht** auf den globalen Chat zurück.
6. Bei jedem `/new`/`/reload` wird die Bindung geprüft (Router lebt, Bot noch
   Mitglied, Claim gültig) — Fehler erscheinen als Warnung.

**Gruppe wieder lösen (Offboarding):** `telegram_group_unbind` hebt die Bindung
dieses Workspaces auf. Der Chat-Claim wird dabei **deaktiviert** (nicht gelöscht)
und zusätzlich als Tombstone in `.mux/telegram-disabled-chats.json` festgehalten,
damit kein anderer Workspace den Chat übernimmt; die alte globale Chat-Bindung
bleibt deaktiviert (kein stiller Fallback). Der Workspace ist danach wieder im
Onboarding-Zustand — `/new`/`/reload` zeigen den Start-Group-Link erneut. Eine
Tombstone-Sperre hebt nur manuell auf (Eintrag aus der Datei entfernen).

**Rollback auf den privaten Chat-Flow:** `TELEGRAM_GROUP_MODE=0` — dann läuft
das private Auto-Pairing wie bisher und das Gruppen-Onboarding entfällt.

**Migration:** läuft noch ein alter Workspace-Poller, verweigert der Router den
Start mit Diagnose — die Pi-Sessions mit `TELEGRAM_POLL=1` neu starten. Der
Start-Offset wird vom alten Poller exakt übernommen (M1); ohne aktiven Poller
ist die Migration **fail-closed** und braucht eine explizite Entscheidung:
`TELEGRAM_OFFSET_MIGRATION=skip-backlog` (Backlog verwerfen) oder `=replay`
(Offset 0 — Duplikate fängt der bestehende Dedup). Alte lokale Offset-Dateien
bleiben liegen (Rollback über `MUX_TG_MODE=legacy-poller`).
