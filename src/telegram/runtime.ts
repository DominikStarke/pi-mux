/**
 * pi-mux telegram poller — runtime: ownership (locks), ensurePoller,
 * standalone start (mainLoop). The poll CORE (pollTelegramUpdates) lives in
 * poller.ts and stays deliberately small; this file imports it.
 *
 * Ownership (docs/spec-telegram-groups.md): THE ROUTER is a singleton per bot
 * token — ownership lives exclusively in the GLOBAL lock
 * `~/.mux/telegram/<token-hash>.lock` with `role:"router"`. There is deliberately
 * NO second (local) exclusion lock: otherwise two consumers would run in parallel.
 * A live LEGACY holder (`role:"poller"`/`"starter"`, pid alive) ⇒ the router does
 * NOT start and reports the migration diagnosis; an old (dead pid) holder supplies
 * its cwd for the offset takeover (M1).
 * `MUX_TG_MODE=legacy-poller` remains as a rollback path (old per-workspace
 * poller with a local lock).
 *
 * Runnable directly: `node src/telegram/runtime.ts` (node built-ins + type stripping).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
// Import existing functions (no mirrors — otherwise symlinks/realpath or node
// resolution diverge). Import only, no file changes.
import { resolveNodeBin } from "../message/config.ts";
import { redactSecret, tokenHash, defaultLockDir, globalLockDir } from "./shared.ts";
import { acquireLock, refreshLockIfOwner, readLock, pidAlive, type LockData } from "./lock.ts";
import { pollTelegramUpdates } from "./poller.ts";
import { pollRoutedUpdates } from "./router.ts";
import { computeSpaceId } from "../message/session.ts";
import { registerWorkspace, writeRouterState, routerDirForToken, decideStartOffset, applyOffsetMigration, readCentralOffset, OFFSET_SKIP_BACKLOG } from "./registry.ts";
import { syncWorkspaceClaims } from "./group.ts";

const RUNTIME_TS = path.join(path.dirname(fileURLToPath(import.meta.url)), "runtime.ts");

// ─── Lock-Dateien ─────────────────────────────────────────────────────────────

export function localLockFile(cwd: string): string {
  return path.join(cwd, ".mux", "telegram-poller.lock");
}
export function globalLockFile(token: string, dir = defaultLockDir()): string {
  return path.join(dir, `${tokenHash(token)}.lock`);
}

// ─── Betriebsart (Router vs. Legacy-Poller) ────────────────────────────────

export type TgMode = "router" | "legacy-poller";
/** Derive the operating mode from the environment (rollback `MUX_TG_MODE=legacy-poller`). */
export function tgModeFromEnv(mode?: string | null): TgMode {
  const raw = String(mode ?? process.env.MUX_TG_MODE ?? "router").trim();
  return raw === "legacy-poller" ? "legacy-poller" : "router";
}
/** Betriebsart → Lock-Modus (`poller` = alter Workspace-Poller). */
export function tgLockMode(mode: TgMode): "poller" | "router" {
  return mode === "legacy-poller" ? "poller" : "router";
}
/** Mode of a lock holder (mode field, otherwise derived from role). */
export function holderLockMode(h: LockData | null | undefined): "poller" | "router" | undefined {
  if (!h) return undefined;
  if (h.mode === "poller" || h.mode === "router") return h.mode;
  return h.role === "router" ? "router" : h.role === "poller" || h.role === "starter" ? "poller" : undefined;
}

/**
 * PATH RESOLUTION OF A POLLER/ROUTER PROCESS: the lock base and the registry dir
 * are TWO separate values. Earlier the registry dir was used as the lock base
 * passed through ⇒ the parent locked `<base>/<hash>.lock`, the child
 * `<base>/<hash>/<hash>.lock` (two consumers). `MUX_TELEGRAM_LOCK_DIR` is NEVER
 * the registry dir.
 */
export function resolveRuntimePaths(token?: string | null, env: Record<string, string | undefined> = process.env): { lockDir: string; regDir: string; lockFile: string } {
  const t = String(token ?? "").trim();
  const lockDir = String(env.MUX_TELEGRAM_LOCK_DIR ?? "").trim() || defaultLockDir();
  const regDir = String(env.MUX_TELEGRAM_ROUTER_DIR ?? "").trim() || routerDirForToken(t, lockDir);
  return { lockDir, regDir, lockFile: globalLockFile(t, lockDir) };
}

function releaseIfOwned(file: string): void {
  try {
    const l = readLock(file);
    if (l && l.pid === process.pid) fs.unlinkSync(file);
  } catch { /* already gone */ }
}

