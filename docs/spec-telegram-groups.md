# Spec: Workspace groups (Telegram) — shared router + group binding

One bot token, many workspaces: instead of a poller per workspace, **one shared
router** polls the updates and distributes them to the workspaces through a
**global registry**. The user binds an existing **private group** via the
start-group link; from then on everything (inbound **and** outbound) runs only in
that group — the global chat is disabled for this workspace.

## Approved user flow

```
1. The user creates the private group and adds the bot as a MEMBER
   (admin rights are not required).
2. On /new resp. /reload the workspace shows a chat message + QR:
     https://t.me/<bot>?startgroup=<token>&admin=invite_users+delete_messages
3. The user opens the link and picks the group → Telegram delivers IN THE GROUP
     /start@<bot> <token>        (NEVER /startgroup@<bot> as a command)
4. The router recognises /start <token> through the hash index and proposes the
   group to the owning workspace.
5. User/agent confirms: telegram_group_confirm("<chat_id>")
   → checks pending + chatId + space + bot MEMBERSHIP → binds the group.
6. From now on: messages and replies only in this group.
7. On /new and /reload the binding is checked (router alive, bot still a member,
   claim valid) — on problems a warning, never a silent fallback.
```

## Architecture

| Component | File | Role |
|---|---|---|
| Registry | `src/telegram/registry.ts` | Global state in `~/.mux/telegram/<token-hash>/` (lock base `~/.mux/telegram`, override `MUX_TELEGRAM_LOCK_DIR`; registry dir override `MUX_TELEGRAM_ROUTER_DIR`): workspaces, chat claims, token hash index, central offset, migration decision, router state |
| Groups | `src/telegram/group.ts` | Start-group token (local), confirm gates, group binding, claim mirroring from the workspace files |
| Router | `src/telegram/router.ts` | One consumer per token: chat_id→workspace routing, `/start` disambiguation, health signal, central offset, reload health |
| Ownership | `src/telegram/runtime.ts` | `ensurePoller` = registry registration + global router lock + detached child. The mode comes from the environment (`MUX_TG_MODE`, default `router`; `legacy-poller` = rollback) and is passed to the starter **and** the child. The child receives the **lock base** (`MUX_TELEGRAM_LOCK_DIR`) and the **registry dir** (`MUX_TELEGRAM_ROUTER_DIR`) separately — parent and child therefore always touch the same lock file `<base>/<token-hash>.lock` |
| Session | `src/telegram/integration.ts`, `chat.ts`, `src/index.ts` | Steps server → router → group → private pairing; onboarding/health as a chat message |
| Tools | `src/tools/telegram.ts` | `telegram_group_confirm`, `telegram_group_unbind`, outbound rules |

Files (local to the workspace): `.mux/telegram-startgroup.json` (token/expiry/
consumed/pending), `.mux/telegram-group.json` (binding {space, chatId,
confirmedAt, legacyDisabled?}), `.mux/telegram-disabled-chats.json` (tombstones),
`.mux/telegram-poller.log` (router log, as before).
Global: `registry.json`, `offset.json`, `migration.json`, `router-state.json`,
`<token-hash>.lock`. **Only token hashes (sha256) are global**, the raw token
stays in the workspace file.

## Registry and routing

- `chats[<chat_id>]` = claim {space, cwd, kind, source, disabled?, ambiguous?}.
  Claims are **mirrored from the workspace files** (`syncWorkspaceClaims` on every
  session start and on confirm) — never from the registration order.
- **Unknown chat** ⇒ no frame (default-deny). **Ambiguous chat** (two workspaces)
  ⇒ default-deny for EVERYONE until an explicit override decision (follow-up
  phase) is made. **Disabled chat** (legacy after the group confirm) ⇒
  default-deny.
- `/start <token>`: hash in `startTokens` ⇒ group proposal to the owner;
  otherwise in `pairTokens` ⇒ the existing private pairing proposal (unchanged);
  otherwise drop. The token is consumed only **after** a successful ingress
  (retry-safe), then pending for the confirm.
- **Allowlist fallback:** if a chat is unknown in the registry, the router checks
  the explicit allowlists of the registered workspaces
  (`TELEGRAM_ALLOWED_CHATS` + `.mux/allowlist.json` per workspace). If EXACTLY ONE
  workspace knows it ⇒ route there; if several do (mux.env is shared per machine)
  ⇒ default-deny. Env setups without a registry claim therefore keep working,
  without first/last writer.
- `my_chat_member` is **only** a health signal (bot joined/removed) and never a
  confirmation source; `chat_join_request` is deliberately not handled yet
  (follow-up phase).
- The offset is central and is persisted only after a successful ingress
  (redelivery with the same `tg-<update_id>`, client dedup stays).

