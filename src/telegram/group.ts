/**
 * pi-mux telegram — Workspace-Gruppen: Onboarding-Token, Bestätigung und
 * Bindung (Spec docs/spec-telegram-groups.md).
 *
 * Flow (vom User genehmigt):
 *   1. Workspace erzeugt einen kurzlebigen Start-Group-Token
 *      (`<cwd>/.mux/telegram-startgroup.json`, reuse/pending/lock wie das
 *      private Auto-Pairing) und zeigt Link + QR als Chat-Nachricht:
 *      https://t.me/<bot>?startgroup=<token>&admin=invite_users+delete_messages
 *   2. Der User wählt die (bereits existierende) private Gruppe; Telegram
 *      liefert daraufhin `/start@<bot> <token>` IM GRUPPENCHAT — niemals
 *      `/startgroup@<bot>` als Befehl.
 *   3. Der Router erkennt `/start <token>` über den globalen Token-Hash-Index
 *      (startTokens) und schlägt dem Owner-Workspace die Gruppe vor.
 *   4. `telegram_group_confirm(chat_id)` prüft pending + chatId + Space +
 *      Bot-Mitgliedschaft und schreibt die Gruppen-Bindung
 *      (`<cwd>/.mux/telegram-group.json`).
 *   5. Ab dann gilt: nur dieser Chat wird beliefert; die bisherige Legacy-
 *      Bindung dieses Workspaces (globaler privater Chat) wird AUSDRÜCKLICH
 *      deaktiviert (Registry-Claim disabled + `legacyDisabled` in der
 *      Bindung), damit kein Weiterlaufen in den globalen Chat passiert.
 *
 * `my_chat_member`-Updates sind bewusst NUR ein Health-Signal (Bot hinzugefügt
 * / entfernt) und niemals eine Bestätigungsquelle.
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
/** Rechte, die der Deep-Link beim Gruppen-Beitreten anfordert. */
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

// ─── Offboarding-Sperre: disabled-Tombstones (überleben Registry-Rebuilds) ────
// Ein Reset, der nur die Bindungs-/Pairing-Dateien LÖSCHT, ist keine sichere
// Sperre: ein alter `TELEGRAM_CHAT_ID`/Allowlist-Env-Wert würde den Chat bei
// expliziter chat_id wieder erlauben. Deshalb liegt die Sperre zusätzlich als
// Workspace-Tombstone vor: `<cwd>/.mux/telegram-disabled-chats.json` mit
//   { "chats": [{ "chatId": "424242", "reason": "user-reset" }] }
// `syncWorkspaceClaims` spiegelt jeden Eintrag bei JEDEM Session-Start als
// disabled-Claim (Reason bleibt erhalten) — ein Registry-Rebuild reaktiviert
// den Chat nicht. Freigabe ist bewusst eine EXPLIZITE Handlung (Eintrag aus der
// Datei entfernen; es gibt bewusst kein Tool dafür).

export type DisabledChat = { chatId: string; reason: string };

export function disabledChatsFile(cwd: string): string {
  return path.join(path.resolve(String(cwd ?? "")), ".mux", "telegram-disabled-chats.json");
}

function validChatIdRef(v: unknown): string | null {
  const t = String(v ?? "").trim();
  return t && !/\s/.test(t) ? t : null;
}

/**
 * Disabled-Tombstones lesen. Ungültige Einträge werden SICHER IGNORIERT
 * (fehlende/leere/fremd formatierte chatId, kein Array, kaputte Datei) — die
 * Datei kippt nie und entfernt niemals eine Sperre.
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
 * Tombstone setzen/ergänzen (atomic merge, dedup). Wird von `unbindGroup`
 * benutzt: eine Disabled-Sperre überlebt einen Registry-Rebuild und wird bei
 * jedem Session-Start als disabled-Claim gespiegelt. Entfernen bleibt bewusst
 * nur manuell (Datei) — kein Tool hebt eine Sperre still auf.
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

/** Ist der Chat durch einen Tombstone gesperrt? (rein lesend, nie werfen) */
export function disabledChatReason(cwd: string, chatId: unknown): string | null {
  const want = validChatIdRef(chatId);
  if (!want) return null;
  const hit = readDisabledChats(cwd).find((d) => d.chatId === want);
  return hit ? hit.reason : null;
}


