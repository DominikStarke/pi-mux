#!/usr/bin/env node
/**
 * pi-mux telegram poller — separater detached Prozess pro Workspace.
 *
 * Ownership-Begründung (docs/spec-telegram.md): ensureServer() nutzt einen
 * GLOBALEN Host/Port (Default 9417) und übernimmt einen bereits gesunden Server
 * — der Server ist daher NICHT zuverlässig pro Workspace. Der Poller lebt deshalb
 * EIGENSTÄNDIG: lokaler Lock pro Workspace (atomar, O_EXCL) + globaler Lock pro
 * Token-Hash (ein Poller pro Bot-Token — fremder lebender Holder ⇒ klare
 * Diagnose statt stillen Wettstreits um getUpdates).
 *
 * Lieferweg: POST /ingress/telegram (loopback-only) an den laufenden mux-Server —
 * Delivery/Outbox/Family-Filter/Dedup bleiben beim Server (einzige Implementierung).
 *
 * Laufzeit-Semantik:
 *  - Offset = „nächster zu liefernder update_id“ (nach Verarbeitung uid+1);
 *    Dedup-Guard: update_id < nextOffset ⇒ skip. getUpdates?offset=nextOffset.
 *  - Pairing: Token wird ERST nach erfolgreichem Ingress consumiert (Retry-sicher).
 *  - Der Child-Prozess übernimmt die Lock-Ownership vom Starter (Handoff) und
 *    prüft vor JEDEM Refresh, ob er sie noch hält; fremder Holder ⇒ Exit.
 *
 * Lauffähig direkt: `node src/telegram/poller.ts` (Node built-ins + type stripping).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
// Vorhandene Funktionen importieren (keine Mirrors — sonst Divergenz bei
// symlinks/realpath bzw. node-Auflösung). Nur Import, keine Dateiänderung.
import { computeSpaceId } from "../message/session.ts";
import { resolveNodeBin } from "../message/config.ts";
import {
  redactSecret, tokenHash, isChatAllowed,
  recordReply, peekPairing, consumePairing, inboundFrameText, globalLockDir,
} from "./shared.ts";
import { acquireLock, refreshLockIfOwner, readLock, pidAlive } from "./lock.ts";

const POLLER_TS = path.join(path.dirname(fileURLToPath(import.meta.url)), "poller.ts");

// ─── Lock-Dateien ─────────────────────────────────────────────────────────────

function localLockFile(cwd: string): string {
  return path.join(cwd, ".mux", "telegram-poller.lock");
}
function globalLockFile(token: string, dir = globalLockDir()): string {
  return path.join(dir, `${tokenHash(token)}.lock`);
}

// ─── Offset („nächster zu liefernder update_id") ─────────────────────────────

function offsetFile(cwd: string): string {
  return path.join(cwd, ".mux", "telegram-offset.json");
}
function readNextOffset(cwd: string): number {
  try {
    const n = JSON.parse(fs.readFileSync(offsetFile(cwd), "utf8"))?.offset;
    return Number.isFinite(n) && n >= 0 ? Number(n) : 0;
  } catch { return 0; }
}
function writeNextOffset(cwd: string, nextOffset: number): void {
  const file = offsetFile(cwd);
  const tmp = `${file}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify({ offset: nextOffset }, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

// ─── Kern: EIN Poll-Durchlauf (fetch-inkubar testbar) ────────────────────────

export type PollResult = {
  ok: boolean;
  processed: number;   // verarbeitete Updates (Delivery oder bewusste Policy-Skips)
  delivered: number;   // Frames ans Ingress übergeben
  skipped: number;     // Dedup/ungültig/nicht erlaubt
  error?: string;      // Token-redigiert
  nextOffset: number;  // persistierter Stand NACH diesem Durchlauf
};

/**
 * Ein getUpdates-Durchlauf. Reihenfolge pro Update:
 *  1. Dedup: update_id < nextOffset → skip (Monotonie).
 *  2. Pairing-Ausnahme (ENG, vor der Allowlist): /start <token> aus unbekanntem
 *     Chat + gültiges Entry → Proposal-Frame; Token wird ERST nach erfolgreichem
 *     Ingress consumiert (bei Failure bleibt er für den Retry offen).
 *  3. Allowlist: nur explizit konfigurierte Chats (nie „zuletzt aktiv").
 *  4. recordReply (chat_id+message_id) + Frame {id: tg-<update_id>, …} ans
 *     Ingress. nextOffset (= uid+1) wird nur nach erfolgreichem Ingress/policy-Skip
 *     persistiert — bei Ingress-Failure bleibt der Stand stehen (Redelivery).
 */
