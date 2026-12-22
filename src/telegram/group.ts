/**
 * pi-mux telegram — workspace groups: onboarding token, confirmation and
 * binding (spec docs/spec-telegram-groups.md).
 *
 * Approved user flow:
 *   1. The workspace creates a short-lived start-group token
 *      (`<cwd>/.mux/telegram-startgroup.json`, reuse/pending/lock like the
 *      private auto pairing) and shows link + QR as a chat message:
 *      https://t.me/<bot>?startgroup=<token>&admin=invite_users+delete_messages
 *   2. The user picks the (already existing) private group; Telegram then
 *      delivers `/start@<bot> <token>` IN THE GROUP CHAT — never
 *      `/startgroup@<bot>` as a command.
 *   3. The router recognises `/start <token>` through the global token hash
 *      index (startTokens) and proposes the group to the owning workspace.
 *   4. `telegram_group_confirm(chat_id)` checks pending + chatId + space +
 *      bot membership and writes the group binding
 *      (`<cwd>/.mux/telegram-group.json`).
 *   5. From then on only that chat is served; the previous legacy binding of
 *      this workspace (the global private chat) is EXPLICITLY disabled (registry
 *      claim disabled + `legacyDisabled` in the binding) so nothing silently
 *      continues into the global chat.
 *
 * `my_chat_member` updates are deliberately ONLY a health signal (bot added /
 * removed) and never a confirmation source.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { computeSpaceId } from "../message/session.ts";
import { tgApi } from "./api.ts";
import { acquireLock, releaseLockIfOwner } from "./lock.ts";
import { readWorkspacePairing } from "./shared.ts";
import { timingSafeEqual } from "node:crypto";
import {
  claimChat, disableChatResult, registerStartToken, removeStartToken, restoreChatClaim, readRegistry, defaultRegistryDir, tokenIndexHash,
  readStartTokenEntry, restoreStartToken,
  type ChatClaim,
} from "./registry.ts";

export const GROUP_START_TTL_MS = 10 * 60 * 1000;
/** Rights the deep link requests when joining the group. */
export const GROUP_START_ADMIN_PARAMS = "invite_users+delete_messages";

export type GroupStartState = {
  token?: string;
  expiresAt?: number;
  consumed?: boolean;
  pending?: boolean;
  chatId?: string;
  confirmed?: boolean;
};

export type GroupBinding = { space: string; chatId: string; kind: "group"; confirmedAt: string; legacyDisabled?: { chatId: string; disabledAt: string } };

