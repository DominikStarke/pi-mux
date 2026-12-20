/**
 * pi-mux message — Phase B3: Context-Referenzen (docs/spec-phase-b.md).
 * Extracted 1:1 from the former monolithic src/message.ts (Phase 1).
 *
 * Referenzen als "pfad" oder "pfad:start-end" (Zeilen inclusive, relativ zum
 * Empfänger-cwd). Gebundene Inlining: max. 40 Zeilen UND ~4 KB pro Referenz;
 * max. 3 Referenzen voll eingebacken, weitere nur als Referenzliste.
 * PURE Funktion (kein pi, kein fetch/Netzwerk) — deterministisch testbar.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const CTX_MAX_LINES = 40;
const CTX_MAX_BYTES = 4096;
const CTX_MAX_EMBEDDED = 3;

/**
 * Backt Context-Referenzen aus `refs` als Blöcke ein (leer = nichts).
 * Nicht auflösbar/abgelehnt/cap ⇒ Referenz bleibt als Textzeile sichtbar:
 * `[context] <ref> (not embedded: <grund>)`. Snapshot-Zeitstempel macht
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
    // "pfad:start-end" (Zeilen inclusive) oder reiner Pfad.
    const m = /^(.+?):(\d+)-(\d+)$/.exec(ref);
    const filePath = m ? m[1] : ref;
    let start = m ? Number(m[2]) : 1;
    let count = m ? Number(m[3]) - Number(m[2]) + 1 : Infinity;

    // Validierung: nur relativ, kein ..-Escape (Spec: kein absoluter Pfad).
    if (!filePath || path.isAbsolute(filePath) || filePath.split(/[\\/]/).includes("..")) {
      out.push(`[context] ${ref} (not embedded: Pfad-Escape/absolut verboten)\n`);
      continue;
    }
    if (embedded >= CTX_MAX_EMBEDDED) {
      out.push(`[context] ${ref} (not embedded: cap ${CTX_MAX_EMBEDDED} erreicht)\n`);
      continue;
    }
    const abs = path.resolve(root, filePath);
    if (!abs.startsWith(root + path.sep)) {
      out.push(`[context] ${ref} (not embedded: enthaelt .. aus cwd)\n`);
      continue;
    }
    let content: string;
    try { content = fs.readFileSync(abs, "utf8"); }
    catch { out.push(`[context] ${ref} (not embedded: nicht gefunden/nicht lesbar)\n`); continue; }

    const lines = content.split("\n");
    if (start < 1) start = 1;
    if (!Number.isFinite(count) || count < 0) count = lines.length;
    const ranged = lines.slice(start - 1, start - 1 + count);
    // Zeilen-Cap: mehr als 40 angefragt → Kürzung markieren.
    const slice = ranged.slice(0, CTX_MAX_LINES);
    if (slice.length === 0) {
      out.push(`[context] ${ref} (not embedded: Bereich leer/ausserhalb Dateiende)\n`);
      continue;
    }
    // ~4 KB-Cap: ganze Zeilen bis zum Budget; passt schon die erste Zeile
    // nicht → diese hart auf Byte-Grenze kürzen.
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
