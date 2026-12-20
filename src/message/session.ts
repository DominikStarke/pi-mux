/**
 * pi-mux message — session registration + space/family identity.
 * Extracted 1:1 from the former monolithic src/message.ts (Phase 1).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID, createHash } from "node:crypto";

// ─── Session info ────────────────────────────────────────────────────────────

export type SessionInfo = {
  uuid: string;
  name: string;
  pid: number;
  cwd: string;
  startedAt: string;
  space?: string;  // space UID (computeSpaceId) — server isolates messages by it
  parent?: string; // name of the parent agent (agent def) — family-channel isolation
};

/** Family-channel predicate (client side, for /mux and list_agents):
 *  Whoever — self or peer — declares no `parent` is unrestricted (legacy).
 *  Otherwise only: up to your own parent OR down to your own child.
 *  Mirrors resolveTarget in server.ts. */
export function sameFamily(a: { name: string; parent?: string }, b: { name: string; parent?: string }): boolean {
  if (!a.parent && !b.parent) return true;
  const an = a.name.toLowerCase(), bn = b.name.toLowerCase();
  const up = !!a.parent && bn === a.parent.toLowerCase();   // a talks to its parent
  const down = !!b.parent && an === b.parent.toLowerCase(); // a is b's child
  return up || down;
}

// ─── Space UID: isolation between projects on a shared server ─────
// Derived deterministically from the FULL absolute path (realpath resolves
// symlinks): /a/foo/test and /b/bar/test therefore yield different spaces.
// No file, no state, no race — every client in the same folder computes
// the same UID. NOT security-critical (derivable from cwd) — a pure
// routing attribute against name collisions and cross-project noise.
export function computeSpaceId(cwd: string): string {
  let abs = cwd;
  try { abs = fs.realpathSync(cwd); } catch { /* paths may not exist yet */ }
  const hash = createHash("sha256").update(abs).digest("hex").slice(0, 10);
  return `sp-${hash}`;
}

// ─── Agent registry in <cwd>/.mux/session.json ─────────────────────────────
// SINGLE source of truth for resume mapping: an agent (MUX_NAME) may only
// be restored if IT is recorded in this file — no searching in foreign
// state (e.g. pi's transcript directory). If the name does not exist, the
// agent is created fresh (new UUID + new session).
// Form: { "agents": { "<name>": AgentRecord } } — one file for all agents
// of the directory.

export type AgentRecord = {
  uuid: string;          // fresh UUID per pi process start
  pid: number;
  startedAt: string;
  sessionFile: string | null; // last associated pi session file (resume target)
};

const ANON_KEY = "_unnamed"; // sessions without MUX_NAME: one shared placeholder entry

function registryFile(cwd: string): string {
  return path.join(cwd, ".mux", "session.json");
}

/** Read the registry; missing/broken ⇒ empty. Old format (flat with name/uuid)
 *  is adopted under its name (migration). */
export function readAgentRegistry(cwd: string): Record<string, AgentRecord> {
  try {
    const doc = JSON.parse(fs.readFileSync(registryFile(cwd), "utf8"));
    if (doc && typeof doc.agents === "object" && doc.agents) {
      const out: Record<string, AgentRecord> = {};
      for (const [k, v] of Object.entries<any>(doc.agents)) {
        if (v && typeof v.uuid === "string") out[k] = { uuid: v.uuid, pid: Number(v.pid) || 0, startedAt: String(v.startedAt || ""), sessionFile: typeof v.sessionFile === "string" ? v.sessionFile : null };
      }
      return out;
    }
    if (doc && typeof doc.uuid === "string" && typeof doc.name === "string") {
      // Old-format migration (before the map was introduced): flat single session.
      return { [doc.name]: { uuid: doc.uuid, pid: Number(doc.pid) || 0, startedAt: String(doc.startedAt || ""), sessionFile: null } };
    }
    return {};
  } catch { return {}; }
}

/** Read a single agent entry (null if never registered). */
export function getAgent(cwd: string, name: string): AgentRecord | null {
  return readAgentRegistry(cwd)[name] ?? null;
}

/**
 * Register a process start: fresh UUID, current pid — and associate the
 * session file only if NO resume is planned (on resume the entry deliberately
 * points to the old, to-be-reloaded file; the throwaway transcript of the
 * starting process is not recorded).
 * Read-merge-write with atomic rename; parallel starts may overwrite each
 * other last-write-wins — the minimum tolerates that (window ~µs).
 */
export function registerAgentStart(cwd: string, opts: { name?: string; sessionFile?: string | null }): AgentRecord {
  const name = opts.name || ANON_KEY;
  const rec: AgentRecord = {
    uuid: randomUUID(),
    pid: process.pid,
    startedAt: new Date().toISOString(),
    sessionFile: opts.sessionFile !== undefined ? opts.sessionFile : null,
  };
  const reg = readAgentRegistry(cwd); // read fresh (parallel-start window minimal)
  reg[name] = rec;
  const dir = path.join(cwd, ".mux");
  fs.mkdirSync(dir, { recursive: true });
  const file = registryFile(cwd);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ agents: reg }, null, 2) + "\n");
  fs.renameSync(tmp, file); // atomic
  return rec;
}

/** Back-fill the session file of an already registered agent (resume ran:
 *  the reloaded file is now the current one). */
export function attachSessionFile(cwd: string, name: string, sessionFile: string): void {
  const reg = readAgentRegistry(cwd);
  if (!reg[name]) return; // never registered → do nothing
  reg[name].sessionFile = sessionFile;
  const file = registryFile(cwd);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ agents: reg }, null, 2) + "\n");
  fs.renameSync(tmp, file);
}
