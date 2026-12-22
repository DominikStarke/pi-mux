/**
 * pi-mux message — config: port/URL + node binary resolution.
 * Extracted 1:1 from the former monolithic src/message.ts (Phase 1).
 */
import * as fs from "node:fs";
import * as path from "node:path";

/** Port/URL: env MUX_PORT overrides the default. */
export const muxPort = (): number => Number(process.env.MUX_PORT || 9417);
export const muxUrl = (): string => `http://127.0.0.1:${muxPort()}`;

/** Find the node binary via PATH — process.execPath points at pi itself for a
 *  bundled pi binary (lesson from archive: the server never started). */
export function resolveNodeBin(): string {
  for (const dir of String(process.env.PATH || "").split(":")) {
    if (!dir) continue;
    const p = path.join(dir, "node");
    try { if (fs.existsSync(p)) return p; } catch { /* keep looking */ }
  }
  return process.execPath;
}
