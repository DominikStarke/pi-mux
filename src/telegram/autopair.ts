/**
 * pi-mux telegram — workspace auto pairing (core, no pi dependency).
 *
 * Creates/reuses the pairing deep link for the workspace:
 *  - a valid OPEN token (not consumed, not expired, no pending proposal) is
 *    reused instead of being replaced on every start;
 *  - a pending proposal (confirmation outstanding) is NEVER overwritten by a
 *    new token;
 *  - expired tokens may be recreated;
 *  - a short-lived workspace lock (atomic, O_EXCL) serialises creation: several
 *    processes never produce competing links.
 *
 * The link carries the same secret short-lived token as the manual
 * telegram_pairing_start; QR generation stays local (src/telegram/qr.ts).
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
  } catch { /* already gone */ }
}

/**
 * Make sure a workspace pairing link exists (or report the current state).
 * Never throws; failures are reported as status:"error".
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
    // Already confirmed workspace chat (space-validated) → nothing to do.
    const ws = readWorkspacePairing(cwd, computeSpaceId(cwd));
    if (ws) return { status: "confirmed", chatId: ws.chatId };

    // Short-lived workspace lock: a live foreign holder → this instance does
    // NOT create anything (no competing links).
    const lock = acquireLock(autopairLockFile(cwd), { pid: process.pid, ts: now(), cwd: path.resolve(cwd) }, alive);
    if (!lock.acquired) {
      return { status: "skip", reason: `autopair lock held (pid ${lock.holder?.pid ?? "?"})` };
    }
    try {
      const st = readPairingState(cwd);
      const open = st && !st.consumed && typeof st.expiresAt === "number" && now() <= st.expiresAt;
      const pending = !!st?.pending;
      if (pending) return { status: "pending", token: st?.token, expiresAt: st?.expiresAt, chatId: st?.chatId };
      if (!open || !st?.token) {
        // Expired/missing → create a new one (createPairing sets pending=false).
        const created = createPairing(cwd);
        return await withLink(cwd, created.token, created.expiresAt, opts, token);
      }
      // Valid open token → reuse it (no replacement on every start).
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
  if (!username) return { status: "token-only", token, expiresAt, reason: "getMe unreachable" };
  return { status: "link", link: `https://t.me/${username}?start=${token}`, token, expiresAt };
}

type EnsureOpts = { getUsername?: () => Promise<string | null> };

export type WidgetState =
  | { kind: "confirmed" }
  | { kind: "pending"; chatId?: string }
  | { kind: "link"; link: string; expiresAt?: number; qr?: string; qrError?: string }
  | { kind: "token-only"; token: string; expiresAt?: number }
  | { kind: "hidden"; reason?: string };

/** Current widget state from the files (for the pi UI; read-only view). */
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

/** Widget lines (string[] for ctx.ui.setWidget); confirmed/hidden → undefined (clear). */
export function pairingWidgetLines(state: WidgetState): string[] | undefined {
  if (state.kind === "confirmed" || state.kind === "hidden") return undefined;
  if (state.kind === "pending") {
    return [
      "✉ Telegram pairing",
      "Waiting for confirmation — a chat opened the link.",
      state.chatId ? `Confirm with: telegram_pairing_confirm("${state.chatId}")` : "Confirm with telegram_pairing_confirm.",
    ];
  }
  if (state.kind === "token-only") {
    return [
      "✉ Telegram pairing",
      `Token: ${state.token} (valid until ${new Date(state.expiresAt ?? 0).toISOString()})`,
      "getMe unreachable — build the link manually: https://t.me/<bot-username>?start=<token>",
    ];
  }
  const lines = [
    "✉ Telegram pairing",
    `Link: ${state.link}`,
    `valid until ${new Date(state.expiresAt ?? 0).toISOString()}`,
  ];
  lines.push(...(state.qr ? state.qr.split("\n").filter(Boolean) : [`QR unavailable (${state.qrError ?? "qrencode missing"}) — please use the text link.`]));
  lines.push("Open/scan the chat, then run telegram_pairing_confirm(<chat_id>).");
  return lines;
}

/** Workspace space (for the confirmPairing binding). */
export function workspaceSpace(cwd: string): string {
  return computeSpaceId(cwd);
}
