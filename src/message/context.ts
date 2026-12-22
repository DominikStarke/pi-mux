/**
 * pi-mux message — phase B3: context references (docs/spec-phase-b.md).
 * Extracted 1:1 from the former monolithic src/message.ts (Phase 1).
 *
 * References as "path" or "path:start-end" (lines inclusive, relative to the
 * recipient cwd). Bounded inlining: max. 40 lines AND ~4 KB per reference;
 * at most 3 references are embedded in full, the rest stay a reference list.
 * PURE Funktion (kein pi, kein fetch/Netzwerk) — deterministisch testbar.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const CTX_MAX_LINES = 40;
const CTX_MAX_BYTES = 4096;
const CTX_MAX_EMBEDDED = 3;

/**
 * Embeds the context references from `refs` as blocks (empty = nothing).
 * Unresolvable/rejected/capped ⇒ the reference stays visible as a text line:
 * `[context] <ref> (not embedded: <reason>)`. The snapshot timestamp makes
 * wandernde Zeilennummern evident.
 */
export function expandContextRefs(cwd: string, refs: string[], now: Date = new Date()): string {
  const stamp = now.toTimeString().slice(0, 8); // HH:MM:SS (lokal)
  const root = path.resolve(cwd);
  const out: string[] = [];
  let embedded = 0;
  for (const raw of Array.isArray(refs) ? refs : []) {
    const ref = String(raw ?? "").trim();
    if (!ref) continue;
    // "path:start-end" (lines inclusive) or a plain path.
    const m = /^(.+?):(\d+)-(\d+)$/.exec(ref);
    const filePath = m ? m[1] : ref;
    let start = m ? Number(m[2]) : 1;
    let count = m ? Number(m[3]) - Number(m[2]) + 1 : Infinity;

    // Validation: relative only, no ..-escape (spec: no absolute path).
    if (!filePath || path.isAbsolute(filePath) || filePath.split(/[\\/]/).includes("..")) {
      out.push(`[context] ${ref} (not embedded: path escape/absolute path forbidden)\n`);
      continue;
    }
    if (embedded >= CTX_MAX_EMBEDDED) {
      out.push(`[context] ${ref} (not embedded: cap ${CTX_MAX_EMBEDDED} erreicht)\n`);
      continue;
    }
    const abs = path.resolve(root, filePath);
    if (!abs.startsWith(root + path.sep)) {
      out.push(`[context] ${ref} (not embedded: contains .. outside cwd)\n`);
      continue;
    }
    let content: string;
    try { content = fs.readFileSync(abs, "utf8"); }
    catch { out.push(`[context] ${ref} (not embedded: not found/not readable)\n`); continue; }

    const lines = content.split("\n");
    if (start < 1) start = 1;
    if (!Number.isFinite(count) || count < 0) count = lines.length;
    const ranged = lines.slice(start - 1, start - 1 + count);
    // Line cap: more than 40 requested → mark the truncation.
    const slice = ranged.slice(0, CTX_MAX_LINES);
    if (slice.length === 0) {
      out.push(`[context] ${ref} (not embedded: Bereich leer/ausserhalb Dateiende)\n`);
      continue;
    }
    // ~4 KB cap: whole lines until the budget; if even the first line does not
    // fit → hard-truncate it at the byte boundary.
    const kept: string[] = [];
    let bytes = 0;
    for (const line of slice) {
      const lb = Buffer.byteLength(line) + 1;
      if (bytes + lb > CTX_MAX_BYTES) break;
      kept.push(line);
      bytes += lb;
    }
    let truncated = kept.length < slice.length || ranged.length > CTX_MAX_LINES;
    if (kept.length === 0 && slice.length > 0) {
      let cut = "";
      for (const ch of slice[0]) {
        if (Buffer.byteLength(cut + ch) > CTX_MAX_BYTES - 32) break;
        cut += ch;
      }
      kept.push(cut);
      truncated = true;
    }
    let text = kept.join("\n") + "\n";
    if (truncated) text += "…(abgeschnitten: cap 40 Zeilen / ~4 KB)…\n";
    out.push(`── ${ref} (snapshot ${stamp}) ──\n${text}`);
    embedded++;
  }
  return out.join("\n");
}