export async function pollTelegramUpdates(opts: {
  cwd: string;
  token: string;
  fetchImpl?: (input: any, init?: any) => Promise<any>;
  serverUrl?: string;
  space?: string;
  routeTo?: string;
  timeoutMs?: number;
  limit?: number;
}): Promise<PollResult> {
  const f = opts.fetchImpl ?? ((globalThis as any).fetch as typeof fetch);
  const serverUrl = opts.serverUrl ?? `http://127.0.0.1:${Number(process.env.MUX_PORT || 9417)}`;
  const space = opts.space ?? computeSpaceId(opts.cwd);
  const routeTo = opts.routeTo || process.env.TELEGRAM_ROUTE_TO || "orchestrator";
  const timeoutMs = opts.timeoutMs ?? 10_000;
  let nextOffset = readNextOffset(opts.cwd);
  const res: PollResult = { ok: true, processed: 0, delivered: 0, skipped: 0, nextOffset };

  let updates: any[] = [];
  try {
    const r = await f(
      `https://api.telegram.org/bot${opts.token}/getUpdates?offset=${nextOffset}&timeout=${Math.round(timeoutMs / 1000)}&limit=${opts.limit ?? 50}`,
      { signal: AbortSignal.timeout(timeoutMs + 5_000) },
    );
    const data: any = await r.json().catch(() => null);
    if (!r.ok || !data?.ok) {
      res.ok = false;
      res.error = redactSecret(opts.token, `getUpdates HTTP ${r.status}${data?.description ? `: ${data.description}` : ""}`);
      return res;
    }
    updates = Array.isArray(data.result) ? data.result : [];
  } catch (e: any) {
    res.ok = false;
    res.error = redactSecret(opts.token, `getUpdates failed: ${String(e?.message || e)}`);
    return res;
  }

  for (const u of updates) {
    const uid = Number(u?.update_id);
    if (!Number.isFinite(uid) || uid < nextOffset) { res.skipped++; continue; } // Dedup
    const kind = u.message ? "message" : u.edited_message ? "edited_message"
      : u.channel_post ? "channel_post" : u.edited_channel_post ? "edited_channel_post" : null;
    const m = u.message || u.edited_message || u.channel_post || u.edited_channel_post;
    const chatId = m?.chat?.id != null ? String(m.chat.id) : null;
    if (!kind || !chatId || !m) {
      res.skipped++;
      nextOffset = uid + 1; writeNextOffset(opts.cwd, nextOffset); res.nextOffset = nextOffset; // bewusst: nicht erneut fragen
      continue;
    }

    const text = String(m.text ?? m.caption ?? "");

    // Pairing-Ausnahme: NUR /start <token> aus NICHT erlaubtem Chat + gültigem Entry.
    if (!isChatAllowed(opts.cwd, chatId)) {
      const sm = /^\/start(?:@\w+)?\s+(\S+)/.exec(text);
      if (sm && peekPairing(opts.cwd, sm[1])) {
        const proposal =
          `[Telegram pairing] Chat ${chatId} möchte pairen (Bot wurde mit /start <token> geöffnet). ` +
          `Mit telegram_pairing_confirm("${chatId}") bestätigen — bis dahin bleibt der Chat verworfen.`;
        const ok = await postIngress(f, serverUrl, {
          id: `tg-${uid}`, space, to: routeTo, text: proposal,
          telegram: { chat_id: chatId, message_id: m.message_id ?? null, is_channel_post: kind.includes("channel") },
        });
        if (!ok) {
          // Token bleibt OFFEN (nicht consumiert) → nächster Durchlauf probiert erneut.
          res.ok = false; res.error = redactSecret(opts.token, "ingress POST failed (pairing)");
          return res;
        }
        consumePairing(opts.cwd, sm[1]); // erst NACH erfolgreichem Ingress
        nextOffset = uid + 1; writeNextOffset(opts.cwd, nextOffset); res.nextOffset = nextOffset;
        res.processed++; res.delivered++;
        continue;
      }
      res.skipped++;
      nextOffset = uid + 1; writeNextOffset(opts.cwd, nextOffset); res.nextOffset = nextOffset; // unbekannt + kein gültiges Token → verwerfen
      continue;
    }

    if (!text.trim()) {
      res.skipped++;
      nextOffset = uid + 1; writeNextOffset(opts.cwd, nextOffset); res.nextOffset = nextOffset;
      continue;
    }

    const sender = m.from
      ? { id: m.from.id, name: String(m.from.username || m.from.first_name || m.from.id) }
      : null;
    recordReply(opts.cwd, chatId, m.message_id); // chat-scope Mapping (geteilt mit Tool)

    const ok = await postIngress(f, serverUrl, {
      id: `tg-${uid}`, space, to: routeTo,
      text: inboundFrameText({ chatId, messageId: m.message_id, sender, isChannelPost: kind.includes("channel"), text }),
      telegram: {
        chat_id: chatId, message_id: m.message_id ?? null, sender,
        is_channel_post: kind.includes("channel"),
        reply_to_message_id: m.reply_to_message_id != null ? String(m.reply_to_message_id) : null,
      },
    });
    if (!ok) {
      // Offset bleibt beim letzten Erfolg → Redelivery mit derselben id (Client-Dedup).
      res.ok = false; res.error = redactSecret(opts.token, "ingress POST failed");
      return res;
    }
    nextOffset = uid + 1; writeNextOffset(opts.cwd, nextOffset); res.nextOffset = nextOffset;
    res.processed++; res.delivered++;
  }
  return res;
}

