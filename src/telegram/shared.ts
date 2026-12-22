/**
 * pi-mux telegram — gemeinsame Pure-Helpers (kein pi, kein typebox, testbar
 * standalone). Genutzt vom Poller-Prozess (src/telegram/poller.ts) UND vom
 * Tool-Prozess (src/tools/telegram.ts) — EINE Implementierung, damit
 * Allowlist/Replies/Pairing zwischen beiden Prozessen wirklich geteilt werden.
 *
 * Alles atomic (tmp + rename), wirft nie (Fehler => leer/false), wie rooms.ts.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

// ─── Secret-Redaction (Muster aus tools/telegram.ts, hier geteilt) ──────────

/** Ersetzt ein Secret in einer Meldung durch [redacted] (split/join). */
export function redactSecret(secret: string | undefined | null, msg: string): string {
  if (!secret) return msg;
  return msg.split(String(secret)).join("[redacted]");
}

/** Deterministischer Kurz-Hash eines Tokens (für globale Lock-Dateien —
 *  der Token selbst landet NIE im Dateinamen/Inhalt). */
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

// ─── Allowlist (nur EXPLIZIT konfigurierte Chats — nie „zuletzt aktiv") ──────
// Quellen: Env TELEGRAM_ALLOWED_CHATS (kommagetrennt), Env TELEGRAM_CHAT_ID
// (Default-Ziel) + bestätigte Pairing-Chats in <cwd>/.mux/telegram-allowlist.json.

export function allowlistFile(cwd: string): string {
  return path.join(cwd, ".mux", "telegram-allowlist.json");
}

/** Alle erlaubten Chat-IDs (Env + Datei), dedupliziert. Live-Env-Read. */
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

/** Chat-ID-Form: Zahl (auch negativ, Gruppen/Channels) oder String ohne Whitespace. */
function validChatId(chatId: unknown): string | null {
  const t = String(chatId ?? "").trim();
  if (!t || /\s/.test(t)) return null;
  return t;
}

export function isChatAllowed(cwd: string, chatId: unknown): boolean {
  const t = validChatId(chatId);
  return !!t && allowedChats(cwd).includes(t);
}

/** Chat (nach Pairing-Bestätigung) dauerhaft erlauben. Atomic merge. */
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

// ─── Reply-Mapping (EINE Datei, geteilt von Tool + Poller) ───────────────────
// <cwd>/.mux/telegram-replies.json = { entries: { "<chat_id>:<message_id>": {chat_id, ts} } }
// WICHTIG: Telegram message_id ist nur PRO CHAT eindeutig — der Schlüssel ist
// daher chat_id+message_id; resolve prüft den Chat explizit (kein Raten über
// global eindeutige IDs). Poller schreibt eingehende, Tool ausgehende messages.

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
  // TTL prune + Cap (älteste raus).
  const cutoff = Date.now() - REPLIES_TTL_MS;
  let keys = Object.keys(entries).filter((k) => (entries[k]?.ts ?? 0) >= cutoff);
  keys.sort((a, b) => (entries[a].ts - entries[b].ts));
  while (keys.length > REPLIES_MAX) {
    const drop = keys.shift()!;
    delete entries[drop];
  }
  atomicWrite(file, { entries });
}

/** Löst NUR für den angegebenen Chat auf (chat-scope, keine globale Eindeutigkeit). */
export function resolveReply(cwd: string, chatId: unknown, messageId: unknown): string | null {
  const key = replyKey(String(chatId ?? ""), messageId);
  if (!key) return null;
  const doc = readJson(repliesFile(cwd));
  const e = doc?.entries?.[key];
  if (!e || typeof e.ts !== "number" || Date.now() - e.ts > REPLIES_TTL_MS) return null;
  return validChatId(e.chat_id);
}

// ─── Pairing (zufälliges kurzlebiges Token; Confirm bleibt Pflicht) ─────────
// <cwd>/.mux/telegram-pairing.json = { token, expiresAt, consumed }
// Der Poller macht NUR bei gültigem (nicht abgelaufenen, nicht consumierten)
// Token die Ausnahme vor der Allowlist-Verwerfung und consumed das Entry.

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

/** True NUR wenn: Entry vorhanden, Token matcht (konstant Zeit), nicht
 *  abgelaufen, nicht consumiert. REINE Prüfung (kein Write) — der Poller
 *  consumiert erst NACH erfolgreichem Ingress (Retry-sicher). */
