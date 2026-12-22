# Spec: Workspace-Gruppen (Telegram) — Shared Router + Gruppen-Bindung

Ein Bot-Token, viele Workspaces: statt eines Pollers pro Workspace pollt **ein
Shared Router** die Updates und verteilt sie über eine **globale Registry** an die
Workspaces. Der User bindet eine bestehende **private Gruppe** per
Start-Group-Link; danach läuft alles (Inbound **und** Outbound) nur noch in dieser
Gruppe — der globale Chat ist für diesen Workspace deaktiviert.

## Genehmigter User-Flow

```
1. User legt die private Gruppe an und fügt den Bot als MITGLIED hinzu
   (Admin-Rechte sind nicht erforderlich).
2. Beim /new bzw. /reload zeigt der Workspace einen Chat-Nachricht + QR:
     https://t.me/<bot>?startgroup=<token>&admin=invite_users+delete_messages
3. User öffnet den Link, wählt die Gruppe → Telegram liefert IM GRUPPENCHAT
     /start@<bot> <token>        (NIEMALS /startgroup@<bot> als Befehl)
4. Der Router erkennt /start <token> über den Hash-Index und schlägt dem
   Owner-Workspace die Gruppe vor.
5. User/Agent bestätigt: telegram_group_confirm("<chat_id>")
   → prüft pending + chatId + Space + Bot-MITGLIEDSCHAFT → bindet die Gruppe.
6. Ab jetzt: Nachrichten und Replies nur in dieser Gruppe.
7. Bei /new und /reload wird die Bindung geprüft (Router lebt, Bot ist noch
   Mitglied, Claim gültig) — bei Fehlern eine Warnung, nie ein stiller Rückfall.
```

## Architektur

| Baustein | Datei | Rolle |
|---|---|---|
| Registry | `src/telegram/registry.ts` | Globaler Zustand in `~/.mux/telegram/<token-hash>/` (Lock-Basis `~/.mux/telegram`, Override `MUX_TELEGRAM_LOCK_DIR`; Registry-Dir-Override `MUX_TELEGRAM_ROUTER_DIR`): Workspaces, Chat-Claims, Token-Hash-Index, zentraler Offset, Migrationsentscheidung, Router-State |
| Gruppen | `src/telegram/group.ts` | Start-Group-Token (lokal), Confirm-Gates, Gruppen-Bindung, Claim-Spiegelung aus Workspace-Dateien |
| Router | `src/telegram/router.ts` | Ein Consumer pro Token: chat_id→Workspace-Routing, `/start`-Disambiguierung, Health-Signal, zentraler Offset, Reload-Health |
| Ownership | `src/telegram/runtime.ts` | `ensurePoller` = Registry-Registrierung + globaler Router-Lock + detacheder Child. Der Modus kommt aus der Umgebung (`MUX_TG_MODE`, Default `router`; `legacy-poller` = Rollback) und wird an Starter **und** Child durchgereicht. Der Child erhält die **Lock-Basis** (`MUX_TELEGRAM_LOCK_DIR`) und die **Registry-Dir** (`MUX_TELEGRAM_ROUTER_DIR`) getrennt — Parent und Child fassen damit immer dieselbe Lock-Datei `<Basis>/<token-hash>.lock` an |
| Session | `src/telegram/integration.ts`, `chat.ts`, `src/index.ts` | Schritte Server → Router → Gruppe → privates Pairing; Onboarding/Health als Chat-Nachricht |
| Tools | `src/tools/telegram.ts` | `telegram_group_confirm` (neu), Outbound-Regeln |

Dateien (lokal im Workspace): `.mux/telegram-startgroup.json` (Token/Expiry/
consumed/pending), `.mux/telegram-group.json` (Bindung {space, chatId,
confirmedAt, legacyDisabled?}), `.mux/telegram-poller.log` (Router-Log, wie bisher).
Global: `registry.json`, `offset.json`, `migration.json`, `router-state.json`,
`<token-hash>.lock`. **Nur Token-Hashes (sha256) sind global**, der Roh-Token
bleibt in der Workspace-Datei.

## Registry und Routing

- `chats[<chat_id>]` = Claim {space, cwd, kind, source, disabled?, ambiguous?}.
  Claims werden **aus den Workspace-Dateien gespiegelt** (`syncWorkspaceClaims`
  bei jedem Session-Start und bei Confirm) — nie aus der Registrierungsreihenfolge.
- **Unbekannter Chat** ⇒ kein Frame (default-deny). **Ambivalenter Chat** (zwei
  Workspaces) ⇒ default-deny für ALLE, bis ein expliziter Overrideentscheidung (Folgephase) getroffen wird.
  **Deaktivierter Chat** (Legacy nach Gruppen-Confirm) ⇒ default-deny.
