/**
 * pi-mux telegram — GLOBALE Workspace-Registry (Spec docs/spec-telegram-groups.md).
 *
 * Ein Shared Router pro Bot-Token braucht einen globalen Ort, um
 *   chat_id → Workspace  (Routing),
 *   startgroup-/pairing-Token-Hash → Workspace  (Onboarding-Disambiguierung),
 *   zentralen Offset + Migrationsentscheidung  (genau ein Consumer)
 * abzulegen. Alles in `globalLockDir()` (Default `~/.mux/telegram`, Override
 * `MUX_TELEGRAM_LOCK_DIR`), damit mehrere Workspaces denselben Ort sehen.
 *
 * Regeln:
 *  - NUR Token-Hashes global (sha256), der Roh-Token bleibt im Workspace-File.
 *  - Atomic (tmp+rename), serialisiert über einen Registry-Lock; wirft nie.
 *  - Kollaboration statt Wettrennen: Chat-Claims kommen aus den Workspace-
 *    Dateien (space-validiert), die Start-/Registrierungsreihenfolge ist egal —
 *    ein Konflikt macht den Chat AMBIGU (default-deny für alle), nie last/first.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { globalLockDir, tokenHash } from "./shared.ts";
import { acquireLock, releaseLockIfOwner, type LockData } from "./lock.ts";

export const REGISTRY_VERSION = 1;
/** TTL für Token-Index-Einträge (Fallback, wenn kein Ablauf im Entry steht). */
export const TOKEN_INDEX_TTL_MS = 15 * 60 * 1000;
/** Expliziter Migrationsmodus „Backlog verwerfen": der Router holt die
 *  aktuellen Updates ab, verschiebt den Offset aber OHNE Zustellung. */
export const OFFSET_SKIP_BACKLOG = -1;

export type WorkspaceEntry = {
  space: string;
  cwd: string;
  routeTo: string;
  tokenHash: string;
  pid?: number;
  updatedAt: string;
};
export type ChatClaim = {
  space: string;
  cwd: string;
  kind: "group" | "private";
  source: "group-binding" | "workspace-file" | "manual";
  /** true ⇒ dieser Chat wird an keinen Workspace ausgeliefert (Kollision oder
   *  durch Gruppen-Confirm deaktivierten Legacy-Chat). */
  disabled?: boolean;
  disabledReason?: string;
  /** true ⇒ zwei Workspaces beanspruchen denselben Chat → default-deny. */
  ambiguous?: boolean;
  conflicts?: string[];
  updatedAt: string;
};
export type TokenEntry = { space: string; cwd: string; expiresAt: number };
export type HealthEntry = { chatId: string; memberOk: boolean; note?: string; at: string };

export type Registry = {
  version: number;
  workspaces: Record<string, WorkspaceEntry>;
  chats: Record<string, ChatClaim>;
  startTokens: Record<string, TokenEntry>;
  pairTokens: Record<string, TokenEntry>;
  health: Record<string, HealthEntry>;
};

export function telegramGlobalDir(): string {
  return globalLockDir();
}

/**
 * Registry-/Offset-/State-Verzeichnis PRO BOT-TOKEN (Review B7): vorher waren
 * Registry, Offset, Migration und Router-State über alle Tokens geteilt — ein
 * zweiter Bot hätte die Claims/Offsets des ersten überschrieben. Der globale
 * Lock bleibt pro Token (Dateiname = Token-Hash), liegt aber in `base`.
 */
export function routerDirForToken(token?: string | null, base = globalLockDir()): string {
  const t = String(token ?? "").trim();
  return t ? path.join(base, tokenHash(t)) : base;
}
/** Default-Registry-Dir: pro Token, ohne Token die Basis (Tests/Legacy). */
export function defaultRegistryDir(): string {
  return routerDirForToken(process.env.TELEGRAM_BOT_TOKEN);
}
export function registryFile(dir = defaultRegistryDir()): string {
  return path.join(dir, "registry.json");
}
export function registryLockFile(dir = defaultRegistryDir()): string {
  return path.join(dir, "registry.lock");
}
export function centralOffsetFile(dir = defaultRegistryDir()): string {
  return path.join(dir, "offset.json");
}
export function migrationFile(dir = defaultRegistryDir()): string {
  return path.join(dir, "migration.json");
}
export function routerStateFile(dir = defaultRegistryDir()): string {
  return path.join(dir, "router-state.json");
}

