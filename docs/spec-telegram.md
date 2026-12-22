# Spec: Telegram-Tools + Inbound-Bridge (MVP Phase 1)

> **Update (Workspace-Gruppen):** der Dauerbetrieb läuft nicht mehr als Poller
> pro Workspace, sondern als **ein Shared Router pro Bot-Token** mit globaler
> Registry und chat_id→Workspace-Routing. Gruppen-Bindung, Legacy-Policy und
> Offset-Migration stehen in [spec-telegram-groups.md](spec-telegram-groups.md);
> der private Pairing-Flow unten bleibt gültig (der Router disambiguiert
> `/start <token>` über den globalen Hash-Index).

Agents können dem User über einen Telegram-Bot schreiben (outbound) und
empfangen seine Nachrichten (inbound via Polling), antworten mit Reply-Context,
teilen Invite-Links bestehender Chats und koppeln neue private Chats per
Deep-Link. Discord ist NICHT Teil dieses Umfangs.

## Architektur — zwei Ebenen, ein Lieferweg

- **Tool-Ebene** (`src/tools/telegram.ts`, Extension-Prozess): `telegram_send`
  (bestehend, erweitert), `telegram_invite_link`, `telegram_pairing_start`,
  `telegram_pairing_confirm`. Registrierung: ab `TELEGRAM_BOT_TOKEN` (graceful,
  wie web_search). First-Chat-Fix: Pairing-Tools registrieren mit dem Token
  allein; send/invite melden beim Call einen Konfigurationsfehler, wenn kein
  Ziel-Chat konfiguriert ist (statt beim Registrieren komplett zu verschwinden).
- **Poller-Ebene** (`src/telegram/runtime.ts` = Ownership/Start, `src/telegram/poller.ts` = Poll-Core, separater detached Prozess):
  `getUpdates`-Longpoll, Offset-Persistenz, Allowlist/Pairing-Prüfung,
  Lieferung per `POST /ingress/telegram` an den laufenden mux-Server.
- **Server-Ebene** (`src/server.ts` + `src/telegram/ingress.ts`): Ingress-Route
  gibt externe Nachrichten DIREKT in die bestehende Delivery-Pipeline
  (resolveTarget mit Space- + Family-Filter, Offline → Outbox, Dedup via
  deterministischer id `tg-<update_id>` + seen-ring beim Client).

### Warum der Poller ein eigener Prozess ist (Ownership)

`ensureServer()` nutzt einen GLOBALEN Host/Port (Default 9417) und übernimmt
einen bereits gesunden Server — der Server ist daher NICHT zuverlässig pro
Workspace. Der Poller lebt deshalb eigenständig:

- **Lokaler Lock** `<cwd>/.mux/telegram-poller.lock` (atomar, O_EXCL): ein
  Poller pro Workspace; konkurrierende Starter verlieren klar.
- **Globaler Lock** `$HOME/.mux/telegram/<token-hash>.lock`: ein Poller pro
  Bot-Token. Hält ein fremder lebender Poller (anderer Workspace), verweigert
  der Start mit expliziter Diagnose — stilles Konkurren um getUpdates ist
  ausgeschlossen. Cross-Machine-Kollision bleibt dokumentierte Limitation.
- Der Child-Prozess übernimmt die Ownership per Handoff und prüft sie vor jedem
  Refresh; Ownership-Verlust ⇒ Exit.

`ensurePoller(cwd, opts)` ist exportiert, wird aber ERST bei zentraler
index-Integration verdrahtet (Opt-in `TELEGRAM_POLL=1`).

## Config (secrets, ~/.pi/agent/mux.env)