/** Neuen Start-Group-Token erzeugen (atomic; ersetzt einen abgelaufenen/consumed). */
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

/** Formal gültiger Token (nicht abgelaufen, nicht consumiert) — reine Prüfung.
 *  Vergleich konstant Zeit (wie das private Pairing). */
export function peekGroupStart(cwd: string, token: unknown): boolean {
  const t = String(token ?? "").trim();
  const doc = readGroupStartState(cwd);
  if (!t || !doc?.token || doc.consumed || typeof doc.expiresAt !== "number" || Date.now() > doc.expiresAt) return false;
  return sameToken(doc.token, t);
}

/** Token consumieren (erst nach erfolgreichem Proposal-Ingress aufrufen). */
export function consumeGroupStart(cwd: string, token: unknown): boolean {
  const t = String(token ?? "").trim();
  const doc = readGroupStartState(cwd);
  if (!t || !doc?.token || doc.consumed || Date.now() > Number(doc.expiresAt ?? 0) || !sameToken(doc.token, t)) return false;
  writeJsonAtomic(groupStartFile(cwd), { ...doc, consumed: true });
  return true;
}

/** Nach erfolgreichem Proposal: chatId als pending markieren (Confirm prüft das). */
export function markGroupProposed(cwd: string, chatId: unknown): boolean {
  const chat = validId(chatId);
  const doc = readGroupStartState(cwd);
  if (!chat || !doc || doc.consumed !== true) return false;
  writeJsonAtomic(groupStartFile(cwd), { ...doc, chatId: chat, pending: true });
  return true;
}

/** Bestätigte Gruppen-Bindung lesen — space-validiert (fremde Datei ⇒ null). */
export function readGroupBinding(cwd: string, space?: string): GroupBinding | null {
  const doc = readJson(groupBindingFile(cwd));
  if (!doc || doc.kind !== "group" || typeof doc.chatId !== "string" || typeof doc.space !== "string") return null;
  const want = space ?? computeSpaceId(path.resolve(String(cwd ?? "")));
  if (doc.space !== want) return null;
  return doc as GroupBinding;
}

