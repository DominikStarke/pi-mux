/**
 * pi-mux telegram — shared pure helpers (no pi, no typebox, testable
 * standalone). Used by the poller process (src/telegram/poller.ts) AND the tool
 * process (src/tools/telegram.ts) — ONE implementation, so allowlist/replies/
 * pairing are genuinely shared between both processes.
 *
 * Everything is atomic (tmp + rename) and never throws (error => empty/false),
 * like rooms.ts.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

// ─── Secret redaction (pattern from tools/telegram.ts, shared here) ────────

/** Replace a secret inside a message with [redacted] (split/join). */
export function redactSecret(secret: string | undefined | null, msg: string): string {
  if (!secret) return msg;
  return msg.split(String(secret)).join("[redacted]");
}

/** Deterministic short hash of a token (for global lock files — the token
 *  itself NEVER ends up in a file name or content). */
export function tokenHash(token: string): string {
  return createHash("sha256").update(String(token)).digest("hex").slice(0, 16);
}

// ─── Atomic-IO-Basis ─────────────────────────────────────────────────────────

function readJson(file: string): any {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

function atomicWrite(file: string, data: unknown): void {
  const tmp = `${file}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

// ─── Allowlist (only EXPLICITLY configured chats — never "most recent") ──────
// Sources: env TELEGRAM_ALLOWED_CHATS (comma separated), env TELEGRAM_CHAT_ID
// (default target) + confirmed pairing chats in <cwd>/.mux/telegram-allowlist.json.

export function allowlistFile(cwd: string): string {
  return path.join(cwd, ".mux", "telegram-allowlist.json");
}

/** All allowed chat ids (env + file), de-duplicated. Live env read. */
export function allowedChats(cwd: string): string[] {
  const set = new Set<string>();
  for (const src of [process.env.TELEGRAM_ALLOWED_CHATS, process.env.TELEGRAM_CHAT_ID]) {
    for (const part of String(src ?? "").split(",")) {
      const t = part.trim();
      if (t) set.add(t);
    }
  }
  const doc = readJson(allowlistFile(cwd));
  if (Array.isArray(doc?.chats)) {
    for (const c of doc.chats) {
      const t = String(c ?? "").trim();
      if (t) set.add(t);
    }
  }
  return [...set];
}

/** Chat id shape: a number (negative for groups/channels) or a string without whitespace. */
function validChatId(chatId: unknown): string | null {
  const t = String(chatId ?? "").trim();
  if (!t || /\s/.test(t)) return null;
  return t;
}

export function isChatAllowed(cwd: string, chatId: unknown): boolean {
  const t = validChatId(chatId);
  return !!t && allowedChats(cwd).includes(t);
}

/** Allow a chat permanently (after pairing confirmation). Atomic merge. */
export function addChatToAllowlist(cwd: string, chatId: unknown): { ok: boolean; error?: string } {
  const t = validChatId(chatId);
  if (!t) return { ok: false, error: "invalid chat_id" };
  const file = allowlistFile(cwd);
  const doc = readJson(file) ?? { chats: [] };
  const chats: string[] = Array.isArray(doc.chats) ? doc.chats.map(String) : [];
  if (!chats.includes(t)) chats.push(t);
  chats.sort();
  atomicWrite(file, { chats });
  return { ok: true };
}

// ─── Reply mapping (ONE file, shared by tool + poller) ───────────────────────
// <cwd>/.mux/telegram-replies.json = { entries: { "<chat_id>:<message_id>": {chat_id, ts} } }
// IMPORTANT: a Telegram message_id is only unique PER CHAT — the key is
// therefore chat_id+message_id; resolve checks the chat explicitly (no guessing
// about globally unique ids). The poller records incoming, the tool outgoing
// messages.

export const REPLIES_TTL_MS = 24 * 60 * 60 * 1000;
export const REPLIES_MAX = 200;

export function repliesFile(cwd: string): string {
  return path.join(cwd, ".mux", "telegram-replies.json");
}

function replyKey(chatId: string, messageId: unknown): string | null {
  const chat = validChatId(chatId);
  const id = String(messageId ?? "").trim();
  if (!chat || !id) return null;
  return `${chat}:${id}`;
}

export function recordReply(cwd: string, chatId: unknown, messageId: unknown): void {
  const key = replyKey(String(chatId ?? ""), messageId);
  if (!key) return;
  const file = repliesFile(cwd);
  const doc = readJson(file) ?? { entries: {} };
  const entries: Record<string, { chat_id: string; ts: number }> =
    doc.entries && typeof doc.entries === "object" ? doc.entries : {};
  entries[key] = { chat_id: validChatId(chatId)!, ts: Date.now() };
  // TTL prune + cap (oldest first).
  const cutoff = Date.now() - REPLIES_TTL_MS;
  let keys = Object.keys(entries).filter((k) => (entries[k]?.ts ?? 0) >= cutoff);
  keys.sort((a, b) => (entries[a].ts - entries[b].ts));
  while (keys.length > REPLIES_MAX) {
    const drop = keys.shift()!;
    delete entries[drop];
  }
  atomicWrite(file, { entries });
}

/** Resolve ONLY for the given chat (chat-scoped, no global uniqueness). */
export function resolveReply(cwd: string, chatId: unknown, messageId: unknown): string | null {
  const key = replyKey(String(chatId ?? ""), messageId);
  if (!key) return null;
  const doc = readJson(repliesFile(cwd));
  const e = doc?.entries?.[key];
  if (!e || typeof e.ts !== "number" || Date.now() - e.ts > REPLIES_TTL_MS) return null;
  return validChatId(e.chat_id);
}

// ─── Pairing (random short-lived token; confirmation stays mandatory) ────────
// <cwd>/.mux/telegram-pairing.json = { token, expiresAt, consumed }
// The poller only makes the exception before the allowlist rejection for a
// valid (not expired, not consumed) token and consumes the entry.

export const PAIRING_TTL_MS = 10 * 60 * 1000;

export function pairingFile(cwd: string): string {
  return path.join(cwd, ".mux", "telegram-pairing.json");
}

export function createPairing(cwd: string, ttlMs: number = PAIRING_TTL_MS): { token: string; expiresAt: number } {
  const token = randomBytes(8).toString("hex");
  const expiresAt = Date.now() + ttlMs;
  atomicWrite(pairingFile(cwd), { token, expiresAt, consumed: false });
  return { token, expiresAt };
}

/** True ONLY when: an entry exists, the token matches (constant time), it is
 *  neither expired nor consumed. PURE check (no write) — the poller consumes
 *  only AFTER a successful ingress (retry-safe). */
export function peekPairing(cwd: string, token: unknown): boolean {
  const t = String(token ?? "").trim();
  if (!t) return false;
  const doc = readJson(pairingFile(cwd));
  if (!doc || doc.consumed || typeof doc.expiresAt !== "number" || Date.now() > doc.expiresAt) return false;
  const a = Buffer.from(String(doc.token ?? ""));
  const b = Buffer.from(t);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Mark the entry as consumed (atomic) — call only after a successful delivery.
 *  True when it was consumed. */
export function consumePairing(cwd: string, token: unknown): boolean {
  const t = String(token ?? "").trim();
  if (!t) return false;
  const file = pairingFile(cwd);
  const doc = readJson(file);
  if (!doc || doc.consumed || typeof doc.expiresAt !== "number" || Date.now() > doc.expiresAt) return false;
  const a = Buffer.from(String(doc.token ?? ""));
  const b = Buffer.from(t);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return false;
  atomicWrite(file, { token: doc.token, expiresAt: doc.expiresAt, consumed: true });
  return true;
}

/** After a successful proposal delivery: mark the entry pending with chatId
 *  (precondition: the entry was consumed). Confirm checks exactly this state. */
export function markPairingProposed(cwd: string, chatId: unknown): boolean {
  const chat = validChatId(chatId);
  if (!chat) return false;
  const file = pairingFile(cwd);
  const doc = readJson(file);
  if (!doc || doc.consumed !== true) return false;
  atomicWrite(file, { ...doc, chatId: chat, pending: true });
  return true;
}

/** Confirm: the entry MUST be pending and the chatId must match; confirms
 *  exactly ONCE (confirmed flag), then addChatToAllowlist. Arbitrary/foreign/
 *  repeated confirms are rejected. */
export function confirmPairing(cwd: string, chatId: unknown, space?: string): { ok: boolean; error?: string } {
  const chat = validChatId(chatId);
  if (!chat) return { ok: false, error: "invalid chat_id" };
  const file = pairingFile(cwd);
  const doc = readJson(file);
  if (!doc) return { ok: false, error: "no pending pairing proposal for this chat" };
  if (doc.confirmed === true && String(doc.chatId ?? "") === chat) {
    return { ok: false, error: "pairing already confirmed" };
  }
  if (doc.pending !== true || String(doc.chatId ?? "") !== chat) {
    return { ok: false, error: "no pending pairing proposal for this chat" };
  }
  atomicWrite(file, { ...doc, pending: false, confirmed: true });
  addChatToAllowlist(cwd, chat);
  if (space) writeWorkspacePairing(cwd, space, chat);
  emitPairingChanged();
  return { ok: true };
}

// ─── Workspace pairing state (.mux/telegram-workspace.json) ──────────────────
// Additive: writes ONLY this state; the allowlist (including manually paired
// chats) stays untouched. TELEGRAM_CHAT_ID alone does NOT count as a workspace
// pairing — only a successful confirmation writes this state.

export type WorkspacePairing = { space: string; chatId: string; confirmedAt: string };

export function workspacePairingFile(cwd: string): string {
  return path.join(cwd, ".mux", "telegram-workspace.json");
}

/** Read the workspace state — the stored space is validated against the current
 *  computeSpaceId(cwd): a foreign/copied workspace file does NOT count as
 *  confirmed (space mismatch ⇒ null). */
export function readWorkspacePairing(cwd: string, space: string): WorkspacePairing | null {
  const doc = readJson(workspacePairingFile(cwd));
  if (!doc || typeof doc.chatId !== "string" || typeof doc.space !== "string") return null;
  if (doc.space !== space) return null; // foreign/copied file → not confirmed
  return { space: doc.space, chatId: doc.chatId, confirmedAt: String(doc.confirmedAt ?? "") };
}

function writeWorkspacePairing(cwd: string, space: string, chatId: string): void {
  atomicWrite(workspacePairingFile(cwd), { space, chatId, confirmedAt: new Date().toISOString() });
}

/** Raw pairing file state (for auto pairing: reuse/pending/expiry). */
export function readPairingState(cwd: string): { token?: string; expiresAt?: number; consumed?: boolean; pending?: boolean; chatId?: string; confirmed?: boolean } | null {
  return readJson(pairingFile(cwd));
}

// ─── Change-Registry (Tool/Poller → UI-Widget) ───────────────────────────────
// confirmPairing emits; the session integration registers an updater that
// re-renders/clears the pi widget. No pi dependency inside shared.ts.

type PairingListener = () => void;
const pairingListeners = new Set<PairingListener>();

export function onPairingChanged(cb: PairingListener): () => void {
  pairingListeners.add(cb);
  return () => pairingListeners.delete(cb);
}

export function emitPairingChanged(): void {
  for (const cb of [...pairingListeners]) { try { cb(); } catch { /* listener errors must never break the loop */ } }
}

// ─── Inbound text for the model (context is mandatory) ──────────────────────

/** Builds the display text of an incoming Telegram message: always
 *  Telegram/origin + chat_id + message_id + sender + channel flag. */
export function inboundFrameText(m: {
  chatId: string;
  messageId: unknown;
  sender?: { id?: unknown; name?: string } | null;
  isChannelPost?: boolean;
  text: string;
}): string {
  const sender = m.sender?.name ? `${m.sender.name}` : (m.sender?.id != null ? `id ${m.sender.id}` : "unknown");
  const head =
    `[Telegram] chat ${m.chatId} · message ${String(m.messageId ?? "?")} · from ${sender}` +
    (m.isChannelPost ? " · channel post" : "");
  return `${head}\n\n${m.text}`;
}

/** Home directory base for the global token lock (one poller per token). */
export function defaultLockDir(): string {
  return path.join(os.homedir(), ".mux", "telegram");
}
export function globalLockDir(): string {
  return process.env.MUX_TELEGRAM_LOCK_DIR?.trim() || defaultLockDir();
}