export function peekPairing(cwd: string, token: unknown): boolean {
  const t = String(token ?? "").trim();
  if (!t) return false;
  const doc = readJson(pairingFile(cwd));
  if (!doc || doc.consumed || typeof doc.expiresAt !== "number" || Date.now() > doc.expiresAt) return false;
  const a = Buffer.from(String(doc.token ?? ""));
  const b = Buffer.from(t);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Markiert das Entry consumiert (atomic) — nur nach erfolgreicher Zustellung
 *  aufrufen. True wenn consumiert wurde. */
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

/** Nach erfolgreichem Proposal-Delivery: Entry mit chatId als pending markieren
 *  (Voraussetzung: Entry wurde consumiert). Confirm prüft genau diesen Stand. */
export function markPairingProposed(cwd: string, chatId: unknown): boolean {
  const chat = validChatId(chatId);
  if (!chat) return false;
  const file = pairingFile(cwd);
  const doc = readJson(file);
  if (!doc || doc.consumed !== true) return false;
  atomicWrite(file, { ...doc, chatId: chat, pending: true });
  return true;
}

/** Confirm: Entry MUSS pending sein und chatId matchen; bestätigt genau EINMAL
 *  (confirmed-Flag), dann erst addChatToAllowlist. Beliebige/fremde/wiederholte
 *  Confirms werden abgelehnt. */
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

// ─── Workspace-Pairing-Status (.mux/telegram-workspace.json) ────────────────
// Additiv: schreibt NUR diesen Status; die Allowlist (inkl. manuell gepaarter
// Chats) bleibt unangetastet. TELEGRAM_CHAT_ID allein gilt NICHT als
// Workspace-Pairing — nur eine erfolgreiche Bestätigung schreibt diesen Stand.

export type WorkspacePairing = { space: string; chatId: string; confirmedAt: string };

export function workspacePairingFile(cwd: string): string {
  return path.join(cwd, ".mux", "telegram-workspace.json");
}

/** Lies den Workspace-Status — die gespeicherte space wird gegen die aktuelle
 *  computeSpaceId(cwd) validiert: eine fremde/kopierte Workspace-Datei gilt
 *  NICHT als bestätigt (space-Mismatch ⇒ null). */
export function readWorkspacePairing(cwd: string, space: string): WorkspacePairing | null {
  const doc = readJson(workspacePairingFile(cwd));
  if (!doc || typeof doc.chatId !== "string" || typeof doc.space !== "string") return null;
  if (doc.space !== space) return null; // fremde/kopierte Datei → nicht bestätigen
  return { space: doc.space, chatId: doc.chatId, confirmedAt: String(doc.confirmedAt ?? "") };
}

function writeWorkspacePairing(cwd: string, space: string, chatId: string): void {
  atomicWrite(workspacePairingFile(cwd), { space, chatId, confirmedAt: new Date().toISOString() });
}

/** Pairing-File-Rohstand (für Auto-Pairing: Reuse/Pending/Expiry). */
export function readPairingState(cwd: string): { token?: string; expiresAt?: number; consumed?: boolean; pending?: boolean; chatId?: string; confirmed?: boolean } | null {
  return readJson(pairingFile(cwd));
}

// ─── Change-Registry (Tool/Poller → UI-Widget) ───────────────────────────────
// confirmPairing emittiert; die Session-Integration registriert einen Updater,
// der das pi-Widget neu rendert/cleared. Keine pi-Abhängigkeit in shared.ts.

type PairingListener = () => void;
const pairingListeners = new Set<PairingListener>();

export function onPairingChanged(cb: PairingListener): () => void {
  pairingListeners.add(cb);
  return () => pairingListeners.delete(cb);
}

export function emitPairingChanged(): void {
  for (const cb of [...pairingListeners]) { try { cb(); } catch { /* Listener-Fehler dürfen nie kippen */ } }
}

// ─── Inbound-Text für das Modell (Kontext Pflicht) ───────────────────────────

/** Buildet den Anzeigetext einer eingehenden Telegram-Nachricht: immer
 *  Telegram/herkunft + chat_id + message_id + sender + Channel-Flag. */
export function inboundFrameText(m: {
  chatId: string;
  messageId: unknown;
  sender?: { id?: unknown; name?: string } | null;
  isChannelPost?: boolean;
  text: string;
}): string {
  const sender = m.sender?.name ? `${m.sender.name}` : (m.sender?.id != null ? `id ${m.sender.id}` : "unbekannt");
  const head =
    `[Telegram] chat ${m.chatId} · message ${String(m.messageId ?? "?")} · von ${sender}` +
    (m.isChannelPost ? " · Channel-Post" : "");
  return `${head}\n\n${m.text}`;
}

/** Home-Dir-Basis für die globale Token-Lock (ein Poller pro Token). */
export function defaultLockDir(): string {
  return path.join(os.homedir(), ".mux", "telegram");
}
export function globalLockDir(): string {
  return process.env.MUX_TELEGRAM_LOCK_DIR?.trim() || defaultLockDir();
}