- `/start <token>`: Hash in `startTokens` ⇒ Gruppen-Proposal an den Owner;
  sonst in `pairTokens` ⇒ bestehendes privates Pairing-Proposal (unverändert);
  sonst Drop. Der Token wird erst **nach** erfolgreichem Ingress consumiert
  (Retry-sicher), danach pending für den Confirm.
- **Allowlist-Fallback:** ist ein Chat in der Registry unbekannt, prüft der
  Router die expliziten Allowlists der registrierten Workspaces
  (`TELEGRAM_ALLOWED_CHATS` + `.mux/telegram-allowlist.json`). Kennte ihn genau
  EIN Workspace ⇒ dorthin; kannten ihn mehrere (mux.env ist pro Machine geteilt)
  ⇒ default-deny. So bleiben Env-Setups ohne Registry-Claim nutzbar, ohne
  First-/Last-Writer.
- `my_chat_member` ist **nur** ein Health-Signal (Bot beigetreten/entfernt/
  entfernt) und niemals eine Bestätigungsquelle; `chat_join_request` ist
  bewusst noch nicht behandelt (Folgephase).
- Offset ist zentral und wird nur nach erfolgreichem Ingress persistiert
  (Redelivery mit derselben `tg-<update_id>`, Client-Dedup bleibt).

## Legacy-Policy (geteilter globaler Chat)

- **Vorrang** hat die bestehende, space-validierte `.mux/telegram-workspace.json`-
  Bindung (Privates Pairing) — danach die Gruppen-Bindung, danach ein expliziter
  manueller Override (Folgephase). Es gibt **keinen** last-/first-writer.
- Kollision ⇒ `ambiguous` ⇒ inbound und outbound für alle betroffenen Workspaces
  verweigert (Diagnose statt Raten).
- Nach dem Gruppen-Confirm wird die bisherige Legacy-Bindung dieses Workspaces
  **ausdrücklich deaktiviert** (Registry-Claim `disabled` + `legacyDisabled` in
  der Bindung): inbound wird nicht mehr beliefert, outbound ebenfalls nicht (siehe unten).

## Outbound (hart)

1. Gruppen-Bindung vorhanden ⇒ **strikt Gruppe**: jedes andere explizite Ziel
   wird abgelehnt, `TELEGRAM_CHAT_ID` wird ignoriert.
2. sonst explizite `chat_id`: Registry-Claim-Prüfung (fremder Owner, ambivalent
   oder deaktiviert ⇒ deny) + Allowlist wie bisher.
3. sonst (nur ohne Bindung) `TELEGRAM_CHAT_ID` — im Group-Mode **fail-closed**,
   wenn kein Workspace den Chat geclaimt hat (sonst könnte ein Nicht-Owner über
   die Env weiter in den geteilten globalen Chat senden); explizit allowlistete
   Chats bleiben über die Allowlist-Regel unterscheidbar. Rollback
   `TELEGRAM_GROUP_MODE=0` stellt das alte Verhalten her.

Damit kann ein Nicht-Owner auch über die Env nicht mehr in einen geteilten
globalen Chat senden (bzw. dorthin einladen).

Nach einer bestätigten Gruppen-Bindung: der Legacy-Chat wird bei expliziter
Nennung abgelehnt, `TELEGRAM_CHAT_ID` wird ignoriert, und ein fehlgeschlagener
Gruppen-Send löst **keinen** Retry gegen den globalen Chat aus.
`telegram_invite_link` folgt derselben Reihenfolge.

## Offset-Migration (fail-closed)

- **M1** — gibt es einen (auch toten) Legacy-Holder, ist **dessen**
  `<cwd>/.mux/telegram-offset.json` maßgeblich und wird exakt übernommen
  (`MUX_TG_LEGACY_CWD` vom Starter übergeben).
- **M2** — ohne Holder und ohne Entscheidung: der Router pollt **nicht**, schreibt
  die Diagnose nach `router-state.json` + Log und wiederholt den Versuch.
  **Niemals** automatisch `max()` über Workspace-Offsets.
- Explizite Entscheidung: `TELEGRAM_OFFSET_MIGRATION=skip-backlog` (Backlog
  verwerfen) oder `=replay` (Offset 0; Telegram begrenzt auf ~24 h, Dedup fängt
  Duplikate). Wird in `migration.json` persistiert und hat Vorrang vor M1.
- Alte lokale Offset-Dateien bleiben unangetastet (Rollback).

## Ownership