function readJson(file: string): any {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}
function writeJsonAtomic(file: string, data: unknown): void {
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

function emptyRegistry(): Registry {
  return { version: REGISTRY_VERSION, workspaces: {}, chats: {}, startTokens: {}, pairTokens: {}, health: {} };
}

/** Registry lesen — fehlend/kaputt ⇒ leere Registry (nie werfen). */
export function readRegistry(dir = defaultRegistryDir()): Registry {
  const doc = readJson(registryFile(dir));
  const base = emptyRegistry();
  if (!doc || typeof doc !== "object") return base;
  for (const key of ["workspaces", "chats", "startTokens", "pairTokens", "health"] as const) {
    if (doc[key] && typeof doc[key] === "object") (base as any)[key] = doc[key];
  }
  base.version = Number(doc.version) || REGISTRY_VERSION;
  return base;
}

function pruneExpired(reg: Registry, now: number): void {
  for (const bucket of ["startTokens", "pairTokens"] as const) {
    for (const [hash, entry] of Object.entries(reg[bucket] ?? {})) {
      const exp = Number(entry?.expiresAt ?? 0);
      if (!exp || now > exp) delete reg[bucket][hash];
    }
  }
}

/** Read-Modify-Write unter Registry-Lock (serialisiert mehrere Workspaces).
 *  Lock nicht obtained ⇒ best effort ohne Schreibzugriff (ok:false). */
export function mutateRegistry<T>(dir: string, fn: (reg: Registry) => T): { ok: boolean; value?: T; reg: Registry } {
  const lock = acquireLock(registryLockFile(dir), { pid: process.pid, ts: Date.now(), role: "starter" } as LockData, undefined);
  if (!lock.acquired) return { ok: false, reg: readRegistry(dir) };
  try {
    const reg = readRegistry(dir);
    pruneExpired(reg, Date.now());
    const value = fn(reg);
    writeJsonAtomic(registryFile(dir), reg);
    return { ok: true, value, reg };
  } finally {
    releaseLockIfOwner(registryLockFile(dir), process.pid);
  }
}

// ─── Workspace-Registrierung ──────────────────────────────────────────────────

/** Workspace im Registry-Eintrag veröffentlichen (Router liest pro Durchlauf). */
export function registerWorkspace(cwd: string, info: { space: string; routeTo?: string; tokenHash: string; pid?: number }, dir = defaultRegistryDir()): boolean {
  try {
    const res = mutateRegistry(dir, (reg) => {
      reg.workspaces[info.space] = {
        space: info.space,
        cwd: path.resolve(String(cwd ?? "")),
        routeTo: String(info.routeTo ?? "orchestrator"),
        tokenHash: String(info.tokenHash ?? ""),
        pid: info.pid,
        updatedAt: new Date().toISOString(),
      };
    });
    return res.ok;
  } catch { return false; }
}

export function listWorkspaces(dir = defaultRegistryDir()): WorkspaceEntry[] {
  return Object.values(readRegistry(dir).workspaces ?? {});
}

// ─── Chat-Claims (Routing) ────────────────────────────────────────────────────

export type ClaimResult = { ok: boolean; reason?: "collision" | "disabled"; claim?: ChatClaim };

/**
 * Chat-Claim für einen Workspace setzen. Quelle ist IMMER die Workspace-Datei
 * (space-validiert) — nie die Reihenfolge der Registrierungen. Trägt ein
 * anderer Workspace denselben Chat ein ⇒ `ambiguous` (default-deny für ALLE),
 * kein last-/first-writer.
 */
export function claimChat(cwd: string, info: { space: string; chatId: string; kind: "group" | "private"; source: ChatClaim["source"]; disabled?: boolean; disabledReason?: string }, dir = defaultRegistryDir()): ClaimResult {
  const chatId = String(info.chatId ?? "").trim();
  if (!chatId) return { ok: false, reason: "disabled" };
  try {
    return mutateRegistry(dir, (reg) => {
      const existing = reg.chats[chatId];
      const now = new Date().toISOString();
      if (existing && existing.space !== info.space) {
        const conflicts = Array.from(new Set([...(existing.conflicts ?? [existing.space]), info.space]));
        reg.chats[chatId] = { ...existing, ambiguous: true, conflicts, updatedAt: now };
        return { ok: false, reason: "collision", claim: reg.chats[chatId] };
      }
      if (existing?.ambiguous && existing.space === info.space) return { ok: true, reason: "collision", claim: existing };
      // Ein bestehender Deaktivierungs-Claim wird NIEMALS still re-enabled: nur
      // ein expliziter `disabled:false`-Aufrufer darf ihn heben (grp. Confirm).
      const keepDisabled = !!existing?.disabled && info.disabled !== false;
      const disabled = keepDisabled ? true : !!info.disabled;
      reg.chats[chatId] = {
        space: info.space, cwd: path.resolve(String(cwd ?? "")), kind: info.kind, source: info.source,
        disabled,
        ...(disabled ? { disabledReason: keepDisabled ? existing?.disabledReason : info.disabledReason } : {}),
        ambiguous: false, updatedAt: now,
      };
      return { ok: true, claim: reg.chats[chatId] };
    }).value ?? { ok: false };
  } catch { return { ok: false }; }
}

/**
 * Claim gezielt setzen/restriieren (Rollback-Baustein für confirmGroupBinding):
 * `null` ⇒ Claim entfernen, Objekt ⇒ wiederherstellen.
 */
export function restoreChatClaim(chatId: string, claim: ChatClaim | null, dir = defaultRegistryDir()): boolean {
  const chat = String(chatId ?? "").trim();
  if (!chat) return false;
  try {
    return mutateRegistry(dir, (reg) => {
      if (claim === null) delete reg.chats[chat];
      else reg.chats[chat] = claim;
      return true;
    }).value === true;
  } catch { return false; }
}

/** Legacy-Claim eines Workspaces deaktivieren (nach Gruppen-Confirm): der
 *  globale Chat wird inbound NICHT mehr beliefert. Nur für eigene spaces. */
/** Ergebnis-Detail: "disabled" (getroffen), "absent" (kein Claim), "failed". */
export function disableChatResult(space: string, chatId: string, reason = "superseded-by-group", dir = defaultRegistryDir()): "disabled" | "absent" | "failed" {
  const chat = String(chatId ?? "").trim();
  if (!chat) return "failed";
  try {
    return mutateRegistry(dir, (reg) => {
      const existing = reg.chats[chat];
      if (!existing) return "absent";
      if (existing.space !== space) return "failed";
      reg.chats[chat] = { ...existing, disabled: true, disabledReason: reason, updatedAt: new Date().toISOString() };
      return "disabled";
    }).value ?? "failed";
  } catch { return "failed"; }
}

/** Legacy-Claim eines Workspaces deaktivieren (boolean-Ansicht von disableChatResult). */
export function disableChat(space: string, chatId: string, reason = "superseded-by-group", dir = defaultRegistryDir()): boolean {
  return disableChatResult(space, chatId, reason, dir) === "disabled";
}

export type ChatResolution =
  | { ok: true; space: string; cwd: string; kind: ChatClaim["kind"]; claim: ChatClaim }
  | { ok: false; reason: "unknown" | "ambiguous" | "disabled" };

/** chat_id → Workspace. Unbekannt, ambivalent oder deaktiviert ⇒ deny. */
export function resolveChat(chatId: unknown, dir = defaultRegistryDir()): ChatResolution {
  const chat = String(chatId ?? "").trim();
  const claim = readRegistry(dir).chats?.[chat];
  if (!claim) return { ok: false, reason: "unknown" };
  if (claim.ambiguous) return { ok: false, reason: "ambiguous" };
  if (claim.disabled) return { ok: false, reason: "disabled" };
  return { ok: true, space: claim.space, cwd: claim.cwd, kind: claim.kind, claim };
}

/** Health-Signal (my_chat_member): Bot-Status im Chat — NIE Routing-Quelle. */
export function noteChatHealth(chatId: unknown, info: { memberOk: boolean; note?: string }, dir = defaultRegistryDir()): void {
  const chat = String(chatId ?? "").trim();
  if (!chat) return;
  try {
    mutateRegistry(dir, (reg) => {
      reg.health[chat] = { chatId: chat, memberOk: !!info.memberOk, ...(info.note ? { note: String(info.note) } : {}), at: new Date().toISOString() };
    });
  } catch { /* Health ist best effort */ }
}

export function readChatHealth(chatId: unknown, dir = defaultRegistryDir()): HealthEntry | null {
  return readRegistry(dir).health?.[String(chatId ?? "").trim()] ?? null;
}

// ─── Token-Index (nur Hashes global) ──────────────────────────────────────────

export function tokenIndexHash(token: string): string {
  return createHash("sha256").update(String(token ?? "")).digest("hex");
}

function indexToken(bucket: "startTokens" | "pairTokens", token: string, cwd: string, space: string, ttlMs: number, dir: string, remove: boolean): boolean {
  const hash = tokenIndexHash(token);
  try {
    const res = mutateRegistry(dir, (reg) => {
      if (remove) { delete reg[bucket][hash]; return true; }
      reg[bucket][hash] = { space, cwd: path.resolve(String(cwd ?? "")), expiresAt: Date.now() + Math.max(1000, ttlMs) };
      return true;
    });
    return res.ok;
  } catch { return false; }
}

export function registerStartToken(token: string, cwd: string, space: string, ttlMs = TOKEN_INDEX_TTL_MS, dir = defaultRegistryDir()): boolean {
  return indexToken("startTokens", token, cwd, space, ttlMs, dir, false);
}
export function removeStartToken(token: string, dir = defaultRegistryDir()): boolean {
  return indexToken("startTokens", token, "", "", 0, dir, true);
}
/** Snapshot eines Token-Index-Eintrags (für transaktionalen Rollback). */
export function readStartTokenEntry(token: string, dir = defaultRegistryDir()): TokenEntry | null {
  const e = readRegistry(dir).startTokens?.[tokenIndexHash(String(token ?? ""))];
  return e ? { ...e } : null;
}
/** Token-Index-Eintrag gezielt setzen/entfernen (Rollback-Baustein):
 *  `null` ⇒ entfernen, Objekt ⇒ wiederherstellen. */
export function restoreStartToken(token: string, entry: TokenEntry | null, dir = defaultRegistryDir()): boolean {
  const hash = tokenIndexHash(String(token ?? ""));
  if (!hash) return false;
  try {
    return mutateRegistry(dir, (reg) => {
      if (entry === null) delete reg.startTokens[hash];
      else reg.startTokens[hash] = entry;
      return true;
    }).value === true;
  } catch { return false; }
}
export function lookupStartToken(token: unknown, dir = defaultRegistryDir()): TokenEntry | null {
  const hash = tokenIndexHash(String(token ?? ""));
  const entry = readRegistry(dir).startTokens?.[hash];
  if (!entry) return null;
  if (Date.now() > Number(entry.expiresAt ?? 0)) return null;
  return entry;
}
export function registerPairToken(token: string, cwd: string, space: string, ttlMs = TOKEN_INDEX_TTL_MS, dir = defaultRegistryDir()): boolean {
  return indexToken("pairTokens", token, cwd, space, ttlMs, dir, false);
}
export function removePairToken(token: string, dir = defaultRegistryDir()): boolean {
  return indexToken("pairTokens", token, "", "", 0, dir, true);
}
export function lookupPairToken(token: unknown, dir = defaultRegistryDir()): TokenEntry | null {
  const hash = tokenIndexHash(String(token ?? ""));
  const entry = readRegistry(dir).pairTokens?.[hash];
  if (!entry) return null;
  if (Date.now() > Number(entry.expiresAt ?? 0)) return null;
  return entry;
}

// ─── Zentraler Offset + Migrationsentscheidung ────────────────────────────────

export function readCentralOffset(dir = defaultRegistryDir()): number | null {
  const n = Number(readJson(centralOffsetFile(dir))?.offset);
  return Number.isFinite(n) && n >= 0 ? n : null;
}
export function writeCentralOffset(offset: number, dir = defaultRegistryDir()): boolean {
  try { writeJsonAtomic(centralOffsetFile(dir), { offset: Math.max(0, Math.floor(offset)), updatedAt: new Date().toISOString() }); return true; }
  catch { return false; }
}

export type MigrationDecision = { mode: "legacy-holder" | "explicit"; offset: number; legacyCwd?: string; chosenAt?: string };

/** Explizite, einmalige Migrationsentscheidung lesen (nie automatisch getroffen). */
export function readMigration(dir = defaultRegistryDir()): MigrationDecision | null {
  const doc = readJson(migrationFile(dir));
  if (!doc || typeof doc.offset !== "number") return null;
  return { mode: doc.mode === "explicit" ? "explicit" : "legacy-holder", offset: doc.offset, ...(doc.legacyCwd ? { legacyCwd: doc.legacyCwd } : {}), chosenAt: doc.chosenAt };
}
export function writeMigration(decision: MigrationDecision, dir = defaultRegistryDir()): boolean {
  try { writeJsonAtomic(migrationFile(dir), { ...decision, chosenAt: decision.chosenAt ?? new Date().toISOString() }); return true; }
  catch { return false; }
}

/** Legacy-Poller-Offset-File eines Workspaces (Rollback-Datei, wird gelesen
 *  aber nie gelöscht/überschrieben). */
export function legacyOffsetFile(cwd: string): string {
  return path.join(path.resolve(String(cwd ?? "")), ".mux", "telegram-offset.json");
}
export function readLegacyOffset(cwd: string): number | null {
  const n = Number(readJson(legacyOffsetFile(cwd))?.offset);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export type OffsetDecision =
  | { ok: true; offset: number; source: "central" | "migration" | "legacy-holder" | "fresh" }
  | { ok: false; reason: "migration-required"; candidates: { cwd: string; offset: number | null }[] };

/**
 * Start-Offset für den Router — bewusst NICHT `max()` über alle Workspaces.
 *  1. explizite Migrationsentscheidung vorhanden → dieser Offset;
 *  2. sonst aktiven/kennbaren Legacy-Lock-Holder offsets exakt übernehmen (M1);
 *  3. sonst FAIL-CLOSED: Diagnosis + explizite Entscheidung verlangen
 *     (`TELEGRAM_OFFSET_MIGRATION=skip-backlog|replay` bzw. Reset-Tool).
 * `legacyCwd` kommt vom Starter (Lock-Datei beim Übernehmen bekannt).
 */
export function decideStartOffset(opts: { legacyCwd?: string | null; dir?: string; workspaces?: WorkspaceEntry[] } = {}): OffsetDecision {
  const dir = opts.dir ?? defaultRegistryDir();
  // Ein vorhandener zentraler Offset hat VORRANG: die Migrationsentscheidung gilt
  // nur initial (Review C9) — sonst würde z.B. skip-backlog bei jedem Restart
  // erneut den Backlog verwerfen.
  const central = readCentralOffset(dir);
  if (central !== null) return { ok: true, offset: central, source: "central" };
  const migration = readMigration(dir);
  if (migration) return { ok: true, offset: migration.offset, source: "migration" };
  if (opts.legacyCwd) {
    const offset = readLegacyOffset(opts.legacyCwd);
    if (offset !== null) return { ok: true, offset, source: "legacy-holder" };
  }
  const candidates = (opts.workspaces ?? []).map((w) => ({ cwd: w.cwd, offset: readLegacyOffset(w.cwd) }));
  return { ok: false, reason: "migration-required", candidates };
}

/** Explizite Migrationsentscheidung schreiben (Reset-Tool / Env-Ausdruck).
 *  Erlaubte Modi: "skip-backlog" (Backlog verwerfen, ab jetzt weiter) und
 *  "replay" (Offset 0 — Telegram begrenzt auf ~24h, Dedup fängt Duplikate). */
export function applyOffsetMigration(mode: unknown, opts: { dir?: string; legacyCwd?: string | null } = {}): { ok: boolean; error?: string } {
  const dir = opts.dir ?? defaultRegistryDir();
  if (mode === "skip-backlog") {
    return writeMigration({ mode: "explicit", offset: -1, legacyCwd: opts.legacyCwd ?? undefined }, dir)
      ? { ok: true } : { ok: false, error: "migration konnte nicht geschrieben werden" };
  }
  if (mode === "replay") {
    return writeMigration({ mode: "explicit", offset: 0, legacyCwd: opts.legacyCwd ?? undefined }, dir)
      ? { ok: true } : { ok: false, error: "migration konnte nicht geschrieben werden" };
  }
  return { ok: false, error: `unbekannter Migrationsmodus '${String(mode ?? "")}' (erlaubt: skip-backlog|replay)` };
}

// ─── Router-Zustand (Health/Diagnose) ─────────────────────────────────────────

export function writeRouterState(state: Record<string, unknown>, dir = defaultRegistryDir()): void {
  try { writeJsonAtomic(routerStateFile(dir), { ...state, at: new Date().toISOString() }); } catch { /* best effort */ }
}
export function readRouterState(dir = defaultRegistryDir()): Record<string, any> | null {
  return readJson(routerStateFile(dir));
}