/**
 * Bot-MITGLIEDSCHAFT in einem Chat prüfen (getMe + getChatMember).
 * User-Entscheid: Admin-Rechte sind NICHT erforderlich — jeder Status außer
 * `left`/`kicked` (member, administrator, creator, …) gilt als Zugriff.
 * API-Fehler sind fail-closed (kein Confirm auf Verdacht), ein leerer Status
 * zählt ebenfalls als nicht prüfbar.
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
 * Gruppen-Bindung bestätigen. Prüft: pending + chatId + Space (aus cwd
 * berechnet) + Bot-MITGLIEDSCHAFT (Admin-Rechte nicht erforderlich). Erfolg
 * schreibt die Bindung, claimt den Chat im
 * Registry (Kollision ⇒ deny) und DEAKTIVIERT die bisherige Legacy-Bindung
 * dieses Workspaces (inbound + outbound).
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
  // Die Mitgliedschaftsprüfung ist Pflicht: ohne Bot-Token kann sie nicht laufen
  // ⇒ fail-closed (kein Bestätigen auf Verdacht).
  const botToken = opts.token ?? process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken) return { ok: false, error: "TELEGRAM_BOT_TOKEN fehlt — Bot-Mitgliedschaft kann nicht geprüft werden (fail-closed)" };
  const membershipCheck = opts.membershipCheck ?? ((t: string, c: string) => checkGroupMembership(t, c));
  const membership = await membershipCheck(botToken, chat);
  if (!membership.ok) return { ok: false, error: `cannot verify bot membership: ${membership.error}` };
  if (!membership.member) return { ok: false, error: "bot is not a member of that chat (left/kicked) — add it to the group first" };

  // Snapshots für den transaktionalen Rollback (Review-Punkt 2 + Punkt 3):
  // Claims, ROHER Bindungs-Dateiinhalt (auch bei ungültiger/alte Datei),
  // Start-State UND der Start-Token-Index-Eintrag.
  const prevGroupClaim: ChatClaim | null = readRegistry(dir).chats?.[chat] ?? null;
  const legacy = readWorkspacePairing(cwd, space);
  const legacySuperseded = !!legacy && legacy.chatId !== chat;
  const prevLegacyClaim: ChatClaim | null = legacySuperseded ? (readRegistry(dir).chats?.[legacy!.chatId] ?? null) : null;
  const prevBindingRaw: string | null = fs.existsSync(bindingFile) ? safeRead(bindingFile) : null;
  const prevStartEntry = doc.token ? readStartTokenEntry(doc.token, dir) : null;

  const rollback = (why: string): ConfirmResult => {
    // Reihenfolge: Registry (Claims + Token-Index) → Bindungs-Datei → Start-State.
    // Jede Rückgabe wird geprüft: ein fehlgeschlagener Restore darf NICHT als
    // "unchanged" meldepflichtig sein.
    const failed: string[] = [];
    if (!restoreChatClaim(chat, prevGroupClaim, dir)) failed.push(`chat-claim ${chat}`);
    if (legacySuperseded && !restoreChatClaim(legacy!.chatId, prevLegacyClaim, dir)) failed.push(`legacy-claim ${legacy!.chatId}`);
    if (doc.token && !restoreStartToken(doc.token, prevStartEntry, dir)) failed.push("start-token-index");
    try {
      if (prevBindingRaw !== null) {
        // ROHEN Inhalt zurück (atomisch), statt bloß zu prüfen, ob die Datei existiert.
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
      : { ok: false, error: `group bind failed (${why}) — ROLLBACK UNVOLLSTÄNDIG (${failed.join(", ")}): Zustand kann geändert sein, bitte prüfen` };
  };

  // Claim ZUERCH setzen: bei einer Kollision darf KEIN Bindungs-Artefakt und
  // keine Legacy-Deaktivierung zurückbleiben (der Chat bleibt wie er war).
  const claim = claimChat(cwd, { space, chatId: chat, kind: "group", source: "group-binding" }, dir);
  if (!claim.ok && claim.reason === "collision") {
    return { ok: false, error: `chat ${chat} is claimed by another workspace (conflict — denied for everyone)` };
  }
  if (!claim.ok) return { ok: false, error: "registry claim failed — group not bound (retry)" };

  // Schreibphase — jeder Fehlschlag rollt ALLES zurück (Claim, Bindung, Start-State, Legacy).
  try {
    const legacyDisabled = legacySuperseded ? { chatId: legacy!.chatId, disabledAt: new Date().toISOString() } : undefined;
    opts.onWrite?.(bindingFile);
    writeJsonAtomic(bindingFile, {
      space, chatId: chat, kind: "group", confirmedAt: new Date().toISOString(), ...(legacyDisabled ? { legacyDisabled } : {}),
    });
    if (legacyDisabled) {
      // "absent" ist kein Fehler (es gab keinen Legacy-Claim); "failed" rollt zurück.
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
 * Start-Group-Link sicherstellen (reuse/pending/lock wie das private
 * Auto-Pairing): gültiger offener Token wird wiederverwendet, eine offene
 * Proposal nie überschrieben, abgelaufene Tokens neu erzeugt. Der Token-Hash
 * landet im Registry (Roh-Token bleibt lokal).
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
        // Ohne Registry-Eintrag wäre der Link nicht routbar → kein Link anzeigen.
        return { status: "error", reason: "Registry-Claim fehlgeschlagen — Link wäre nicht routbar" };
      }
      const getUsername = opts?.getUsername ?? (async () => {
        const botToken = opts?.token ?? process.env.TELEGRAM_BOT_TOKEN;
        return botToken ? (await import("./api.ts")).getBotUsername(botToken) : null;
      });
      const username = await getUsername();
      if (!username) return { status: "token-only", token, expiresAt, reason: "getMe nicht erreichbar" };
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

/** Anzegezustand für die Chat-Nachricht (Modell-Content bleibt tokenfrei). */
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

/** Outbound-/Inbound-Sicht eines Workspaces auf seinen (Legacy-)Chat. */
/** Kurzfaktor für Diagnosen: Token-Hash (nie der Roh-Token). */
export function startTokenHashRef(cwd: string): string | null {
  const st = readGroupStartState(cwd);
  return st?.token ? tokenIndexHash(st.token) : null;
}