## Legacy policy (shared global chat)

- **Precedence** goes to the existing, space-validated `.mux/telegram-workspace.json`
  binding (private pairing) — then the group binding, then an explicit manual
  override (follow-up phase). There is **no** last/first writer.
- Collision ⇒ `ambiguous` ⇒ inbound and outbound denied for all affected
  workspaces (diagnosis instead of guessing).
- After the group confirm the previous legacy binding of this workspace is
  **explicitly disabled** (registry claim `disabled` + `legacyDisabled` in the
  binding): inbound is no longer served, and outbound is not either (see below).

## Outbound (strict)

1. Group binding exists ⇒ **strictly the group**: any other explicit target is
   rejected, `TELEGRAM_CHAT_ID` is ignored.
2. otherwise an explicit `chat_id`: registry claim check (foreign owner,
   ambiguous or disabled ⇒ deny) + allowlist as before.
3. otherwise (only without a binding) `TELEGRAM_CHAT_ID` — **fail-closed** in
   group mode when no workspace claims the chat (otherwise a non-owner could keep
   sending into the shared global chat via the env); explicitly allowlisted chats
   stay distinguishable through the allowlist rule. Rollback
   `TELEGRAM_GROUP_MODE=0` restores the old behaviour.

A non-owner can therefore no longer send into (or invite to) a shared global chat
via the env either.

After a confirmed group binding: the legacy chat is rejected when named
explicitly, `TELEGRAM_CHAT_ID` is ignored, and a failed group send triggers **no**
retry against the global chat. `telegram_invite_link` follows the same order.

## Offset migration (fail-closed)

- **M1** — if there is a legacy holder (even a dead one), **its**
  `<cwd>/.mux/telegram-offset.json` is authoritative and is taken over exactly
  (`MUX_TG_LEGACY_CWD` passed by the starter).
- **M2** — without a holder and without a decision: the router does **not** poll,
  writes the diagnosis to `router-state.json` + log and retries. **Never**
  automatically `max()` over workspace offsets.
- Explicit decision: `TELEGRAM_OFFSET_MIGRATION=skip-backlog` (drop the backlog)
  or `=replay` (offset 0; Telegram caps at ~24 h, dedup catches duplicates). It is
  persisted in `migration.json` and takes precedence over M1.
- Old local offset files stay untouched (rollback).

## Ownership

- One consumer per bot token, ownership exclusively in the global lock
  (`<lock-base>/<token-hash>.lock`, `role:"starter"` → the child rewrites `role`
  to the operating mode). A **live holder of the other operating mode** ⇒ start
  refused (router ⇔ legacy poller), with a migration diagnosis. A dead holder
  only supplies the M1 source.
- The lock base and the registry dir are **separate** values: `MUX_TELEGRAM_LOCK_DIR`
  is the base for `globalLockFile` (parent AND child),
  `MUX_TELEGRAM_ROUTER_DIR` is the token directory for registry/offset/state/log.
  Earlier `MUX_TELEGRAM_LOCK_DIR` held the registry dir ⇒ the parent locked
  `<base>/<hash>.lock`, the child `<base>/<hash>/<hash>.lock` (two consumers).
- Rollback: `MUX_TG_MODE=legacy-poller` starts the old workspace poller
  (local lock + `pollTelegramUpdates`) unchanged; the mode is derived (starter
  lock `mode:"poller"`) and passed to the child.

## Onboarding mode

Group mode is the **default**: the private auto pairing is suppressed (no dual
onboarding). Rollback to the private flow: `TELEGRAM_GROUP_MODE=0` (then the
private auto pairing runs as before and there is no group onboarding).

## Offboarding lock: disabled tombstones

**Deleting a binding is NOT a safe offboarding lock.** Removing only
`telegram-group.json`/`telegram-workspace.json` does remove the registry claim —
but a still-set `TELEGRAM_CHAT_ID`/`TELEGRAM_ALLOWED_CHATS` value would allow the
old chat again for an explicit `chat_id` (and for the legacy default). The lock
therefore also exists as a workspace tombstone:

    <cwd>/.mux/telegram-disabled-chats.json
    { "chats": [ { "chatId": "424242", "reason": "user-reset" } ] }

- `readDisabledChats(cwd)` / `disabledChatReason(cwd, chatId)` (in
  `src/telegram/group.ts`) read the file; invalid entries (no array, missing/
  empty/malformed `chatId`, broken file) are **safely ignored** — the file never
  throws and never lifts a lock.
- `syncWorkspaceClaims` mirrors every entry on **every** session start as a
  disabled claim (source `workspace-file`, the reason is kept). A registry rebuild
  does not re-enable the chat that way; an existing disabled claim is still never
  silently re-enabled by `claimChat`.