// ─── ensurePoller (Starter: Locks atomar gewinnen, Child detached starten) ────

export type EnsureResult = { ok: boolean; spawned?: boolean; already?: boolean; error?: string; migrated?: boolean };

/** Lock-Holder lesen (Diagnose: legacy vs. router). */
function readHolder(file: string): LockData | null {
  return readLock(file);
}

/**
 * Make sure the shared router serves this workspace: register the workspace in
 * the registry (mirror the claims from the workspace files) and start the router
 * process detached — ownership exclusively through the global token lock.
 */
export function ensurePoller(cwd: string, opts?: {
  pidAlive?: (p: number) => boolean;
  lockDir?: string;
  token?: string;
  mode?: TgMode;
  spawnImpl?: (cmd: string, args: string[], o: any) => any;
  routeTo?: string;
  space?: string;
  registerImpl?: (cwd: string, info: any, dir: string) => boolean;
  claimSyncImpl?: (cwd: string, o: any) => unknown;
}): EnsureResult {
  const token = opts?.token ?? process.env.TELEGRAM_BOT_TOKEN;
  const alive = opts?.pidAlive ?? pidAlive;
  const lockDir = opts?.lockDir ?? defaultLockDir();
  const spawnImpl = opts?.spawnImpl ?? spawn;
  const routeTo = opts?.routeTo || process.env.TELEGRAM_ROUTE_TO || "orchestrator";
  const mode = tgModeFromEnv(opts?.mode);
  const wantLockMode = tgLockMode(mode);
  const resolved = path.resolve(cwd);
  const space = opts?.space ?? computeSpaceId(resolved);
  if (!token) return { ok: false, error: "TELEGRAM_BOT_TOKEN fehlt" };
  if (process.env.TELEGRAM_POLL !== "1") return { ok: false, error: "TELEGRAM_POLL!=1 (explizites Opt-in fehlt)" };

  // Registry/Offset/State liegen PRO TOKEN (Review B7) — der globale Lock bleibt
  // per token in `lockDir` (the base!) and travels UNCHANGED to the child as
  // MUX_TELEGRAM_LOCK_DIR; the registry dir is a separate field
  // (MUX_TELEGRAM_ROUTER_DIR). Otherwise the parent locks `<base>/<hash>.lock`
  // and the child `<base>/<hash>/<hash>.lock` ⇒ two consumers after the starter
  // exits.
  const regDir = routerDirForToken(token, lockDir);
  const globFile = globalLockFile(token, lockDir);
  const holder = readHolder(globFile);

  // 0) A live holder of the OTHER operating mode must not consume in parallel.
  if (holder && alive(Number(holder.pid))) {
    const hm = holderLockMode(holder);
    if (hm !== wantLockMode) {
      return hm === "poller"
        ? {
            ok: false,
            error: `A legacy workspace poller is already running (pid ${holder.pid} in ${holder.cwd ?? "?"}) — the shared router does not start in parallel. ` +
                   `Please restart the pi sessions with TELEGRAM_POLL=1 (the old poller dies with them) or use MUX_TG_MODE=legacy-poller deliberately.`,
          }
        : {
            ok: false,
            error: `A shared router is already running (pid ${holder.pid} in ${holder.cwd ?? "?"}) — the legacy poller does not start in parallel. ` +
                   `Please stop the router (MUX_TG_MODE=router) or shut the legacy poller down deliberately.`,
          };
    }
  }
  // An old (dead pid) holder ⇒ its cwd is the M1 offset source.
  const legacyCwd = holder && !alive(Number(holder.pid)) ? String(holder.cwd ?? "") : "";

  // 1) Registry: publish this workspace + mirror claims from the workspace files.
  const register = opts?.registerImpl ?? registerWorkspace;
  const claimSync = opts?.claimSyncImpl ?? syncWorkspaceClaims;
  // If the registry does not accept the workspace, the router does NOT start
  // (an unregistered workspace could not be routed).
  if (register(resolved, { space, routeTo, tokenHash: tokenHash(token), pid: process.pid }, regDir) !== true) {
    return { ok: false, error: `Registry registration failed (${regDir}) — router not started` };
  }
  // The return value is EVALUATED (errors as a value AND as an exception), not
  // just a try/catch — an unmirrored claim would otherwise lead to default-deny
  // routing without anyone noticing.
  try {
    const sync = claimSync(resolved, { dir: regDir, space }) as { error?: string } | undefined;
    if (sync && typeof sync === "object" && sync.error) {
      return { ok: false, error: `Claim mirroring failed: ${sync.error}` };
    }
  } catch (e: any) {
    return { ok: false, error: `Claim mirroring failed: ${String(e?.message ?? e)}` };
  }

  const self: LockData = { pid: process.pid, ts: Date.now(), cwd: resolved, role: "starter", mode: wantLockMode };
  const glob = acquireLock(globFile, self, alive);
  if (!glob.acquired) {
    const h = glob.holder;
    // Mode-aware: a live router serves ALL registered workspaces (same token) —
    // "already" in the same mode only for a matching workspace or the shared
    // router. Two consumers from different/foreign workspaces ⇒ refusal.
    if (h && String(h.cwd ?? "") === resolved) return { ok: true, already: true }; // same workspace
    if (mode === "router" && holderLockMode(h) === "router") return { ok: true, already: true };
    return { ok: false, error: `The bot token is held by ${h?.cwd ?? "?"} (pid ${h?.pid ?? "?"}) in ${holderLockMode(h) ?? "unknown"} mode — ${mode} start refused (no parallel consumer).` };
  }

  // 2) Start the router detached (log in the registry dir, per token).
  const logFile = path.join(regDir, mode === "legacy-poller" ? "poller.log" : "router.log");
  fs.mkdirSync(regDir, { recursive: true });
  const out = fs.openSync(logFile, "a");
  try {
    const child = spawnImpl(resolveNodeBin(), [RUNTIME_TS], {
      detached: true, stdio: ["ignore", out, out],
      env: {
        ...process.env,
        MUX_PORT: String(process.env.MUX_PORT || 9417),
        MUX_TG_MODE: mode, // pass the environment mode on (router OR legacy poller)
        MUX_TG_SPACE: space,
        MUX_TELEGRAM_LOCK_DIR: lockDir, // unchanged base for globalLockFile
        MUX_TELEGRAM_ROUTER_DIR: regDir, // registry/offset/state/log per token
        ...(legacyCwd ? { MUX_TG_LEGACY_CWD: legacyCwd } : {}),
      },
      cwd: resolved,
    });
    child.on?.("error", (e: any) => { try { fs.appendFileSync(logFile, `[tg-router] ERROR: ${e.message}\n`); } catch {} });
    child.unref?.();
    return { ok: true, spawned: true, migrated: !!legacyCwd };
  } catch (e: any) {
    try { fs.appendFileSync(logFile, `[tg-router] THREW: ${e?.message || e}\n`); } catch {}
    try { if (glob.acquired) fs.unlinkSync(globFile); } catch { /* already gone */ }
    return { ok: false, error: `spawn failed: ${e?.message || e}` };
  } finally {
    try { fs.closeSync(out); } catch {}
  }
}