export function legacyStatus(cwd: string, space?: string): { legacyChatId: string | null; groupChatId: string | null; legacyDisabled: boolean } {
  const s = space ?? computeSpaceId(path.resolve(String(cwd ?? "")));
  const legacy = readWorkspacePairing(cwd, s);
  const binding = readGroupBinding(cwd, s);
  // Disabled gilt sowohl durch die Gruppen-Bindung (superseded) als auch durch
  // einen Tombstone (z.B. nach unbindGroup) — beides ist kein Fallback-Pfad.
  const tombstoned = !!legacy && !!disabledChatReason(cwd, legacy.chatId);
  return {
    legacyChatId: legacy?.chatId ?? null,
    groupChatId: binding?.chatId ?? null,
    legacyDisabled: (!!binding && !!legacy && legacy.chatId !== binding.chatId) || tombstoned,
  };
}

export type UnbindResult = { ok: boolean; chatId?: string; error?: string; note?: string };

/**
 * Gruppen-Bindung des Workspaces aufheben (Offboarding).
 *
 * Bewusste Entscheidungen:
 *  - Der Registry-Claim wird **deaktiviert**, nicht gelöscht (`disableChatResult`
 *    mit Reason `unbound`): ein gelöschter Claim würde es einem fremden Workspace
 *    ermöglichen, den Chat sofort zu übernehmen. Disabled + Tombstone verhindern
 *    das auch nach einem Registry-Rebuild.
 *  - zusätzlich ein Disabled-Tombstone (`.mux/telegram-disabled-chats.json`,
 *    Reason `unbound`), damit die Sperre Datei-basiert überlebt.
 *  - Die Legacy-Bindung (`.mux/telegram-workspace.json`) wird NICHT gelöscht und
 *    NICHT re-aktiviert: ihr Chat bekommt einen Tombstone (`unbound-legacy`) —
 *    es gibt nach dem Unbind keinen stillen Fallback auf den alten globalen Chat.
 *  - Bindungs- und Start-Datei werden entfernt, der Start-Token-Index-Eintrag
 *    geraumt → der Workspace ist wieder im Onboarding-Zustand (/reload zeigt
 *    den Gruppen-Link erneut).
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

  // 1) Registry-Claim deaktivieren (nicht löschen — keine fremde Übernahme).
  const claimRes = disableChatResult(space, chatId, "unbound", dir);
  // 2) Datei-basierter Tombstone (überlebt Registry-Rebuilds).
  addDisabledChat(cwd, chatId, "unbound");
  // 3) Legacy-Bindung bleibt deaktiviert (kein automatischer Fallback).
  const legacy = readWorkspacePairing(cwd, space);
  if (legacy && legacy.chatId !== chatId) {
    addDisabledChat(cwd, legacy.chatId, "unbound-legacy");
    disableChatResult(space, legacy.chatId, "unbound-legacy", dir);
  }
  // 4) Bindung + Start-State entfernen, Token-Index räumen.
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
    // Eine in der Bindung dokumentierte Legacy-Deaktivierung wird RESPEKTIERT —
    // ein Session-Start re-enabled keinen deaktivierten Chat.
    const superseded = binding?.legacyDisabled?.chatId === legacy.chatId;
    const res = claimChat(cwd, {
      space, chatId: legacy.chatId, kind: "private", source: "workspace-file",
      disabled: !!superseded, ...(superseded ? { disabledReason: "superseded-by-group" } : {}),
    }, dir);
    out.legacy = legacy.chatId;
    if (!res.ok && res.reason === "collision") out.collision = true;
    if (!res.ok && !res.reason) out.error = `legacy claim failed for ${legacy.chatId}`;
  }
  // Offboarding-Sperre: disabled-Tombstones werden bei JEDEM Session-Start als
  // disabled-Claim gespiegelt (Reason erhalten). Ein Registry-Rebuild oder ein
  // alter Env-Wert reaktiviert den Chat dadurch NICHT; `claimChat` hebt einen
  // bestehenden disabled-Claim nie still auf (`disabled !== false`).
  const tombstones = readDisabledChats(cwd);
  if (tombstones.length) {
    const mirrored: string[] = [];
    for (const t of tombstones) {
      if (t.chatId === binding?.chatId) continue; // die Gruppe ist bereits oben geclaimt
      const res = claimChat(cwd, { space, chatId: t.chatId, kind: "private", source: "workspace-file", disabled: true, disabledReason: t.reason }, dir);
      mirrored.push(t.chatId);
      if (!res.ok && res.reason === "collision") out.collision = true;
      if (!res.ok && !res.reason) out.error = `disabled claim failed for ${t.chatId}`;
    }
    out.disabled = mirrored;
  }
  return out;
}