async function postIngress(f: (input: any, init?: any) => Promise<any>, serverUrl: string, body: any): Promise<boolean> {
  try {
    const r = await f(`${serverUrl}/ingress/telegram`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ts: new Date().toISOString(), ...body }),
      signal: AbortSignal.timeout(10_000),
    });
    return !!r?.ok;
  } catch { return false; }
}

// ─── ensurePoller (exportiert — wird erst bei zentraler index-Integration verdrahtet) ─

export function ensurePoller(cwd: string, opts?: {
  pidAlive?: (p: number) => boolean;
  lockDir?: string;
  token?: string;
}): { ok: boolean; spawned?: boolean; already?: boolean; error?: string } {
  const token = opts?.token ?? process.env.TELEGRAM_BOT_TOKEN;
  const alive = opts?.pidAlive ?? pidAlive;
  const lockDir = opts?.lockDir ?? globalLockDir();
  if (!token) return { ok: false, error: "TELEGRAM_BOT_TOKEN fehlt" };
  if (process.env.TELEGRAM_POLL !== "1") return { ok: false, error: "TELEGRAM_POLL!=1 (explizites Opt-in fehlt)" };

  const resolved = path.resolve(cwd);
  const self = { pid: process.pid, ts: Date.now(), cwd: resolved };

  // 1) Lokaler Lock (Workspace) — atomar; Rate-Konflikt verliert dieser Starter.
  const local = acquireLock(localLockFile(cwd), self, alive);
  if (!local.acquired) {
    return { ok: true, already: true }; // lebender Holder im selben Workspace
  }

  // 2) Globaler Lock (Token-Hash) — fremder lebender Holder (anderer Workspace)
  //    ⇒ klare Diagnose; eigenen lokalen Lock wieder freigeben.
  const glob = acquireLock(globalLockFile(token, lockDir), self, alive);
  if (!glob.acquired) {
    const holder = glob.holder;
    if (holder && String(holder.cwd ?? "") !== resolved) {
      try { fs.unlinkSync(localLockFile(cwd)); } catch { /*Owner schon weg*/ }
      return { ok: false, error: `Bot-Token wird bereits von Workspace ${holder.cwd ?? "?"} (pid ${holder.pid}) gepollt — ein Poller pro Token; anderen Workspace stoppen oder eigenen Token nutzen` };
    }
    return { ok: true, already: true }; // gleicher Workspace (Rate-Konflikt) — Holder entscheidet
  }

  // 3) Poller detached starten (Log: .mux/telegram-poller.log). Der Child
  //    übernimmt die Ownership per Handoff und prüft sie vor jedem Refresh.
  const logDir = path.join(cwd, ".mux");
  fs.mkdirSync(logDir, { recursive: true });
  const logFile = path.join(logDir, "telegram-poller.log");
  const out = fs.openSync(logFile, "a");
  try {
    const child = spawn(resolveNodeBin(), [POLLER_TS], {
      detached: true, stdio: ["ignore", out, out],
      env: { ...process.env, MUX_PORT: String(process.env.MUX_PORT || 9417) },
      cwd,
    });
    child.on("error", (e) => { try { fs.appendFileSync(logFile, `[spawn] ERROR: ${e.message}\n`); } catch {} });
    child.unref();
    return { ok: true, spawned: true };
  } catch (e: any) {
    try { fs.appendFileSync(logFile, `[spawn] THREW: ${e?.message || e}\n`); } catch {}
    return { ok: false, error: `spawn failed: ${e?.message || e}` };
  } finally {
    try { fs.closeSync(out); } catch {}
  }
}