// ─── Ownership handoff (only for locks explicitly marked as starter) ─────────

/** The child takes over lock ownership from the starter — ONLY when the lock is
 *  explicitly marked as starter (role:"starter") and the cwd matches.
 *  Arbitrary live same-cwd holders (e.g. a manual start) are NOT taken over;
 *  foreign pid ⇒ false. Stale (dead pid) ⇒ acquisitive. */
export function assumeOwnership(file: string, expectedMode: "poller" | "router" = "poller"): boolean {
  const l = readLock(file);
  const self: LockData = { pid: process.pid, ts: Date.now(), cwd: path.resolve(process.cwd()), role: expectedMode, mode: expectedMode };
  if (!l || !pidAlive(l.pid)) {
    return acquireLock(file, self).acquired;
  }
  if (l.pid === process.pid) return true;
  // Handoff only for locks explicitly marked as starter — and then only for the
  // matching operating mode (mode). A manual/foreign lock (role poller without a
  // starter mark) is still NOT taken over.
  const modeOk = l.mode === undefined || l.mode === expectedMode;
  if (l.role === "starter" && modeOk && String(l.cwd ?? "") === path.resolve(process.cwd())) {
    const tmp = `${file}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(self));
      fs.renameSync(tmp, file);
      return true;
    } catch { return false; }
  }
  return false;
}

// ─── Standalone runtime: take over ownership + poll loop ────────────────────

/**
 * Router start decision (PURE, testable): applies an explicit migration decision
 * from the environment and returns the start offset — fail-closed (`ok:false`)
 * when neither a legacy holder nor a decision is known. NEVER automatically
 * max() over workspace offsets.
 */
export function routerStartupDecision(opts: {
  dir?: string;
  legacyCwd?: string | null;
  migrationMode?: string | null;
} = {}): ReturnType<typeof decideStartOffset> {
  // Registry-Dir (pro Token) — NICHT die Lock-Basis.
  const dir = opts.dir ?? routerDirForToken(process.env.TELEGRAM_BOT_TOKEN, String(process.env.MUX_TELEGRAM_LOCK_DIR ?? "").trim() || defaultLockDir());
  const mode = String(opts.migrationMode ?? "").trim();
  // Migrate only INITIALLY: an existing central offset takes precedence and the
  // migration decision is not triggered again (restart semantics).
  if (!mode || readCentralOffset(dir) !== null) return decideStartOffset({ dir, legacyCwd: opts.legacyCwd ?? null });
  applyOffsetMigration(mode, { dir, legacyCwd: opts.legacyCwd ?? null });
  return decideStartOffset({ dir, legacyCwd: opts.legacyCwd ?? null });
}

/** Router loop: take over ownership, decide the offset, then pollRoutedUpdates.
 *  Fail-closed without a migration decision: NO getUpdates, but
 *  Diagnosis in router-state.json + Log (Wiederholung pro Iteration). */
async function routerLoop(): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const paths = resolveRuntimePaths(token, process.env); // Lock-Basis ≠ Registry-Dir
  const glob = paths.lockFile;
  const regDir = paths.regDir;
  if (!token) { console.error("[tg-router] exiting without a token"); process.exit(1); }
  if (!assumeOwnership(glob, "router")) {
    console.error("[tg-router] Lock-Ownership verloren (fremder Holder) — beende");
    process.exit(1);
  }
  const log = (s: string) => { try { console.log(`[tg-router] ${s}`); } catch {} };

  const legacyCwd = process.env.MUX_TG_LEGACY_CWD?.trim() || null;

  let backoff = 2_000;
  for (;;) {
    if (!refreshLockIfOwner(glob, process.pid, { role: "router", mode: "router" })) {
      console.error("[tg-router] lost lock ownership while running — exiting");
      process.exit(1);
    }
    const decision = routerStartupDecision({ dir: regDir, legacyCwd, migrationMode: process.env.TELEGRAM_OFFSET_MIGRATION });
    if (!decision.ok) {
      const detail = `Offset migration required: no active legacy holder and no explicit decision. ` +
        `Kandidaten: ${decision.candidates.map((c) => `${c.cwd}=${c.offset ?? "-"}`).join(", ") || "(keine)"} — ` +
        `decide explicitly with TELEGRAM_OFFSET_MIGRATION=skip-backlog|replay (never an automatic max()).`;
      writeRouterState({ pid: process.pid, mode: "router", blocked: "offset-migration-required", lastError: detail }, regDir);
      log(detail);
      await new Promise((res) => setTimeout(res, Math.max(backoff, 30_000)));
      continue;
    }
    if (decision.offset === OFFSET_SKIP_BACKLOG) {
      writeRouterState({ pid: process.pid, mode: "router", phase: "skip-backlog", lastPollAt: new Date().toISOString() }, regDir);
    }
    const r = await pollRoutedUpdates({ token, dir: regDir, offset: decision.offset });
    writeRouterState({ pid: process.pid, mode: "router", lastPollAt: new Date().toISOString(), lastOffset: r.nextOffset, ...(r.error ? { lastError: r.error } : {}) }, regDir);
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

/** Rollback-Pfad: alter Workspace-Poller (pro Workspace, lokaler Lock). */
async function legacyPollerLoop(): Promise<void> {
  const cwd = process.cwd();
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) { console.error("[tg-poller] exiting without a token"); process.exit(1); }
  // Global lock = token hash in the LOCK BASE (never in the registry dir).
  const glob = resolveRuntimePaths(token, process.env).lockFile;
  const local = localLockFile(cwd);
  if (!assumeOwnership(local, "poller") || !assumeOwnership(glob, "poller")) {
    console.error("[tg-poller] Lock-Ownership verloren (fremder Holder) — beende");
    process.exit(1);
  }
  const log = (s: string) => { try { console.log(`[tg-poller] ${s}`); } catch {} };
  let backoff = 2_000;
  for (;;) {
    if (!refreshLockIfOwner(local, process.pid, { role: "poller", mode: "poller" })
      || !refreshLockIfOwner(glob, process.pid, { role: "poller", mode: "poller" })) {
      console.error("[tg-poller] lost lock ownership while running — exiting");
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

export async function mainLoop(): Promise<void> {
  if ((process.env.MUX_TG_MODE || "router") === "legacy-poller") return legacyPollerLoop();
  return routerLoop();
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(RUNTIME_TS);
if (isMain) mainLoop().catch((e) => { console.error(`[tg-router] fatal: ${e?.message || e}`); process.exit(1); });
