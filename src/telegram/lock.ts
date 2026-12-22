/**
 * pi-mux telegram — lock primitive for poller ownership (one poller per
 * workspace/token). Acquisition is ATOMIC (O_EXCL create) — two competing
 * starters cannot both win the same lock; refresh is only allowed for the owner
 * (read-then-atomic-write) and the owner checks before EVERY refresh whether it
 * still holds it (foreign holder ⇒ exits).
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

/** Stale = pid dead OR (pid death not provable and ts too old) — pragmatic:
 *  pid dead ⇒ stale; live pid ⇒ fresh (ts is diagnostics only). */
export function isStale(lock: LockData | null, alive: (p: number) => boolean = pidAlive): boolean {
  if (!lock || !lock.pid) return true;
  return !alive(lock.pid);
}

export type AcquireResult =
  | { acquired: true }
  | { acquired: false; holder: LockData | null; reason: string };

/** Atomic acquisition: O_EXCL create; exists ⇒ check the holder, stale ⇒ one
 *  takeover (unlink+retry). On a race the other starter wins. */
export function acquireLock(file: string, data: LockData, alive?: (p: number) => boolean): AcquireResult {
  const isAlive = alive ?? pidAlive;
  const write = () => {
    const fd = fs.openSync(file, "wx"); // EXCLUSIVE — throws EEXIST when present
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

/** Owner check: does exactly this pid hold the lock? */
export function isLockOwner(file: string, pid: number): boolean {
  const l = readLock(file);
  return !!l && l.pid === pid;
}

/** Release the lock only when this pid owns it (best effort, never throws). */
export function releaseLockIfOwner(file: string, pid: number): boolean {
  try {
    if (isLockOwner(file, pid)) { fs.unlinkSync(file); return true; }
    return false;
  } catch { return false; }
}

/** Refresh ONLY as owner (read-then-atomic-write); false ⇒ ownership lost. */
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
