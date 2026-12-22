/**
 * pi-mux telegram — Lock-Primitiv für Poller-Ownership (ein Poller pro
 * Workspace/Token). Acquisition ist ATOMISCH (O_EXCL-Create) — zwei konkurrierende
 * Starter können denselben Lock nicht beide gewinnen; Refresh ist nur für den
 * Owner erlaubt (read-then-atomic-write) und der Owner prüft vor JEDEM Refresh,
 * ob er ihn noch hält (fremder Holder ⇒ exits).
 */
import * as fs from "node:fs";
import * as path from "node:path";

export type LockData = { pid: number; ts: number; cwd?: string; role?: "starter" | "poller" | "router"; mode?: "poller" | "router" };

export const LOCK_STALE_MS = 60_000;

export function pidAlive(pid: unknown): boolean {
  const p = Number(pid);
  if (!Number.isInteger(p) || p <= 0) return false;
  try { process.kill(p, 0); return true; } catch { return false; }
}

export function readLock(file: string): LockData | null {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

/** Stale = Pid tot ODER (Pid tot nicht nachweisbar und ts zu alt) — pragmatisch:
 *  Pid tot ⇒ stale; lebender Pid ⇒ frisch (ts dient nur als Diagnose). */
export function isStale(lock: LockData | null, alive: (p: number) => boolean = pidAlive): boolean {
  if (!lock || !lock.pid) return true;
  return !alive(lock.pid);
}

export type AcquireResult =
  | { acquired: true }
  | { acquired: false; holder: LockData | null; reason: string };

/** Atomare Acquisition: O_EXCL-Create; Existenz ⇒ Holder prüfen, stale ⇒ einmal
 *  Takeover (unlink+retry). Bei Rate-Konflikt gewinnt der andere Starter. */
export function acquireLock(file: string, data: LockData, alive?: (p: number) => boolean): AcquireResult {
  const isAlive = alive ?? pidAlive;
  const write = () => {
    const fd = fs.openSync(file, "wx"); // EXKLUSIV — wirft EEXIST bei vorhanden
    try { fs.writeSync(fd, JSON.stringify(data)); } finally { fs.closeSync(fd); }
  };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    write();
    return { acquired: true };
  } catch (e: any) {
    if (e?.code !== "EEXIST") return { acquired: false, holder: null, reason: String(e?.message || e) };
    const holder = readLock(file);
    if (holder && !isStale(holder, isAlive)) {
      return { acquired: false, holder, reason: `lock held by pid ${holder.pid}` };
    }
    // stale (Pid tot) → einmaliger Takeover; Rate-Konflikt: der andere gewinnt.
    try { fs.unlinkSync(file); } catch { /* zwischenzeitlich neu erzeugt */ }
    try {
      write();
      return { acquired: true };
    } catch {
      const h2 = readLock(file);
      return { acquired: false, holder: h2, reason: "takeover race lost" };
    }
  }
}

/** Owner-Check: hält genau dieser Pid den Lock? */
export function isLockOwner(file: string, pid: number): boolean {
  const l = readLock(file);
  return !!l && l.pid === pid;
}

/** Lock nur freigeben, wenn dieser Pid der Owner ist (best effort, wirft nie). */
export function releaseLockIfOwner(file: string, pid: number): boolean {
  try {
    if (isLockOwner(file, pid)) { fs.unlinkSync(file); return true; }
    return false;
  } catch { return false; }
}

/** Refresh NUR als Owner (read-then-atomic-write); false ⇒ Ownership verloren. */
export function refreshLockIfOwner(file: string, pid: number, data?: Partial<LockData>): boolean {
  const l = readLock(file);
  if (!l || l.pid !== pid) return false;
  const next: LockData = { pid, ts: Date.now(), ...data, ...({ cwd: data?.cwd ?? l.cwd }) };
  const tmp = `${file}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(next));
    fs.renameSync(tmp, file);
    return true;
  } catch { return false; }
}