function validId(v: unknown): string | null {
  const t = String(v ?? "").trim();
  return t && !/\s/.test(t) ? t : null;
}
function readJson(file: string): any {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}
function safeRead(file: string): string | null {
  try { return fs.readFileSync(file, "utf8"); } catch { return null; }
}
function writeJsonAtomic(file: string, data: unknown): void {
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

export function groupStartFile(cwd: string): string {
  return path.join(path.resolve(String(cwd ?? "")), ".mux", "telegram-startgroup.json");
}
export function groupBindingFile(cwd: string): string {
  return path.join(path.resolve(String(cwd ?? "")), ".mux", "telegram-group.json");
}
function groupStartLockFile(cwd: string): string {
  return path.join(path.resolve(String(cwd ?? "")), ".mux", "telegram-startgroup.lock");
}

export function readGroupStartState(cwd: string): GroupStartState | null {
  return readJson(groupStartFile(cwd));
}

// ─── Offboarding lock: disabled tombstones (survive registry rebuilds) ────────
// A reset that only DELETES the binding/pairing files is not a safe lock: an old
// `TELEGRAM_CHAT_ID`/allowlist env value would allow the chat again for an
// explicit chat_id. The lock therefore also exists as a workspace tombstone:
// `<cwd>/.mux/telegram-disabled-chats.json` with
//   { "chats": [{ "chatId": "424242", "reason": "user-reset" }] }
// `syncWorkspaceClaims` mirrors every entry on EVERY session start as a disabled
// claim (the reason is kept) — a registry rebuild does not re-enable the chat.
// Clearing it is deliberately an EXPLICIT action (remove the entry from the
// file; there is deliberately no tool for it).

export type DisabledChat = { chatId: string; reason: string };

export function disabledChatsFile(cwd: string): string {
  return path.join(path.resolve(String(cwd ?? "")), ".mux", "telegram-disabled-chats.json");
}

function validChatIdRef(v: unknown): string | null {
  const t = String(v ?? "").trim();
  return t && !/\s/.test(t) ? t : null;
}

/**
 * Read disabled tombstones. Invalid entries are SAFELY IGNORED
 * (missing/empty/oddly formatted chatId, no array, broken file) — the file never
 * crashes and never removes a lock.
 */
export function readDisabledChats(cwd: string): DisabledChat[] {
  const doc = readJson(disabledChatsFile(cwd));
  if (!doc || !Array.isArray(doc.chats)) return [];
  const out: DisabledChat[] = [];
  const seen = new Set<string>();
  for (const entry of doc.chats) {
    const chatId = validChatIdRef(entry && typeof entry === "object" ? (entry as any).chatId : null);
    if (!chatId || seen.has(chatId)) continue;
    seen.add(chatId);
    const reason = String((entry as any).reason ?? "").trim() || "user-reset";
    out.push({ chatId, reason });
  }
  return out;
}

/**
 * Set/extend a tombstone (atomic merge, dedup). Used by `unbindGroup`: a disabled
 * lock survives a registry rebuild and is mirrored as a disabled claim on every
 * session start. Removing it stays deliberately manual (the file) — no tool
 * lifts a lock silently.
 */
export function addDisabledChat(cwd: string, chatId: unknown, reason: string): boolean {
  const chat = validChatIdRef(chatId);
  if (!chat) return false;
  try {
    const doc = readJson(disabledChatsFile(cwd));
    const existing = doc && Array.isArray(doc.chats) ? doc.chats : [];
    const chats = existing
      .filter((e: any) => e && typeof e === "object" && validChatIdRef((e as any).chatId))
      .map((e: any) => ({ chatId: validChatIdRef((e as any).chatId)!, reason: String((e as any).reason ?? "user-reset") }));
    if (!chats.some((c) => c.chatId === chat)) chats.push({ chatId: chat, reason: String(reason || "user-reset") });
    writeJsonAtomic(disabledChatsFile(cwd), { chats });
    return true;
  } catch { return false; }
}

/** Is the chat locked by a tombstone? (read-only, never throws) */
export function disabledChatReason(cwd: string, chatId: unknown): string | null {
  const want = validChatIdRef(chatId);
  if (!want) return null;
  const hit = readDisabledChats(cwd).find((d) => d.chatId === want);
  return hit ? hit.reason : null;
}


/** Create a new start-group token (atomic; replaces an expired/consumed one). */
export function createGroupStart(cwd: string, ttlMs = GROUP_START_TTL_MS): { token: string; expiresAt: number } {
  const token = randomBytes(8).toString("hex");
  const expiresAt = Date.now() + ttlMs;
  writeJsonAtomic(groupStartFile(cwd), { token, expiresAt, consumed: false });
  return { token, expiresAt };
}

function sameToken(a: string, b: string): boolean {
  const x = Buffer.from(String(a ?? ""));
  const y = Buffer.from(String(b ?? ""));
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Formally valid token (not expired, not consumed) — pure check.
 *  Constant-time comparison (like the private pairing). */
export function peekGroupStart(cwd: string, token: unknown): boolean {
  const t = String(token ?? "").trim();
  const doc = readGroupStartState(cwd);
  if (!t || !doc?.token || doc.consumed || typeof doc.expiresAt !== "number" || Date.now() > doc.expiresAt) return false;
  return sameToken(doc.token, t);
}

/** Consume the token (call only after a successful proposal ingress). */
export function consumeGroupStart(cwd: string, token: unknown): boolean {
  const t = String(token ?? "").trim();
  const doc = readGroupStartState(cwd);
  if (!t || !doc?.token || doc.consumed || Date.now() > Number(doc.expiresAt ?? 0) || !sameToken(doc.token, t)) return false;
  writeJsonAtomic(groupStartFile(cwd), { ...doc, consumed: true });
  return true;
}

/** After a successful proposal: mark chatId as pending (confirm checks it). */
export function markGroupProposed(cwd: string, chatId: unknown): boolean {
  const chat = validId(chatId);
  const doc = readGroupStartState(cwd);
  if (!chat || !doc || doc.consumed !== true) return false;
  writeJsonAtomic(groupStartFile(cwd), { ...doc, chatId: chat, pending: true });
  return true;
}

/** Read the confirmed group binding — space-validated (foreign file ⇒ null). */
export function readGroupBinding(cwd: string, space?: string): GroupBinding | null {
  const doc = readJson(groupBindingFile(cwd));
  if (!doc || doc.kind !== "group" || typeof doc.chatId !== "string" || typeof doc.space !== "string") return null;
  const want = space ?? computeSpaceId(path.resolve(String(cwd ?? "")));
  if (doc.space !== want) return null;
  return doc as GroupBinding;
}

/**
 * Check bot MEMBERSHIP in a chat (getMe + getChatMember).
 * User decision: admin rights are NOT required — every status except
 * `left`/`kicked` (member, administrator, creator, …) counts as access.
 * API errors are fail-closed (no confirmation on suspicion), an empty status
 * counts as unverifiable as well.
 */
export async function checkGroupMembership(token: string, chatId: string): Promise<{ ok: boolean; member: boolean; error?: string }> {
  try {
    const me = await tgApi(token, "getMe");
    const botId = me?.ok ? me?.result?.id : null;
    if (!botId) return { ok: false, member: false, error: String(me?.error ?? "getMe fehlgeschlagen") };
    const r = await tgApi(token, "getChatMember", { chat_id: chatId, user_id: botId });
    if (!r?.ok) return { ok: false, member: false, error: String(r?.error ?? "getChatMember fehlgeschlagen") };
    const status = String(r?.result?.status ?? "");
    if (!status) return { ok: false, member: false, error: "getChatMember lieferte keinen Status" };
    return { ok: true, member: status !== "left" && status !== "kicked" };
  } catch (e: any) {
    return { ok: false, member: false, error: String(e?.message ?? e) };
  }
}

export type ConfirmResult = { ok: boolean; error?: string };

/**
 * Confirm the group binding. Checks: pending + chatId + space (computed from
 * cwd) + bot MEMBERSHIP (admin rights not required). Success writes the binding,
 * claims the chat in the registry (collision ⇒ deny) and DISABLES the previous
 * legacy binding of this workspace (inbound + outbound).
 */
export async function confirmGroupBinding(cwd: string, chatId: unknown, opts: {
  token?: string;
  membershipCheck?: (token: string, chatId: string) => Promise<{ ok: boolean; member: boolean; error?: string }>;
  space?: string;
  dir?: string;
  /** Test-Seams (Review): Schreibfehler injizieren + Registry-Nebeneffekte. */
  onWrite?: (file: string) => void;
  disableChatImpl?: (space: string, chatId: string, reason: string, dir: string) => "disabled" | "absent" | "failed";
  removeStartTokenImpl?: (token: string, dir: string) => boolean;
} = {}): Promise<ConfirmResult> {
  const chat = validId(chatId);
  const dir = opts.dir ?? defaultRegistryDir();
  const space = opts.space ?? computeSpaceId(path.resolve(String(cwd ?? "")));
  if (!chat) return { ok: false, error: "invalid chat_id" };
  const doc = readGroupStartState(cwd);
  if (!doc || doc.pending !== true || String(doc.chatId ?? "") !== chat) {
    return { ok: false, error: "no pending group proposal for this chat" };
  }
  const bindingFile = groupBindingFile(cwd);
  const startFile = groupStartFile(cwd);
  if (readGroupBinding(cwd, space)) return { ok: false, error: "group already confirmed for this workspace" };
  // The membership check is mandatory: without a bot token it cannot run ⇒
  // fail-closed (no confirmation on suspicion).
  const botToken = opts.token ?? process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken) return { ok: false, error: "TELEGRAM_BOT_TOKEN is missing — bot membership cannot be verified (fail-closed)" };
  const membershipCheck = opts.membershipCheck ?? ((t: string, c: string) => checkGroupMembership(t, c));
  const membership = await membershipCheck(botToken, chat);
  if (!membership.ok) return { ok: false, error: `cannot verify bot membership: ${membership.error}` };
  if (!membership.member) return { ok: false, error: "bot is not a member of that chat (left/kicked) — add it to the group first" };

  // Snapshots for the transactional rollback: claims, the RAW binding file
  // content (even for an invalid/old file),
  // start state AND the start token index entry.
  const prevGroupClaim: ChatClaim | null = readRegistry(dir).chats?.[chat] ?? null;
  const legacy = readWorkspacePairing(cwd, space);
  const legacySuperseded = !!legacy && legacy.chatId !== chat;
  const prevLegacyClaim: ChatClaim | null = legacySuperseded ? (readRegistry(dir).chats?.[legacy!.chatId] ?? null) : null;
  const prevBindingRaw: string | null = fs.existsSync(bindingFile) ? safeRead(bindingFile) : null;
  const prevStartEntry = doc.token ? readStartTokenEntry(doc.token, dir) : null;

  const rollback = (why: string): ConfirmResult => {
    // Reihenfolge: Registry (Claims + Token-Index) → Bindungs-Datei → Start-State.
    // Every result is checked: a failed restore must NOT count as
    // "unchanged" meldepflichtig sein.
    const failed: string[] = [];
    if (!restoreChatClaim(chat, prevGroupClaim, dir)) failed.push(`chat-claim ${chat}`);
    if (legacySuperseded && !restoreChatClaim(legacy!.chatId, prevLegacyClaim, dir)) failed.push(`legacy-claim ${legacy!.chatId}`);
    if (doc.token && !restoreStartToken(doc.token, prevStartEntry, dir)) failed.push("start-token-index");
    try {
      if (prevBindingRaw !== null) {
        // raw content back (atomically) instead of only checking that the file exists.
        const tmp = `${bindingFile}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
        fs.mkdirSync(path.dirname(bindingFile), { recursive: true });
        fs.writeFileSync(tmp, prevBindingRaw);
        fs.renameSync(tmp, bindingFile);
      } else {
        fs.rmSync(bindingFile, { force: true });
      }
    } catch { failed.push("binding-file"); }
    try { writeJsonAtomic(startFile, doc); } catch { failed.push("start-state"); }
    return failed.length === 0
      ? { ok: false, error: `group bind failed (${why}) — rolled back, chat and legacy binding unchanged` }
      : { ok: false, error: `group bind failed (${why}) — INCOMPLETE ROLLBACK (${failed.join(", ")}): state may have changed, please verify` };
  };

  // Set the claim FIRST: on a collision no binding artefact and no legacy
  // deactivation may be left behind (the chat stays as it was).
  const claim = claimChat(cwd, { space, chatId: chat, kind: "group", source: "group-binding" }, dir);
  if (!claim.ok && claim.reason === "collision") {
    return { ok: false, error: `chat ${chat} is claimed by another workspace (conflict — denied for everyone)` };
  }
  if (!claim.ok) return { ok: false, error: "registry claim failed — group not bound (retry)" };

  // Write phase — every failure rolls EVERYTHING back (claim, binding, start state, legacy).
  try {
    const legacyDisabled = legacySuperseded ? { chatId: legacy!.chatId, disabledAt: new Date().toISOString() } : undefined;
    opts.onWrite?.(bindingFile);
    writeJsonAtomic(bindingFile, {
      space, chatId: chat, kind: "group", confirmedAt: new Date().toISOString(), ...(legacyDisabled ? { legacyDisabled } : {}),
    });
    if (legacyDisabled) {
      // "absent" is not an error (there was no legacy claim); "failed" rolls back.
      const disable = opts.disableChatImpl ?? ((sp: string, id: string, reason: string, d: string) => disableChatResult(sp, id, reason, d));
      const disableRes = disable(space, legacyDisabled.chatId, "superseded-by-group", dir);
      if (disableRes !== "disabled" && disableRes !== "absent") throw new Error("legacy claim could not be disabled");
      opts.onWrite?.(bindingFile);
      writeJsonAtomic(bindingFile, { space, chatId: chat, kind: "group", confirmedAt: new Date().toISOString(), legacyDisabled });
    }
    opts.onWrite?.(startFile);
    writeJsonAtomic(startFile, { ...doc, pending: false, confirmed: true, chatId: chat });
    const remove = opts.removeStartTokenImpl ?? ((tk: string, d: string) => removeStartToken(tk, d));
    if (doc.token && remove(doc.token, dir) !== true) throw new Error("start token index could not be cleared");
  } catch (e: any) {
    return rollback(String(e?.message ?? e));
  }
  return { ok: true };
}

export type EnsureGroupResult = {
  status: "confirmed" | "pending" | "link" | "token-only" | "skip" | "error";
  link?: string;
  token?: string;
  expiresAt?: number;
  chatId?: string;
  reason?: string;
};

/**
 * Make sure the start-group link exists (reuse/pending/lock like the private
 * auto pairing): a valid open token is reused, an open proposal is never
 * overwritten, expired tokens are recreated. The token hash goes into the
 * registry (the raw token stays local).
 */
export async function ensureGroupStart(cwd: string, opts?: {
  token?: string;
  getUsername?: () => Promise<string | null>;
  alive?: (p: number) => boolean;
  now?: () => number;
  dir?: string;
  lockDir?: string;
}): Promise<EnsureGroupResult> {
  const now = opts?.now ?? (() => Date.now());
  const dir = opts?.dir ?? defaultRegistryDir();
  const space = computeSpaceId(path.resolve(String(cwd ?? "")));
  try {
    const binding = readGroupBinding(cwd, space);
    if (binding) return { status: "confirmed", chatId: binding.chatId };
    const lock = acquireLock(groupStartLockFile(cwd), { pid: process.pid, ts: now(), cwd: path.resolve(String(cwd ?? "")) }, opts?.alive);
    if (!lock.acquired) return { status: "skip", reason: `startgroup-Lock gehalten (pid ${lock.holder?.pid ?? "?"})` };
    try {
      const st = readGroupStartState(cwd);
      const open = !!st?.token && !st.consumed && typeof st.expiresAt === "number" && now() <= st.expiresAt;
      if (st?.pending) return { status: "pending", token: st.token, expiresAt: st.expiresAt, chatId: st.chatId };
      let token = st?.token;
      let expiresAt = st?.expiresAt;
      if (!open || !token) {
        const created = createGroupStart(cwd);
        token = created.token; expiresAt = created.expiresAt;
      }
      const indexed = registerStartToken(token!, cwd, space, Math.max(1000, Number(expiresAt) - Date.now()), dir);
      if (!indexed) {
        // Without a registry entry the link would not be routable → show no link.
        return { status: "error", reason: "registry claim failed — the link would not be routable" };
      }
      const getUsername = opts?.getUsername ?? (async () => {
        const botToken = opts?.token ?? process.env.TELEGRAM_BOT_TOKEN;
        return botToken ? (await import("./api.ts")).getBotUsername(botToken) : null;
      });
      const username = await getUsername();
      if (!username) return { status: "token-only", token, expiresAt, reason: "getMe unreachable" };
      return {
        status: "link", token, expiresAt,
        link: `https://t.me/${username}?startgroup=${token}&admin=${GROUP_START_ADMIN_PARAMS}`,
      };
    } finally {
      releaseLockIfOwner(groupStartLockFile(cwd), process.pid);
    }
  } catch (e: any) {
    return { status: "error", reason: String(e?.message ?? e) };
  }
}

export type GroupChatDetails = {
  link?: string;
  token?: string;
  expiresAt?: number;
  qr?: string;
  qrError?: string;
  isTokenOnly?: boolean;
  chatId?: string;
};

/** Display state for the chat message (the model content stays token-free). */
export type GroupOnboardingState =
  | { kind: "confirmed"; chatId: string }
  | { kind: "pending"; chatId?: string }
  | { kind: "link"; link: string; expiresAt?: number; qr?: string; qrError?: string }
  | { kind: "token-only"; token: string; expiresAt?: number }
  | { kind: "hidden"; reason?: string };

export async function groupOnboardingState(cwd: string, opts?: {
  token?: string;
  getUsername?: () => Promise<string | null>;
  now?: () => number;
  dir?: string;
  qr?: (link: string) => Promise<{ ok: boolean; qr?: string; error?: string }>;
}): Promise<GroupOnboardingState> {
  const space = computeSpaceId(path.resolve(String(cwd ?? "")));
  const binding = readGroupBinding(cwd, space);
  if (binding) return { kind: "confirmed", chatId: binding.chatId };
  const r = await ensureGroupStart(cwd, opts);
  if (r.status === "pending") return { kind: "pending", chatId: r.chatId };
  if (r.status === "link" && r.link) {
    const qrFn = opts?.qr ?? (async (link: string) => (await import("./qr.ts")).generatePairingQr(link));
    const qr = await qrFn(r.link);
    return qr.ok && qr.qr
      ? { kind: "link", link: r.link, expiresAt: r.expiresAt, qr: qr.qr }
      : { kind: "link", link: r.link, expiresAt: r.expiresAt, qrError: qr.error };
  }
  if (r.status === "token-only") return { kind: "token-only", token: r.token!, expiresAt: r.expiresAt };
  return { kind: "hidden", reason: r.reason };
}

/** Outbound/inbound view of a workspace on its (legacy) chat. */
/** Short reference for diagnostics: the token hash (never the raw token). */
export function startTokenHashRef(cwd: string): string | null {
  const st = readGroupStartState(cwd);
  return st?.token ? tokenIndexHash(st.token) : null;
}

export function legacyStatus(cwd: string, space?: string): { legacyChatId: string | null; groupChatId: string | null; legacyDisabled: boolean } {
  const s = space ?? computeSpaceId(path.resolve(String(cwd ?? "")));
  const legacy = readWorkspacePairing(cwd, s);
  const binding = readGroupBinding(cwd, s);
  // Disabled applies both through the group binding (superseded) and through a
  // tombstone (e.g. after unbindGroup) — neither is a fallback path.
  const tombstoned = !!legacy && !!disabledChatReason(cwd, legacy.chatId);
  return {
    legacyChatId: legacy?.chatId ?? null,
    groupChatId: binding?.chatId ?? null,
    legacyDisabled: (!!binding && !!legacy && legacy.chatId !== binding.chatId) || tombstoned,
  };
}

export type UnbindResult = { ok: boolean; chatId?: string; error?: string; note?: string };

/**
 * Remove the workspace's group binding (offboarding).
 *
 * Bewusste Entscheidungen:
 *  - the registry claim is **disabled**, not deleted (`disableChatResult` with
 *    reason `unbound`): a deleted claim would let a foreign workspace take the
 *    chat over immediately. Disabled + tombstone prevent that even after a
 *    registry rebuild.
 *  - additionally a disabled tombstone (`.mux/telegram-disabled-chats.json`,
 *    reason `unbound`) so the lock survives on a file basis.
 *  - the legacy binding (`.mux/telegram-workspace.json`) is NOT deleted and NOT
 *    re-enabled: its chat gets a tombstone (`unbound-legacy`) — after unbinding
 *    there is no silent fallback to the old global chat.
 *  - the binding and start files are removed and the start token index entry is
 *    cleared → the workspace is back in the onboarding state (/reload shows the
 *    group link again).
 */
export function unbindGroup(cwd: string, opts: { dir?: string; space?: string; chatId?: unknown } = {}): UnbindResult {
  const dir = opts.dir ?? defaultRegistryDir();
  const space = opts.space ?? computeSpaceId(path.resolve(String(cwd ?? "")));
  const binding = readGroupBinding(cwd, space);
  if (!binding) return { ok: false, error: "no group binding for this workspace" };
  const want = validId(opts.chatId);
  if (want && want !== binding.chatId) return { ok: false, error: `chat ${want} is not the bound group (${binding.chatId})` };
  const chatId = binding.chatId;
  const startState = readGroupStartState(cwd);

  // 1) Disable the registry claim (do not delete — no foreign takeover).
  const claimRes = disableChatResult(space, chatId, "unbound", dir);
  // 2) File-based tombstone (survives registry rebuilds).
  addDisabledChat(cwd, chatId, "unbound");
  // 3) Legacy-Bindung bleibt deaktiviert (kein automatischer Fallback).
  const legacy = readWorkspacePairing(cwd, space);
  if (legacy && legacy.chatId !== chatId) {
    addDisabledChat(cwd, legacy.chatId, "unbound-legacy");
    disableChatResult(space, legacy.chatId, "unbound-legacy", dir);
  }
  // 4) Remove the binding + start state, clear the token index.
  try {
    fs.rmSync(groupBindingFile(cwd), { force: true });
    fs.rmSync(groupStartFile(cwd), { force: true });
  } catch (e: any) {
    return { ok: false, error: `binding files could not be removed: ${String(e?.message ?? e)}` };
  }
  if (startState?.token) removeStartToken(startState.token, dir);

  return {
    ok: true, chatId,
    ...(claimRes === "failed" ? { note: "chat claim belongs to another workspace or is ambiguous — it was left untouched (only the local binding and the tombstones were written)" } : {}),
  };
}

export function syncWorkspaceClaims(cwd: string, opts: { dir?: string; space?: string } = {}): ClaimSyncResult {
  const dir = opts.dir ?? defaultRegistryDir();
  const space = opts.space ?? computeSpaceId(path.resolve(String(cwd ?? "")));
  const out: ClaimSyncResult = { space };
  const binding = readGroupBinding(cwd, space);
  if (binding) {
    const res = claimChat(cwd, { space, chatId: binding.chatId, kind: "group", source: "group-binding" }, dir);
    out.group = binding.chatId;
    if (!res.ok && res.reason === "collision") out.collision = true;
    if (!res.ok && !res.reason) out.error = `group claim failed for ${binding.chatId}`;
  }
  const legacy = readWorkspacePairing(cwd, space);
  if (legacy && legacy.chatId !== binding?.chatId) {
    // A legacy deactivation documented in the binding is RESPECTED — a session
    // start does not re-enable a disabled chat.
    const superseded = binding?.legacyDisabled?.chatId === legacy.chatId;
    const res = claimChat(cwd, {
      space, chatId: legacy.chatId, kind: "private", source: "workspace-file",
      disabled: !!superseded, ...(superseded ? { disabledReason: "superseded-by-group" } : {}),
    }, dir);
    out.legacy = legacy.chatId;
    if (!res.ok && res.reason === "collision") out.collision = true;
    if (!res.ok && !res.reason) out.error = `legacy claim failed for ${legacy.chatId}`;
  }
  // Offboarding lock: disabled tombstones are mirrored as disabled claims on
  // EVERY session start (the reason is kept). A registry rebuild or an old env
  // value does NOT re-enable the chat that way; `claimChat` never lifts an
  // existing disabled claim silently (`disabled !== false`).
  const tombstones = readDisabledChats(cwd);
  if (tombstones.length) {
    const mirrored: string[] = [];
    for (const t of tombstones) {
      if (t.chatId === binding?.chatId) continue; // the group is already claimed above
      const res = claimChat(cwd, { space, chatId: t.chatId, kind: "private", source: "workspace-file", disabled: true, disabledReason: t.reason }, dir);
      mirrored.push(t.chatId);
      if (!res.ok && res.reason === "collision") out.collision = true;
      if (!res.ok && !res.reason) out.error = `disabled claim failed for ${t.chatId}`;
    }
    out.disabled = mirrored;
  }
  return out;
}