- Outbound (`telegram_send`, `telegram_invite_link`) checks the tombstone in
  `claimDenial` **before** the owner/registry/allowlist checks — for the default
  (`TELEGRAM_CHAT_ID`) and the explicit `chat_id` alike. The router keeps denying
  disabled claims through `resolveChat` before any delivery (no ingress, no reply
  mapping).
- **Defense in depth in the router:** `pollRoutedUpdates` checks the disabled list
  of ALL registered workspaces (`listWorkspaces` + `disabledChatReason`) after
  determining the `chat_id` and **before** the `/start` disambiguation resp. the
  normal routing; a hit ⇒ skip + advance the offset, no ingress, no reply mapping
  (also for `/start` and edited messages). A registry rebuild therefore does not
  re-deliver the old chat until the next `syncWorkspaceClaims` runs. Registry
  tombstones stay effective as well.
- **Clearing a lock is an explicit admin action:** remove the entry from
  `.mux/telegram-disabled-chats.json` and let the registry re-mirror on the next
  session start. Deliberately without a tool — a clearance should not happen
  through a model.

## Unbind (offboarding)

`telegram_group_unbind` (optional `chat_id` as a safety check) removes the
workspace's group binding:

- **the registry claim is disabled, not deleted** (reason `unbound`): a deleted
  claim would let a foreign workspace take the chat over immediately. Disabled
  stays reserved for the workspace itself.
- Additionally a **disabled tombstone** in `.mux/telegram-disabled-chats.json`
  (reason `unbound`): the lock survives a registry rebuild and is mirrored as a
  disabled claim on every session start. Removing it stays deliberately manual
  (the file) — no tool lifts a lock silently.
- The **legacy binding stays and is not re-enabled**: its chat gets a tombstone
  (`unbound-legacy`). After unbinding there is therefore no silent fallback to the
  old global chat.
- The binding and start files are removed and the start token index entry is
  cleared → the workspace is back in the **onboarding state** (`/new` and
  `/reload` show the start-group link again). A re-confirm by the same workspace
  lifts its own disabled claim.

## Bot rights: membership is enough

`telegram_group_confirm` checks the bot's **membership** in the chat
(`getChatMember`: every status except `left`/`kicked` — member, administrator,
creator, …). Admin rights are **not** required; API errors and an empty status
stay fail-closed. Whether the bot sees every message depends only on the
Telegram **privacy mode** setting (off, or the bot as admin) — that is separate
group configuration and explicitly NOT part of the confirmation.

## Confirm is transactional

`confirmGroupBinding` sets the claim first (collision ⇒ no artefacts) and rolls
EVERYTHING back on any later failure (write error, `disableChat`, token index):
group claim, binding file, start state (stays pending) and legacy claim.
`syncWorkspaceClaims` additionally reports registry errors as a return value
(`error`), which `ensurePoller` evaluates — an unmirrored claim does not start the
router.

## Reload health

`checkGroupHealth(cwd)` checks: binding exists (space-validated) → registry claim
matches (not disabled/ambiguous) → router state exists, is not `blocked` and has
no `lastError`, is fresh and the pid is alive (real `pidAlive`) → no
`my_chat_member` signal "the bot is no longer a member". States: `no-group`,
`binding-invalid`, `router-dead`, `router-blocked`, `bot-not-member`. A problem is
reported as a warning to the session; there is no silent fallback to the global
chat.

## Tools

| Tool | Change |
|---|---|
| `telegram_group_unbind` | removes the group binding (claim disabled + tombstone, legacy stays off, back to onboarding) |
| `telegram_group_confirm` | confirms the group proposal (pending + chatId + space + bot membership; admin rights not required) |
| `telegram_send` | target resolution as above; the legacy chat is rejected after a confirm |
| `telegram_invite_link` | default = group binding (before `TELEGRAM_CHAT_ID`) |
| `telegram_pairing_start` / `_confirm` | unchanged (the private chat flow stays) |

## Follow-up phases (deliberately not here)

Private invite QRs with `creates_join_request=true` (without `member_limit`), an
optional user id allowlist, an explicit owner override tool, auto approval of
join requests.

## Tests

`test/test-telegram-registry.mjs` (routing/claims/collision/token index/offset
decision), `test/test-telegram-groups.mjs` (token lifecycle, confirm gates,
legacy deactivation, unbind), `test/test-telegram-router.mjs` (routing,
default-deny, `/start` disambiguation, redelivery, skip backlog, health), group
blocks in `test/test-telegram-tools.mjs` and `test/test-telegram-autopair.mjs`,
`test/test-telegram-english.mjs` (language check for the telegram files).