```
TELEGRAM_BOT_TOKEN=<bot token>          # Pflicht (Tools + Poller)
TELEGRAM_CHAT_ID=<default chat id>      # optional — Default-Ziel (First-Chat-Fix)
TELEGRAM_ALLOWED_CHATS=<id1,id2,...>    # optional, zusätzliche Chats
TELEGRAM_ROUTE_TO=orchestrator          # Ingress-/Auto-Pairing-Ziel (Default orchestrator)
TELEGRAM_POLL=1                         # Opt-in für den Poller
TELEGRAM_AUTO_PAIR=0                    # Opt-out Workspace-Auto-Pairing (default an)
TELEGRAM_POLL_INTERVAL_MS               # (reserviert)
```
Allowlist-Regel: nur EXPLIZIT konfigurierte IDs (Env + bestätigte Pairing-Chats
in `.mux/telegram-allowlist.json`) — niemals automatisch der zuletzt aktive Chat.

## Abläufe

- **Inbound**: `getUpdates?offset=<nextOffset>`; Dedup-Guard
  `update_id < nextOffset ⇒ skip`; abgedeckt: `message`, `edited_message`,
  `channel_post`, `edited_channel_post`. Erlaubte Chats → Frame mit Kontexttext
  (`[Telegram] chat … · message … · von … · Channel-Post`) + strukturierte
  Metadaten (`telegram:{chat_id, message_id, sender, is_channel_post,
  reply_to_message_id}`) ans Ingress. `nextOffset = uid+1` wird nur nach
  erfolgreichem Ingress persistiert (Failure ⇒ Redelivery mit derselben id).
- **Pairing** (enge Ausnahme VOR der Allowlist): `telegram_pairing_start`
  erzeugt zufälliges kurzlebiges Token (TTL 10 min, `.mux/telegram-pairing.json`);
  der Poller behandelt einen formal gültigen `/start <token>` mit gültigem
  Entry für JEDEN Chat als Pairing — auch wenn der Chat schon allowlistet ist
  (Bestätigung bleibt Pflicht: confirmPairing/Workspace-Bindung; confirmed
  Chats werden nicht still umgepairt). Der Poller consumiert das Token ERST
  nach erfolgreichem Ingress (Retry-sicher). Allowlistete Chats mit
  ungültigem/fehlendem Token bleiben normale Nachrichten; unbekannte Chats
  ohne gültiges Token werden verworfen. Confirm bleibt Pflicht:
  `telegram_pairing_confirm(chat_id)`.
- **Replies**: geteiltes Mapping `.mux/telegram-replies.json`,
  Schlüssel `chat_id:message_id` (Telegram message_id ist nur pro Chat eindeutig;
  kein Raten über globale IDs). `telegram_send` mit `reply_to_message_id`
  erfordert eine explizite allowlistete `chat_id`.
- **Invite-Links**: `telegram_invite_link` ruft `createChatInviteLink` für
  bestehende Chats auf (Bot muss Admin mit Rechten sein) — nur auf Zuruf.

## Security

- Token/Pairing-Token werden in KEINEM Log/Return-String ausgegeben
  (`redactSecret`, getestet für Send-/Poller-/Invite-Pfade).
- Family-Filter gilt für externe Nachrichten (Ziel mit `parent` ⇒ 403, nie still);
  Ingress ist loopback-only und validiert die Payload (400 bei fehlenden Feldern).
- Externe Inhalte bleiben als externe Nachrichten erkennbar (`from: "telegram"`).

## Workspace-Auto-Pairing

Nach erfolgreichem Poller-Start (`runTelegramSessionSteps` in
`telegram/integration.ts`, Reihenfolge Server → Poller → Auto-Pairing) zeigt
das elternlose `TELEGRAM_ROUTE_TO`-Ziel (Default orchestrator) eine aufklappbare
**Chat-Nachricht** (`telegram/chat.ts`, eigener Renderer; KEIN Widget — pi-1.10
schneidet Widget-Arrays bei 10 Zeilen ab, Renderer werden nicht gesliced):

- collapsed: Pairing-Link + aufgelöster Tastaturhinweis aus der globalen
  `app.tools.expand`-Bindung (Default **Ctrl+O**, User-Keybindings werden via
  `opts.keyHint` respektiert — Expandieren ist Tastendruck, kein Klick/Enter);
  expanded: voller Pairing-Link + QR + Ablauf ohne 10-Zeilen-Limit im
  Chat-Verlauf.
