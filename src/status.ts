/**
 * Status presence (spec phase B / docs/spec-phase-b.md):
 * <cwd>/.mux/status.json — pro Agent EIN Eintrag, Writer pro Eintrag
 * (read-merge-write + atomic rename). Last-write-wins windows are tolerated for
 * best-effort presence (no correctness claim). Never throws.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ContextUsageMeta } from "./context-usage.ts";

export type AgentStatus = {
  uuid: string;
  pid: number;
  space?: string;
  parent?: string;
  startedAt: string;
  state: "idle" | "busy";
  since: string;
  /**
   * Context usage (spec phase 1) — ADDITIVE and optional: entries without
   * this field (older states) stay fully valid. Values are set through
   * statusUpsert(); the source is exclusively pi's ctx.getContextUsage()
   * (see src/context-usage.ts, no own estimation). tokens/percent may be
   * null (after a compaction until the next LLM answer); `at` is the ISO
   * basis for the stale check.
   */
  usage?: ContextUsageMeta;
};

type Doc = { version: 1; agents: Record<string, AgentStatus> };

function file(cwd: string): string {
  return path.join(cwd, ".mux", "status.json");
}

function read(cwd: string): Doc {
  try {
    const d = JSON.parse(fs.readFileSync(file(cwd), "utf8"));
    if (d && typeof d === "object" && d.agents && typeof d.agents === "object") return d;
  } catch { /* fehlend/kaputt ⇒ leer */ }
  return { version: 1, agents: {} };
}

function write(cwd: string, doc: Doc): void {
  try {
    fs.mkdirSync(path.join(cwd, ".mux"), { recursive: true });
    const tmp = `${file(cwd)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n");
    fs.renameSync(tmp, file(cwd));
  } catch { /* presence must never break the runtime */ }
}

/** Create/update an entry (only the OWN key is touched). */
export function statusUpsert(cwd: string, name: string, patch: Partial<AgentStatus>): void {
  const doc = read(cwd);
  const prev = doc.agents[name] ?? ({} as AgentStatus);
  const next = { ...prev, ...patch } as AgentStatus;
  if (patch.state && patch.state !== prev.state) {
    next.since = patch.since ?? new Date().toISOString();
  }
  doc.agents[name] = next;
  write(cwd, doc);
}

/** Eintrag entfernen (session_shutdown). */
export function statusRemove(cwd: string, name: string): void {
  const doc = read(cwd);
  if (!(name in doc.agents)) return;
  delete doc.agents[name];
  write(cwd, doc);
}

/** Read-only for list_agents/debug — never throws. */
export function statusRead(cwd: string): Record<string, AgentStatus> {
  return read(cwd).agents;
}
