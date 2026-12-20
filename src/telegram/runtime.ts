/**
 * pi-mux telegram poller — Runtime: Ownership (Locks), ensurePoller,
 * Standalone-start (mainLoop). Der Poll-CORE (pollTelegramUpdates) liegt in
 * poller.ts und bleibt bewusst klein; diese Datei importiert ihn.
 *
 * Ownership-Begründung (docs/spec-telegram.md): ensureServer() nutzt einen
 * GLOBALEN Host/Port (Default 9417) und übernimmt einen bereits gesunden Server
 * — der Server ist daher NICHT zuverlässig pro Workspace. Der Poller lebt deshalb
 * EIGENSTÄNDIG: lokaler Lock pro Workspace (atomar, O_EXCL) + globaler Lock pro
 * Token-Hash (ein Poller pro Bot-Token — fremder lebender Holder ⇒ klare
 * Diagnose statt stillen Wettstreits um getUpdates).
 *
 * Lauffähig direkt: `node src/telegram/runtime.ts` (Node built-ins + type stripping).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
// Vorhandene Funktionen importieren (keine Mirrors — sonst Divergenz bei
// symlinks/realpath bzw. node-Auflösung). Nur Import, keine Dateiänderung.
import { resolveNodeBin } from "../message/config.ts";
import { redactSecret, tokenHash, globalLockDir } from "./shared.ts";
import { acquireLock, refreshLockIfOwner, readLock, pidAlive, type LockData } from "./lock.ts";
import { pollTelegramUpdates } from "./poller.ts";

const RUNTIME_TS = path.join(path.dirname(fileURLToPath(import.meta.url)), "runtime.ts");

// ─── Lock-Dateien ─────────────────────────────────────────────────────────────

export function localLockFile(cwd: string): string {
  return path.join(cwd, ".mux", "telegram-poller.lock");
}
export function globalLockFile(token: string, dir = globalLockDir()): string {
  return path.join(dir, `${tokenHash(token)}.lock`);
}

function releaseIfOwned(file: string): void {
  try {
    const l = readLock(file);
    if (l && l.pid === process.pid) fs.unlinkSync(file);
  } catch { /* schon weg */ }
}

// ─── ensurePoller (Starter: Locks atomar gewinnen, Child detached starten) ────

export function ensurePoller(cwd: string, opts?: {
  pidAlive?: (p: number) => boolean;
  lockDir?: string;
  token?: string;
  spawnImpl?: (cmd: string, args: string[], o: any) => any;
}): { ok: boolean; spawned?: boolean; already?: boolean; error?: string } {
  const token = opts?.token ?? process.env.TELEGRAM_BOT_TOKEN;
  const alive = opts?.pidAlive ?? pidAlive;
  const lockDir = opts?.lockDir ?? globalLockDir();
  const spawnImpl = opts?.spawnImpl ?? spawn;
  if (!token) return { ok: false, error: "TELEGRAM_BOT_TOKEN fehlt" };
  if (process.env.TELEGRAM_POLL !== "1") return { ok: false, error: "TELEGRAM_POLL!=1 (explizites Opt-in fehlt)" };

  const resolved = path.resolve(cwd);
  const self: LockData = { pid: process.pid, ts: Date.now(), cwd: resolved, role: "starter" };

  // 1) Lokaler Lock (Workspace) — atomar; Rate-Konflikt verliert dieser Starter.
  const local = acquireLock(localLockFile(cwd), self, alive);
  if (!local.acquired) {
    return { ok: true, already: true }; // lebender Holder im selben Workspace
  }

  // 2) Globaler Lock (Token-Hash). Bei ALLEM Fehlerpfad den frisch gewonnenen
  //    lokalen Lock wieder freigeben — sonst verlöre ein bestehender Child
  //    seinen Local-Lock (orphan), auch im same-cwd-Fall.
  const glob = acquireLock(globalLockFile(token, lockDir), self, alive);
  if (!glob.acquired) {
    releaseIfOwned(localLockFile(cwd));
    const holder = glob.holder;
    if (holder && String(holder.cwd ?? "") !== resolved) {
      return { ok: false, error: `Bot-Token wird bereits von Workspace ${holder.cwd ?? "?"} (pid ${holder.pid}) gepollt — ein Poller pro Token; anderen Workspace stoppen oder eigenen Token nutzen` };
    }
    return { ok: true, already: true }; // gleicher Workspace (Rate-Konflikt) — Holder entscheidet
  }

  // 3) Poller detached starten (Log: .mux/telegram-poller.log). Der Child
  //    übernimmt die Ownership per Handoff (nur bei role:"starter") und prüft
  //    sie vor jedem Refresh. Spawn-Fehler räumt BEIDE Locks auf.
  const logDir = path.join(cwd, ".mux");
  fs.mkdirSync(logDir, { recursive: true });
  const logFile = path.join(logDir, "telegram-poller.log");
  const out = fs.openSync(logFile, "a");
  try {
    const child = spawnImpl(resolveNodeBin(), [RUNTIME_TS], {
      detached: true, stdio: ["ignore", out, out],
      env: { ...process.env, MUX_PORT: String(process.env.MUX_PORT || 9417) },
      cwd,
    });
    child.on?.("error", (e: any) => { try { fs.appendFileSync(logFile, `[spawn] ERROR: ${e.message}\n`); } catch {} });
    child.unref?.();
    return { ok: true, spawned: true };
  } catch (e: any) {
    try { fs.appendFileSync(logFile, `[spawn] THREW: ${e?.message || e}\n`); } catch {}
    releaseIfOwned(localLockFile(cwd));
    releaseIfOwned(globalLockFile(token, lockDir));
    return { ok: false, error: `spawn failed: ${e?.message || e}` };
  } finally {
    try { fs.closeSync(out); } catch {}
  }
}

// ─── Ownership-Handoff (nur für ausdrücklich als starter markierte Locks) ─────

/** Child übernimmt die Lock-Ownership vom Starter — NUR wenn der Lock
 *  ausdrücklich als starter markiert ist (role:"starter") und cwd passt.
 *  Beliebige lebende same-cwd-Holder (z.B. manueller Start) werden NICHT
 *  übernommen; fremde Pid ⇒ false. Stale (Pid tot) ⇒ acquisitive. */
export function assumeOwnership(file: string): boolean {
  const l = readLock(file);
  const self: LockData = { pid: process.pid, ts: Date.now(), cwd: path.resolve(process.cwd()), role: "poller" };
  if (!l || !pidAlive(l.pid)) {
    return acquireLock(file, self).acquired;
  }
  if (l.pid === process.pid) return true;
  if (l.role === "starter" && String(l.cwd ?? "") === path.resolve(process.cwd())) {
    // Handoff: starter → poller (atomic rewrite mit eigenem Pid).
    const tmp = `${file}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(self));
      fs.renameSync(tmp, file);
      return true;
    } catch { return false; }
  }
  return false;
}

// ─── Standalone-runtime: Ownership übernehmen + Poll-Schleife ─────────────────

export async function mainLoop(): Promise<void> {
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
    if (!refreshLockIfOwner(localLockFile(cwd), process.pid, { role: "poller" })
      || !refreshLockIfOwner(globalLockFile(token), process.pid, { role: "poller" })) {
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

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(RUNTIME_TS);
if (isMain) mainLoop().catch((e) => { console.error(`[tg-poller] fatal: ${e?.message || e}`); process.exit(1); });