- Ein Consumer pro Bot-Token, Ownership ausschließlich im globalen Lock
  (`<Lock-Basis>/<token-hash>.lock`, `role:"starter"` → Child schreibt `role` auf
  den Betriebsart-Modus um). Ein **frischer Holder der anderen Betriebsart**
  ⇒ Start verweigert (Router ⇔ Legacy-Poller), mit Migrationsdiagnose. Ein toter
  Holder liefert nur die M1-Quelle.
- Lock-Basis und Registry-Dir sind **getrennte** Werte: `MUX_TELEGRAM_LOCK_DIR`
  ist die Basis für `globalLockFile` (Parent UND Child),
  `MUX_TELEGRAM_ROUTER_DIR` ist das Token-Verzeichnis für Registry/Offset/State/
  Log. Vorher stand in `MUX_TELEGRAM_LOCK_DIR` die Registry-Dir ⇒ Parent lockte
  `<Basis>/<hash>.lock`, Child `<Basis>/<hash>/<hash>.lock` (zwei Consumer).
- Rollback: `MUX_TG_MODE=legacy-poller` startet den alten Workspace-Poller
  (lokaler Lock + `pollTelegramUpdates`) unverändert; der Modus wird abgeleitet
  (Starter-Lock `mode:"poller"`) und an den Child weitergereicht.

## Onboarding-Modus

Group-Mode ist **Default**: das private Auto-Pairing wird unterdrückt (kein
duales Onboarding). Rollback auf den privaten Flow: `TELEGRAM_GROUP_MODE=0`
(dann läuft das private Auto-Pairing wie bisher und es gibt kein
Gruppen-Onboarding).

## Offboarding-Sperre: disabled-Tombstones

**Das Löschen einer Bindung ist KEINE sichere Offboarding-Sperre.** Werden nur
`telegram-group.json`/`telegram-workspace.json` entfernt, fehlt der Registry-Claim
zwar — aber ein weiter gesetzter `TELEGRAM_CHAT_ID`-/`TELEGRAM_ALLOWED_CHATS`-Wert
würde den alten Chat bei expliziter `chat_id` (und im Legacy-Default) wieder
erlauben. Deshalb liegt die Sperre zusätzlich als Workspace-Tombstone vor:

    <cwd>/.mux/telegram-disabled-chats.json
    { "chats": [ { "chatId": "424242", "reason": "user-reset" } ] }

- `readDisabledChats(cwd)` / `disabledChatReason(cwd, chatId)` (in
  `src/telegram/group.ts`) lesen die Datei; ungültige Einträge (kein Array,
  fehlende/leere/falsch formatierte `chatId`, kaputte Datei) werden **sicher
  ignoriert** — die Datei wirft nie und hebt niemals eine Sperre auf.
- `syncWorkspaceClaims` spiegelt jeden Eintrag bei **jedem** Session-Start als
  disabled-Claim (Quelle `workspace-file`, Reason bleibt erhalten). Ein
  Registry-Rebuild reaktiviert den Chat dadurch nicht; ein bestehender
  disabled-Claim wird von `claimChat` weiterhin nie still re-enabled.
- Outbound (`telegram_send`, `telegram_invite_link`) prüft den Tombstone in
  `claimDenial` **vor** Owner-/Registry-/Allowlist-Prüfung — für den Default
  (`TELEGRAM_CHAT_ID`) und die explizite `chat_id` gleichermaßen. Der Router
  denyed disabled-Claims über `resolveChat` weiterhin vor jeder Zustellung
  (kein Ingress, kein Reply-Mapping).
- **Defense-in-Depth im Router:** `pollRoutedUpdates` prüft nach Bestimmung der
  `chat_id` und **vor** der `/start`-Disambiguierung bzw. dem normalen Routing die
  Disabled-Liste ALLER registrierten Workspaces (`listWorkspaces` +
  `disabledChatReason`); ein Treffer ⇒ skip + Offset weiter, kein Ingress, kein
  Reply-Mapping (gilt auch für `/start` und edited Messages). Damit stellt ein
  Registry-Rebuild den alten Chat auch dann nicht zu, bis das nächste
  `syncWorkspaceClaims` läuft. Registry-Tombstones bleiben zusätzlich wirksam.
- **Freigabe ist eine explizite Admin-Handlung:** den Eintrag aus
  `.mux/telegram-disabled-chats.json` entfernen und die Registry beim nächsten
  Session-Start neu spiegeln lassen. Bewusst ohne Tool — eine Freigabe soll
  nicht durch ein Modell geschehen.

## Unbind (Offboarding)

`telegram_group_unbind` (optional `chat_id` als Sicherheitsprüfung) hebt die
Gruppen-Bindung des Workspaces auf:

- **Registry-Claim wird deaktiviert, nicht gelöscht** (Reason `unbound`): ein
  gelöschter Claim würde es einem fremden Workspace ermöglichen, den Chat sofort
  zu übernehmen. Disabled bleibt dem eigenen Workspace vorbehalten.
- Zusätzlich ein **Disabled-Tombstone** in `.mux/telegram-disabled-chats.json`
  (Reason `unbound`): die Sperre überlebt einen Registry-Rebuild und wird bei
  jedem Session-Start als disabled-Claim gespiegelt. Entfernen bleibt bewusst
  nur manuell (Datei) — kein Tool hebt eine Sperre still auf.
- Die **Legacy-Bindung bleibt stehen und wird nicht re-aktiviert**: ihr Chat
  bekommt einen Tombstone (`unbound-legacy`). Nach dem Unbind gibt es also
  keinen stillen Fallback auf den alten globalen Chat.
- Bindungs- und Start-Datei werden entfernt und der Start-Token-Index-Eintrag
  geräumt → der Workspace ist wieder im **Onboarding-Zustand** (`/new` und
  `/reload` zeigen den Start-Group-Link erneut). Ein Re-Confirm durch denselben
  Workspace hebt seinen eigenen disabled-Claim wieder auf.

## Bot-Rechte: Mitgliedschaft genügt

`telegram_group_confirm` prüft die **Mitgliedschaft** des Bots im Chat
(`getChatMember`: jeder Status außer `left`/`kicked` — member, administrator,
creator, …). Admin-Rechte sind **nicht** erforderlich; API-Fehler und ein leerer
Status bleiben fail-closed. Ob der Bot alle Nachrichten sieht, hängt nur von der
Telegram-**Privacy-Mode**-Einstellung ab (aus, oder Bot als Admin) — das ist
separante Gruppen-Konfiguration und ausdrücklich NICHT Teil des Confirms.

## Confirm ist transaktional

`confirmGroupBinding` setzt den Claim zuerst (Kollision ⇒ keine Artefakte) und
rollt bei JEDEM späteren Fehlschlag (Schreibfehler, `disableChat`, Token-Index)
alles zurück: Gruppen-Claim, Bindungs-Datei, Start-State (bleibt pending) und
Legacy-Claim. `syncWorkspaceClaims` meldet Registry-Fehler zusätzlich als
Rückgabewert (`error`), den `ensurePoller` ausgewertet hat — ein nicht
gespiegelter Claim startet den Router nicht.

## Reload-Health

`checkGroupHealth(cwd)` prüft: Bindung vorhanden (space-validiert) → Registry-
Claim passt (nicht disabled/ambivalent) → Router-State vorhanden, nicht
`blocked` und ohne `lastError`, frisch und mit lebendem Pid (echter `pidAlive`)
→ kein `my_chat_member`-Signal „Bot ist kein Mitglied mehr". Zustände:
`no-group`, `binding-invalid`, `router-dead`, `router-blocked`, `bot-not-member`. Ein Fehler
wird als Warnung an die Session gemeldet; es gibt keinen stillen Rückfall in den
globalen Chat.

## Tools

| Tool | Änderung |
|---|---|
| `telegram_group_unbind` | hebt die Gruppen-Bindung auf (Claim disabled + Tombstone, Legacy bleibt aus, zurück zum Onboarding) |
| `telegram_group_confirm` | bestätigt die Gruppen-Proposal (pending + chatId + Space + Bot-Mitgliedschaft; Admin-Rechte nicht erforderlich) |
| `telegram_send` | Zielauflösung wie oben; Legacy-Chat nach Confirm abgelehnt |
| `telegram_invite_link` | Default = Gruppen-Bindung (vor `TELEGRAM_CHAT_ID`) |
| `telegram_pairing_start` / `_confirm` | unverändert (privater Chat-Flow bleibt) |

## Folgephasen (bewusst nicht hier)

Private Invite-QRs mit `creates_join_request=true` (ohne `member_limit`),
optionale User-ID-Allowlist, explizites Owner-Override-Tool, Auto-Approval von
Join-Requests.

## Tests

`test/test-telegram-registry.mjs` (Routing/Claims/Kollision/Token-Index/Offset-
Entscheidung), `test/test-telegram-groups.mjs` (Token-Lifecycle, Confirm-Gates,
Legacy-Deaktivierung), `test/test-telegram-router.mjs` (Routing, default-deny,
`/start`-Disambiguierung, Redelivery, Skip-Backlog, Health), Gruppen-Blöcke in
`test/test-telegram-tools.mjs` und `test/test-telegram-autopair.mjs`,
Ownership-Umstellung in `test/test-telegram.mjs`. Alle fetch-gemockt.