- Modell-Content ist ein kurzer tokenfreier Hinweis; Link/QR/Token stehen nur in
  den Renderer-Details/UI (gehen nicht in den LLM-Kontext); Versand mit
  `triggerTurn:false` (startet keinen Turn).
- `telegram/autopair.ts`: gültiger offener Token wird wiederverwendet; pending
  Proposal wird nie überschrieben; expired darf neu erzeugt werden; eine
  kurzlebige Workspace-Lock (O_EXCL) verhindert konkurrierende Links.
- Bestätigung (`telegram_pairing_confirm`) schreibt den Workspace-Status
  `.mux/telegram-workspace.json` (space/chatId/confirmedAt) ADDITIV (Allowlist/
  manuelle Chats bleiben unangetastet). pending/confirm erzeugen keine doppelte
  QR-Nachricht. `TELEGRAM_CHAT_ID` allein zählt NICHT als Pairing.
- Anzeige bei JEDEM session_start: `/reload` UND `/new` zeigen die Nachricht
  bewusst erneut (keine Dedup-Bedingung); genau eine Nachricht pro Start
  (`triggerTurn:false`).
- Bedingungen: `TELEGRAM_POLL=1`, `TELEGRAM_AUTO_PAIR≠0`, Ziel-Name passt,
  kein parent, kein bestätigter Workspace-Chat. Fehler kippen session_start nie
  (Warning, Token redigiert). Manuelles `telegram_pairing_start` bleibt für
  Zusatz-Chats nutzbar (unverändert).
- Kein Widget-Listener mehr: der Poller ist ein eigener Prozess und kann den
  pi-Prozess nicht direkt informieren — der Confirm-Pfad läuft ohne Listener
  über den Pairing-Flow selbst. Das alte truncated Widget wird bei jedem Start
  über `clearTelegramWidget` gecleart (kein Leak/stale Widget).

## Ownership / Dateien

- `src/telegram/shared.ts` — pure Helpers (Allowlist/Replies/Pairing/Redaction/Frame-Text/Workspace-Status/Change-Registry), geteilt von Tool + Poller.
- `src/telegram/api.ts` — tgApi/getMe (eine Implementierung, geteilt).
- `src/telegram/lock.ts` — Lock-Primitiv (O_EXCL, Ownership-Refresh).
- `src/telegram/poller.ts` — Poll-Core (`pollTelegramUpdates`, offset-Semantik, Ingress-POST), bewusst klein.
- `src/telegram/runtime.ts` — `ensurePoller`, Lock-Ownership/Handoff, Standalone-start (`node src/telegram/runtime.ts`).
- `src/telegram/autopair.ts` — Workspace-Auto-Pairing (Token-Reuse/Pending/Expiry, Workspace-Lock, Widget-State für Chat-Message-Build).
- `src/telegram/chat.ts` — Auto-Pairing als aufklappbare Chat-Nachricht (Renderer-Daten, Anzeige bei jedem session_start, triggerTurn:false).
- `src/telegram/ingress.ts` — Ingress-Handler-Factory (DI: conns/resolveTarget/…).
- `src/telegram/integration.ts` — `startTelegramPoller` + `runTelegramSessionSteps` (Server→Poller→Auto-Pairing; State zurückgegeben, kein Widget/Listener).
- `src/server.ts` — nur Route + Wiring der Ingress-Factory.
- `src/tools/telegram.ts` — Tools (Gate: Token allein; send/invite mit Konfigurationsfehler beim Call).
- Tests: `test/test-telegram.mjs` (core), `test/test-telegram-tools.mjs` (tools), `test/test-telegram-autopair.mjs` (auto-pairing).

## Bekannte Limitationen

- Polling-only (getUpdates/Webhook sind mutually exclusive); Webhook später.
- Ein Poller pro Token auf einer Maschine; Cross-Machine nicht abgesichert.
- Tools registrieren bei Extension-Load — neue Tools erfordern pi-Neustart.
