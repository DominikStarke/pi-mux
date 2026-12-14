/**
 * Status-Präsenz (Spec Phase B / docs/spec-phase-b.md):
 * <cwd>/.mux/status.json — pro Agent EIN Eintrag, Writer pro Eintrag
 * (read-merge-write + atomarer Rename). Last-write-wins-Fenster wird für
 * Best-Effort-Präsenz toleriert (kein Korrektheits-Claim). Nie werfen.
 */
import * as fs from "node:fs";
import * as path from "node:path";

export type AgentStatus = {
  uuid: string;
  pid: number;
  space?: string;
  parent?: string;
  startedAt: string;
  state: "idle" | "busy";
  since: string;
  task: string | null;
  taskSince: string | null;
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
  } catch { /* Präsenz darf den Betrieb nie kippen */ }
}

/** Eintrag anlegen/aktualisieren (nur der EIGENE Key wird angefasst). */
export function statusUpsert(cwd: string, name: string, patch: Partial<AgentStatus>): void {
  const doc = read(cwd);
  const prev = doc.agents[name] ?? ({} as AgentStatus);
  const next = { ...prev, ...patch } as AgentStatus;
  if (patch.state && patch.state !== prev.state) {
    next.since = patch.since ?? new Date().toISOString();
    if (patch.task === undefined) { /* task bleibt erhalten über Transitions */ }
  }
  doc.agents[name] = next;
  write(cwd, doc);
}

/** Manueller Kurz-Status; leer/null ⇒ löschen. */
export function statusSetTask(cwd: string, name: string, task: string | null): void {
  const doc = read(cwd);
  const me = doc.agents[name];
  if (!me) return; // nie registriert → nichts tun
  me.task = task || null;
  me.taskSince = task ? new Date().toISOString() : null;
  write(cwd, doc);
}

/** Eintrag entfernen (session_shutdown). */
export function statusRemove(cwd: string, name: string): void {
  const doc = read(cwd);
  if (!(name in doc.agents)) return;
  delete doc.agents[name];
  write(cwd, doc);
}

/** Lesend für list_agents/Debug — niemals werfen. */
export function statusRead(cwd: string): Record<string, AgentStatus> {
  return read(cwd).agents;
}
