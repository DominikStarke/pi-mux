/**
 * pi-mux telegram poller — Runtime: Ownership (Locks), ensurePoller,
 * Standalone-start (mainLoop). Der Poll-CORE (pollTelegramUpdates) liegt in
 * poller.ts und bleibt bewusst klein; diese Datei importiert ihn.
 *
 * Ownership (docs/spec-telegram-groups.md): DER RUNTER ist ein Singleton pro
 * Bot-Token — Ownership liegt ausschließlich im GLOBALEN Lock
 * `~/.mux/telegram/<token-hash>.lock` mit `role:"router"`. Es gibt bewusst KEINEN
 * zweiten (lokalen) Exklusions-Lock: sonst konsumierten zwei Consumer parallel.
 * Ein frischer LEGACY-Holder (`role:"poller"`/`"starter"`, Pid lebt) ⇒ der Router
 * startet NICHT und meldet die Migrationsdiagnose; ein alter (Pid tot) Holder
 * liefert sein cwd für die Offset-Übernahme (M1).
 * `MUX_TG_MODE=legacy-poller` bleibt als Rollback-Pfad erhalten (alter
 * Workspace-Poller mit lokalem Lock).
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
/** Betriebsart aus der Umgebung ableiten (Rollback `MUX_TG_MODE=legacy-poller`). */
export function tgModeFromEnv(mode?: string | null): TgMode {
  const raw = String(mode ?? process.env.MUX_TG_MODE ?? "router").trim();
  return raw === "legacy-poller" ? "legacy-poller" : "router";
}
/** Betriebsart → Lock-Modus (`poller` = alter Workspace-Poller). */
export function tgLockMode(mode: TgMode): "poller" | "router" {
  return mode === "legacy-poller" ? "poller" : "router";
}
/** Modus eines Lock-Holders (mode-Feld, sonst aus role abgeleitet). */
export function holderLockMode(h: LockData | null | undefined): "poller" | "router" | undefined {
  if (!h) return undefined;
  if (h.mode === "poller" || h.mode === "router") return h.mode;
  return h.role === "router" ? "router" : h.role === "poller" || h.role === "starter" ? "poller" : undefined;
}

/**
 * PFAD-AUFLÖSUNG EINES POLLER-/ROUTER-PROZESSES: Lock-Basis und Registry-Dir
 * sind ZWEI getrennte Werte. Vorher wurde die Registry-Dir als Lock-Basis
 * durchgereicht ⇒ Parent lockte `<base>/<hash>.lock`, Child `<base>/<hash>/<hash>.lock`
 * (zwei Consumer). `MUX_TELEGRAM_LOCK_DIR` ist NIE die Registry-Dir.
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
  } catch { /* schon weg */ }
}

// ─── ensurePoller (Starter: Locks atomar gewinnen, Child detached starten) ────

export type EnsureResult = { ok: boolean; spawned?: boolean; already?: boolean; error?: string; migrated?: boolean };

/** Lock-Holder lesen (Diagnose: legacy vs. router). */
function readHolder(file: string): LockData | null {
  return readLock(file);
}