// ─── Standalone-runtime: Ownership-Handoff + Poll-Schleife ──────────────────

/** Child übernimmt die Lock-Ownership vom Starter (Handoff) bzw. acquisitions
 *  bei stale Lock. Fremder lebender Holder (anderer Pid ANDERER cwd) ⇒ false. */
function assumeOwnership(file: string): boolean {
  const l = readLock(file);
  const self = { pid: process.pid, ts: Date.now() };
  if (!l || !pidAlive(l.pid)) {
    return acquireLock(file, self).acquired;
  }
  if (l.pid === process.pid) return true;
  // Starter/Sibling mit gleichem cwd → Handoff (atomic rewrite mit eigenem Pid).
  if (String(l.cwd ?? "") === path.resolve(process.cwd())) {
    const tmp = `${file}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(self));
      fs.renameSync(tmp, file);
      return true;
    } catch { return false; }
  }
  return false;
}

async function mainLoop(): Promise<void> {
  const cwd = process.cwd();
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) { console.error("[tg-poller] ohne Token beenden"); process.exit(1); }

  // Ownership VOR der ersten Iteration übernehmen; verliert → sofort Exit.
  if (!assumeOwnership(localLockFile(cwd)) || !assumeOwnership(globalLockFile(token))) {
    console.error("[tg-poller] Lock-Ownership verloren (fremder Holder) — beende");
    process.exit(1);
  }

  const log = (s: string) => { try { console.log(`[tg-poller] ${s}`); } catch {} };
  let backoff = 2_000;
  for (;;) {
    // Refresh NUR als Owner; Ownership-Verlust ⇒ Exit (kein dauerhaftes Konkurren).
    if (!refreshLockIfOwner(localLockFile(cwd), process.pid) || !refreshLockIfOwner(globalLockFile(token), process.pid)) {
      console.error("[tg-poller] Lock-Ownership während des Betriebs verloren — beende");
      process.exit(1);
    }
    const r = await pollTelegramUpdates({ cwd, token: token! });
    if (!r.ok) {
      log(`poll error: ${r.error} — backoff ${backoff}ms`);
      await new Promise((res) => setTimeout(res, backoff));
      backoff = Math.min(backoff * 2, 60_000);
      continue;
    }
    backoff = 2_000;
    if (r.delivered > 0) log(`delivered ${r.delivered} (nextOffset ${r.nextOffset})`);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(POLLER_TS);
if (isMain) mainLoop().catch((e) => { console.error(`[tg-poller] fatal: ${e?.message || e}`); process.exit(1); });
