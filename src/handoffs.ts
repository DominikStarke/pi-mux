// Phase C2: Handoffs (docs/spec-phase-c.md, docs/spec-handoffs.md).
// Storage: <cwd>/.mux/handoffs/<task>.md — markdown with a header block
// (task/from/ts) + sections Summary / Next / Open-Points / Context.
// Dual-read migration: the legacy header "## Offene-Punkte" stays readable on
// load and is normalised internally to "## Open-Points".
// context = B3 references ("path:lines"), written verbatim as a list under
// ## Context.
//
// PURE fs/path-Funktionen (kein pi, kein fetch/Netzwerk):
//   - werfen nie (fehlender Ordner, kaputte Dateien ⇒ null/[])
//   - Task-Name validiert (keine Slashes/.. — kein Pfad-Escape)
import * as fs from "node:fs";
import * as path from "node:path";

/** Allowed task names: letters/digits . _ - : (max. 64 chars). */
const TASK_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

/** Task-Name validiert: kein Slash, kein .., keine Kontrolle-Zeichen, max. 64. */
export function isValidTaskName(name: unknown): boolean {
  return typeof name === "string" && TASK_NAME_RE.test(name);
}

/** Storage directory for handoffs (created by saveHandoff). */
export function handoffsDir(cwd: string): string {
  return path.join(cwd, ".mux", "handoffs");
}

function handoffPath(cwd: string, task: string): string | null {
  if (!isValidTaskName(task)) return null;
  return path.join(handoffsDir(cwd), `${task}.md`);
}

export type HandoffMeta = { task: string; from: string; ts: string };

/**
 * Render the markdown content of a handoff. Deterministic (no own Date.now()
 * here) — ts comes from the caller so roundtrips are testable.
 */
export function renderHandoff(meta: HandoffMeta, summary: string, next?: string, context?: string[], offene?: string[]): string {
  const lines: string[] = [];
  lines.push(`# Handoff: ${meta.task}`);
  lines.push("");
  lines.push(`- task: ${meta.task}`);
  lines.push(`- from: ${meta.from}`);
  lines.push(`- ts: ${meta.ts}`);
  lines.push("");
  lines.push("## Summary");
  lines.push("");
  lines.push(summary || "(leer)");
  lines.push("");
  lines.push("## Next");
  lines.push("");
  lines.push((next && next.trim()) ? next.trim() : "(keine)");
  lines.push("");
  lines.push("## Open-Points");
  lines.push("");
  const offeneListe = Array.isArray(offene) ? offene.filter((x) => String(x ?? "").trim()) : [];
  lines.push(...(offeneListe.length ? offeneListe.map((x) => `- ${String(x).trim()}`) : ["(keine)"]));
  lines.push("");
  lines.push("## Context");
  lines.push("");
  const ctx = Array.isArray(context) ? context.filter((x) => String(x ?? "").trim()) : [];
  lines.push(...(ctx.length ? ctx.map((x) => `- ${String(x).trim()}`) : ["(keine)"]));
  lines.push("");
  return lines.join("\n");
}

/**
 * Store a handoff as markdown. Deliberately overwrites an existing file
 * (new ts = new state). Never throws: an invalid task name or
 * FS-Fehler ⇒ false.
 */
export function saveHandoff(cwd: string, task: string, from: string, summary: string, opts?: { next?: string; context?: string[]; offene?: string[]; ts?: string }): boolean {
  const p = handoffPath(cwd, task);
  if (!p) return false;
  const ts = (opts?.ts && String(opts.ts).trim()) || new Date().toISOString();
  const content = renderHandoff({ task, from: String(from || "?"), ts }, String(summary ?? ""), opts?.next, opts?.context, opts?.offene);
  try {
    fs.mkdirSync(handoffsDir(cwd), { recursive: true });
    fs.writeFileSync(p, content, "utf8");
    return true;
  } catch {
    return false;
  }
}

/**
 * Load the content of a handoff (null when unknown/unreadable — never throws).
 * Dual-read: the legacy header "## Offene-Punkte" is normalised internally to
 * the new key
 * "## Open-Points" normalisiert (Altdateien bleiben lesbar).
 */
export function loadHandoff(cwd: string, task: string): string | null {
  const p = handoffPath(cwd, task);
  if (!p) return null;
  try {
    return normalizeHandoffKeys(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

/** Legacy header "## Offene-Punkte" → "## Open-Points" (header line only). */
export function normalizeHandoffKeys(content: string): string {
  return content.replace(/^## Offene-Punkte[ \t]*$/m, "## Open-Points");
}

/** Parse the header block: task/from/ts from "- key: value" lines. */
function parseHead(content: string): HandoffMeta {
  const get = (key: string): string => {
    const m = new RegExp(`^- ${key}: (.*)$`, "m").exec(content);
    return m ? m[1] : "?";
  };
  return { task: get("task"), from: get("from"), ts: get("ts") };
}

/**
 * List all handoffs (meta: task+from+ts), sorted ascending by ts
 * (ISO ⇒ lexikalisch = chronologisch). Fehlender Ordner ⇒ [], nie werfen.
 */
export function listHandoffs(cwd: string): HandoffMeta[] {
  let files: string[];
  try {
    files = fs.readdirSync(handoffsDir(cwd)).filter((f) => f.endsWith(".md"));
  } catch {
    return [];
  }
  const out: HandoffMeta[] = [];
  for (const f of files) {
    try {
      const content = fs.readFileSync(path.join(handoffsDir(cwd), f), "utf8");
      const meta = parseHead(content);
      if (meta.task === "?" && meta.ts === "?") continue; // kein our format
      out.push(meta);
    } catch { /* unreadable ⇒ skipped */ }
  }
  out.sort((a, b) => a.ts.localeCompare(b.ts));
  return out;
}