/**
 * pi-mux telegram — Workspace-Auto-Pairing (Kern, ohne pi-Abhängigkeit).
 *
 * Erzeugt/wiederverendet den Pairing-Deep-Link für den Workspace:
 *  - gültiger OFFENER Token (nicht consumed, nicht abgelaufen, kein pending)
 *    wird wiederverwendet statt bei jedem Start ersetzt;
 *  - pending Proposal (Bestätigung steht aus) wird NIEMALS durch einen neuen
 *    Token überschrieben;
 *  - abgelaufene Tokens dürfen neu erzeugt werden;
 *  - eine kurzlebige Workspace-Lock (atomar, O_EXCL) serialisiert die
 *    Erzeugung: mehrere Prozesse erzeugen nie konkurrierende Links.
 *
 * Der Link enthält denselben geheimen kurzlebigen Token wie das manuelle
 * telegram_pairing_start; QR-Erzeugung bleibt lokal (src/telegram/qr.ts).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { computeSpaceId } from "../message/session.ts";
import {
  createPairing, readPairingState, readWorkspacePairing,
} from "./shared.ts";
import { acquireLock, pidAlive } from "./lock.ts";
import { getBotUsername } from "./api.ts";
import { generatePairingQr } from "./qr.ts";

export type EnsureResult = {
  status: "confirmed" | "pending" | "link" | "token-only" | "skip" | "error";
  link?: string;
  token?: string;
  expiresAt?: number;
  chatId?: string;
  reason?: string;
};

function autopairLockFile(cwd: string): string {
  return path.join(cwd, ".mux", "telegram-autopair.lock");
}

function releaseIfOwned(file: string): void {
  try {
    const raw = fs.readFileSync(file, "utf8");
    const l = JSON.parse(raw);
    if (l && l.pid === process.pid) fs.unlinkSync(file);
  } catch { /* schon weg */ }
}

/**
 * Sicherstellen, dass ein Workspace-Pairing-Link existiert (oder meldet, was
 * gerade gilt). Wirft nie; Fehler als status:"error".
 */
export async function ensureWorkspacePairing(cwd: string, opts?: {
  token?: string;
  getUsername?: () => Promise<string | null>;
  lockDir?: string;
  alive?: (p: number) => boolean;
  now?: () => number;
}): Promise<EnsureResult> {
  const token = opts?.token ?? process.env.TELEGRAM_BOT_TOKEN;
  const alive = opts?.alive ?? pidAlive;
  const now = opts?.now ?? (() => Date.now());
  try {
    // Bereits bestätigter Workspace-Chat (space-validiert) → nichts zu tun.
    const ws = readWorkspacePairing(cwd, computeSpaceId(cwd));
    if (ws) return { status: "confirmed", chatId: ws.chatId };

    // Kurzlebige Workspace-Lock: lebender fremder Holder → diese Instance
    // erzeugt NICHT (keine konkurrierenden Links).
    const lock = acquireLock(autopairLockFile(cwd), { pid: process.pid, ts: now(), cwd: path.resolve(cwd) }, alive);
    if (!lock.acquired) {
      return { status: "skip", reason: `autopair-Lock gehalten (pid ${lock.holder?.pid ?? "?"})` };
    }
    try {
      const st = readPairingState(cwd);
      const open = st && !st.consumed && typeof st.expiresAt === "number" && now() <= st.expiresAt;
      const pending = !!st?.pending;
      if (pending) return { status: "pending", token: st?.token, expiresAt: st?.expiresAt, chatId: st?.chatId };
      if (!open || !st?.token) {
        // Abgelaufen/keins → neu erzeugen (createPairing setzt pending=false).
        const created = createPairing(cwd);
        return await withLink(cwd, created.token, created.expiresAt, opts, token);
      }
      // Gültiger offener Token → wiederverwenden (kein Ersatz bei jedem Start).
      return await withLink(cwd, st.token, st.expiresAt, opts, token);
    } finally {
      releaseIfOwned(autopairLockFile(cwd));
    }
  } catch (e: any) {
    return { status: "error", reason: String(e?.message || e) };
  }
}

