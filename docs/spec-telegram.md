# Spec: Telegram-Tools + Inbound-Bridge (MVP Phase 1)

Agents können dem User über einen Telegram-Bot schreiben (outbound) und
empfangen seine Nachrichten (inbound via Polling), antworten mit Reply-Context,
teilen Invite-Links bestehender Chats und koppeln neue private Chats per
Deep-Link. Discord ist NICHT Teil dieses Umfangs.

## Architektur — zwei Ebenen, ein Lieferweg

- **Tool-Ebene** (`src/tools/telegram.ts`, Extension-Prozess): `telegram_send`
  (bestehend, erweitert), `telegram_invite_link`, `telegram_pairing_start`,
  `telegram_pairing_confirm`. Registrierung UNVERÄNDERT geate: nur wenn
  `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID` gesetzt (graceful, wie web_search).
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
TELEGRAM_CHAT_ID=<default chat id>      # Pflicht für Tool-Gate
TELEGRAM_ALLOWED_CHATS=<id1,id2,...>    # optional, zusätzliche Chats
TELEGRAM_ROUTE_TO=orchestrator          # optionales Ingress-Ziel (Default orchestrator)
TELEGRAM_POLL=1                         # Opt-in für den Poller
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
  der Poller consumiert das Token ERST nach erfolgreichem Ingress (Retry-sicher).
  Confirm bleibt Pflicht: `telegram_pairing_confirm(chat_id)`.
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

## Ownership / Dateien

- `src/telegram/shared.ts` — pure Helpers (Allowlist/Replies/Pairing/Redaction/Frame-Text), geteilt von Tool + Poller.
- `src/telegram/lock.ts` — Lock-Primitiv (O_EXCL, Ownership-Refresh).
- `src/telegram/poller.ts` — Poll-Core (`pollTelegramUpdates`, offset-Semantik, Ingress-POST), bewusst klein.
- `src/telegram/runtime.ts` — `ensurePoller`, Lock-Ownership/Handoff, Standalone-start (`node src/telegram/runtime.ts`).
- `src/telegram/ingress.ts` — Ingress-Handler-Factory (DI: conns/resolveTarget/…).
- `src/server.ts` — nur Route + Wiring der Ingress-Factory.
- `src/tools/telegram.ts` — Tools (Gate unverändert).
- Tests: `test/test-telegram.mjs` (core), `test/test-telegram-tools.mjs` (tools).

## Bekannte Limitationen

- Polling-only (getUpdates/Webhook sind mutually exclusive); Webhook später.
- Ein Poller pro Token auf einer Maschine; Cross-Machine nicht abgesichert.
- Tools registrieren bei Extension-Load — neue Tools erfordern pi-Neustart.