/**
 * Shared Router für diesen Workspace sicherstellen: Workspace in der Registry
 * registrieren (Claims aus den Workspace-Dateien spiegeln) und den Router-Prozess
 * detached starten — Ownership ausschließlich über den globalen Token-Lock.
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
  // pro Token in `lockDir` (Basis!) und wandert UNVERÄNDERT als
  // MUX_TELEGRAM_LOCK_DIR zum Child; die Registry-Dir ist ein eigenes Feld
  // (MUX_TELEGRAM_ROUTER_DIR). Sonst lockt Parent `<base>/<hash>.lock` und Child
  // `<base>/<hash>/<hash>.lock` ⇒ nach Exit des Starters zwei Consumer.
  const regDir = routerDirForToken(token, lockDir);
  const globFile = globalLockFile(token, lockDir);
  const holder = readHolder(globFile);

  // 0) Ein lebender Holder der ANDEREN Betriebsart darf nicht parallel konsumieren.
  if (holder && alive(Number(holder.pid))) {
    const hm = holderLockMode(holder);
    if (hm !== wantLockMode) {
      return hm === "poller"
        ? {
            ok: false,
            error: `Legacy-Workspace-Poller läuft bereits (pid ${holder.pid} in ${holder.cwd ?? "?"}) — der Shared Router startet nicht parallel. ` +
                   `Bitte die Pi-Sessions mit TELEGRAM_POLL=1 neu starten (der alte Poller stirbt mit) oder MUX_TG_MODE=legacy-poller bewusst nutzen.`,
          }
        : {
            ok: false,
            error: `Shared Router läuft bereits (pid ${holder.pid} in ${holder.cwd ?? "?"}) — der Legacy-Poller startet nicht parallel. ` +
                   `Bitte den Router stoppen (MUX_TG_MODE=router) oder den Legacy-Poller bewusst beenden.`,
          };
    }
  }
  // Alter (Pid toter) Holder ⇒ sein cwd ist die M1-Offset-Quelle.
  const legacyCwd = holder && !alive(Number(holder.pid)) ? String(holder.cwd ?? "") : "";

  // 1) Registry: diesen Workspace veröffentlichen + Claims aus Workspace-Dateien.
  const register = opts?.registerImpl ?? registerWorkspace;
  const claimSync = opts?.claimSyncImpl ?? syncWorkspaceClaims;
  // Review C10: wenn die Registry den Workspace nicht annimmt, startet der
  // Router NICHT (ein nicht registrierter Workspace könnte nicht geroutet werden).
  if (register(resolved, { space, routeTo, tokenHash: tokenHash(token), pid: process.pid }, regDir) !== true) {
    return { ok: false, error: `Registry-Registrierung fehlgeschlagen (${regDir}) — Router nicht gestartet` };
  }
  // Review-Punkt 4: der Rückgabewert wird AUSGEWERTET (Fehler als Wert UND als
  // Exception), nicht nur ein try/catch — ein nicht gespiegelter Claim würde
  // sonst unbemerkt zu default-deny-Routing führen.
  try {
    const sync = claimSync(resolved, { dir: regDir, space }) as { error?: string } | undefined;
    if (sync && typeof sync === "object" && sync.error) {
      return { ok: false, error: `Claim-Spiegelung fehlgeschlagen: ${sync.error}` };
    }
  } catch (e: any) {
    return { ok: false, error: `Claim-Spiegelung fehlgeschlagen: ${String(e?.message ?? e)}` };
  }

  const self: LockData = { pid: process.pid, ts: Date.now(), cwd: resolved, role: "starter", mode: wantLockMode };
  const glob = acquireLock(globFile, self, alive);
  if (!glob.acquired) {
    const h = glob.holder;
    // Mode-aware: ein lebender Router bedient ALLE registrierten Workspaces
    // (gleicher Token) — same-mode „already" nur bei passendem Workspace bzw.
    // Shared-Router. Zwei Consumer unterschiedlicher/gleicher fremder Workspaces
    // ⇒ Verweigerung.
    if (h && String(h.cwd ?? "") === resolved) return { ok: true, already: true }; // gleicher Workspace
    if (mode === "router" && holderLockMode(h) === "router") return { ok: true, already: true };
    return { ok: false, error: `Bot-Token wird von ${h?.cwd ?? "?"} (pid ${h?.pid ?? "?"}) im ${holderLockMode(h) ?? "unbekannten"}-Modus gehalten — ${mode}-Start verweigert (kein paralleler Consumer).` };
  }

  // 2) Router detached starten (Log im Registry-Dir, pro Token — Review B11).
  const logFile = path.join(regDir, mode === "legacy-poller" ? "poller.log" : "router.log");
  fs.mkdirSync(regDir, { recursive: true });
  const out = fs.openSync(logFile, "a");
  try {
    const child = spawnImpl(resolveNodeBin(), [RUNTIME_TS], {
      detached: true, stdio: ["ignore", out, out],
      env: {
        ...process.env,
        MUX_PORT: String(process.env.MUX_PORT || 9417),
        MUX_TG_MODE: mode, // Umgebungs-Modus weiterreichen (Router ODER Legacy-Poller)
        MUX_TG_SPACE: space,
        MUX_TELEGRAM_LOCK_DIR: lockDir, // UNVERÄNDerte Basis für globalLockFile
        MUX_TELEGRAM_ROUTER_DIR: regDir, // Registry/Offset/State/Log pro Token
        ...(legacyCwd ? { MUX_TG_LEGACY_CWD: legacyCwd } : {}),
      },
      cwd: resolved,
    });
    child.on?.("error", (e: any) => { try { fs.appendFileSync(logFile, `[tg-router] ERROR: ${e.message}\n`); } catch {} });
    child.unref?.();
    return { ok: true, spawned: true, migrated: !!legacyCwd };
  } catch (e: any) {
    try { fs.appendFileSync(logFile, `[tg-router] THREW: ${e?.message || e}\n`); } catch {}
    try { if (glob.acquired) fs.unlinkSync(globFile); } catch { /* schon weg */ }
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
export function assumeOwnership(file: string, expectedMode: "poller" | "router" = "poller"): boolean {
  const l = readLock(file);
  const self: LockData = { pid: process.pid, ts: Date.now(), cwd: path.resolve(process.cwd()), role: expectedMode, mode: expectedMode };
  if (!l || !pidAlive(l.pid)) {
    return acquireLock(file, self).acquired;
  }
  if (l.pid === process.pid) return true;
  // Handoff NUR für ausdrücklich als starter markierte Locks — und dann nur für
  // die passende Betriebsart (mode). Ein manueller/fremder Lock (role poller
  // ohne starter-Markierung) wird weiterhin NICHT übernommen.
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

// ─── Standalone-runtime: Ownership übernehmen + Poll-Schleife ─────────────────

/**
 * Start-Entscheidung des Routers (PURE, testbar): wendet eine explizite
 * Migrationsentscheidung aus der Umgebung an und liefert den Start-Offset —
 * fail-closed (`ok:false`), wenn weder Legacy-Holder noch Entscheidung
 * bekannt sind. NIE automatisch max() über Workspace-Offsets.
 */
export function routerStartupDecision(opts: {
  dir?: string;
  legacyCwd?: string | null;
  migrationMode?: string | null;
} = {}): ReturnType<typeof decideStartOffset> {
  // Registry-Dir (pro Token) — NICHT die Lock-Basis.
  const dir = opts.dir ?? routerDirForToken(process.env.TELEGRAM_BOT_TOKEN, String(process.env.MUX_TELEGRAM_LOCK_DIR ?? "").trim() || defaultLockDir());
  const mode = String(opts.migrationMode ?? "").trim();
  // Nur INITIAL migrieren: ein vorhandener zentraler Offset hat Vorrang und die
  // Migrationsentscheidung wird nicht erneut ausgelöst (Restart-Semantik).
  if (!mode || readCentralOffset(dir) !== null) return decideStartOffset({ dir, legacyCwd: opts.legacyCwd ?? null });
  applyOffsetMigration(mode, { dir, legacyCwd: opts.legacyCwd ?? null });
  return decideStartOffset({ dir, legacyCwd: opts.legacyCwd ?? null });
}

/** Router-Loop: Ownership übernehmen, Offset-Entscheidung, dann pollRoutedUpdates.
 *  Fail-closed bei fehlender Migrationsentscheidung: KEIN getUpdates, aber
 *  Diagnosis in router-state.json + Log (Wiederholung pro Iteration). */
async function routerLoop(): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const paths = resolveRuntimePaths(token, process.env); // Lock-Basis ≠ Registry-Dir
  const glob = paths.lockFile;
  const regDir = paths.regDir;
  if (!token) { console.error("[tg-router] ohne Token beenden"); process.exit(1); }
  if (!assumeOwnership(glob, "router")) {
    console.error("[tg-router] Lock-Ownership verloren (fremder Holder) — beende");
    process.exit(1);
  }
  const log = (s: string) => { try { console.log(`[tg-router] ${s}`); } catch {} };

  const legacyCwd = process.env.MUX_TG_LEGACY_CWD?.trim() || null;

  let backoff = 2_000;
  for (;;) {
    if (!refreshLockIfOwner(glob, process.pid, { role: "router", mode: "router" })) {
      console.error("[tg-router] Lock-Ownership während des Betriebs verloren — beende");
      process.exit(1);
    }
    const decision = routerStartupDecision({ dir: regDir, legacyCwd, migrationMode: process.env.TELEGRAM_OFFSET_MIGRATION });
    if (!decision.ok) {
      const detail = `Offset-Migration nötig: kein aktiver Legacy-Holder und keine explizite Entscheidung. ` +
        `Kandidaten: ${decision.candidates.map((c) => `${c.cwd}=${c.offset ?? "-"}`).join(", ") || "(keine)"} — ` +
        `entscheide explizit mit TELEGRAM_OFFSET_MIGRATION=skip-backlog|replay (kein automatischer max()).`;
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
  if (!token) { console.error("[tg-poller] ohne Token beenden"); process.exit(1); }
  // Globaler Lock = TOKEN-Hash in der LOCK-BASIS (nie in der Registry-Dir).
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

export async function mainLoop(): Promise<void> {
  if ((process.env.MUX_TG_MODE || "router") === "legacy-poller") return legacyPollerLoop();
  return routerLoop();
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(RUNTIME_TS);
if (isMain) mainLoop().catch((e) => { console.error(`[tg-router] fatal: ${e?.message || e}`); process.exit(1); });