async function withLink(cwd: string, token: string, expiresAt: number, opts: EnsureOpts | undefined, botToken: string | undefined): Promise<EnsureResult> {
  const getUsername = opts?.getUsername ?? (botToken ? () => getBotUsername(botToken) : undefined);
  const username = getUsername ? await getUsername() : null;
  if (!username) return { status: "token-only", token, expiresAt, reason: "getMe nicht erreichbar" };
  return { status: "link", link: `https://t.me/${username}?start=${token}`, token, expiresAt };
}

type EnsureOpts = { getUsername?: () => Promise<string | null> };

export type WidgetState =
  | { kind: "confirmed" }
  | { kind: "pending"; chatId?: string }
  | { kind: "link"; link: string; expiresAt?: number; qr?: string; qrError?: string }
  | { kind: "token-only"; token: string; expiresAt?: number }
  | { kind: "hidden"; reason?: string };

/**aktueller Widget-Zustand aus den Files (für pi-UI; reine Lese-Sicht). */
export async function pairingWidgetState(cwd: string, opts?: {
  token?: string;
  getUsername?: () => Promise<string | null>;
  now?: () => number;
}): Promise<WidgetState> {
  const ws = readWorkspacePairing(cwd, computeSpaceId(cwd));
  if (ws) return { kind: "confirmed" };
  const r = await ensureWorkspacePairing(cwd, { token: opts?.token, getUsername: opts?.getUsername, now: opts?.now });
  if (r.status === "pending") return { kind: "pending", chatId: r.chatId };
  if (r.status === "link" && r.link) {
    const qr = await generatePairingQr(r.link);
    return qr.ok && qr.qr
      ? { kind: "link", link: r.link, expiresAt: r.expiresAt, qr: qr.qr }
      : { kind: "link", link: r.link, expiresAt: r.expiresAt, qrError: qr.error };
  }
  if (r.status === "token-only") return { kind: "token-only", token: r.token, expiresAt: r.expiresAt };
  return { kind: "hidden", reason: r.reason };
}

/** Widget-Zeilen (string[] für ctx.ui.setWidget); confirmed/hidden → undefined (clear). */
export function pairingWidgetLines(state: WidgetState): string[] | undefined {
  if (state.kind === "confirmed" || state.kind === "hidden") return undefined;
  if (state.kind === "pending") {
    return [
      "✉ Telegram-Pairing",
      "Warte auf Bestätigung — ein Chat hat den Link geöffnet.",
      state.chatId ? `Bestätigen mit: telegram_pairing_confirm("${state.chatId}")` : "Bestätigen mit telegram_pairing_confirm.",
    ];
  }
  if (state.kind === "token-only") {
    return [
      "✉ Telegram-Pairing",
      `Token: ${state.token} (gültig bis ${new Date(state.expiresAt ?? 0).toISOString()})`,
      "getMe nicht erreichbar — Link manuell bauen: https://t.me/<bot-username>?start=<token>",
    ];
  }
  const lines = [
    "✉ Telegram-Pairing",
    `Link: ${state.link}`,
    `gültig bis ${new Date(state.expiresAt ?? 0).toISOString()}`,
  ];
  lines.push(...(state.qr ? state.qr.split("\n").filter(Boolean) : [`QR nicht verfügbar (${state.qrError ?? "qrencode fehlt"}) — bitte den Textlink verwenden.`]));
  lines.push("Chat öffnen/scannen, dann telegram_pairing_confirm(<chat_id>) ausführen.");
  return lines;
}

/** Space des Workspaces (für confirmPairing-Bindung). */
export function workspaceSpace(cwd: string): string {
  return computeSpaceId(cwd);
}
