/**
 * pi-mux message — server boot (idempotent): healthz → spawn.
 * Extracted 1:1 from the former monolithic src/message.ts (Phase 1).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { muxPort, muxUrl, resolveNodeBin } from "./config.ts";

// src/server.ts — eine Ebene über diesem Modul (src/message/).
const SERVER_TS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "server.ts");

async function healthz(url = muxUrl(), timeoutMs = 1500): Promise<boolean> {
  try { const r = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(timeoutMs) }); return r.ok; }
  catch { return false; }
}

/**
 * Guarantee the server: healthy server ⇒ do nothing; otherwise spawn a
 * detached `node server.ts` process (log: <cwd>/.mux/server.log) and wait
 * until healthy. Returns: true if reachable.
 */
export async function ensureServer(cwd: string): Promise<boolean> {
  const url = muxUrl();
  if (await healthz(url)) return true;

  const logDir = path.join(cwd, ".mux");
  fs.mkdirSync(logDir, { recursive: true });
  const logFile = path.join(logDir, "server.log");
  const out = fs.openSync(logFile, "a");
  const nodeBin = resolveNodeBin();
  try {
    const child = spawn(nodeBin, [SERVER_TS], {
      detached: true,
      stdio: ["ignore", out, out],
      env: { ...process.env, MUX_PORT: String(muxPort()) },
      cwd,
    });
    child.on("error", (e) => { try { fs.appendFileSync(logFile, `[spawn] ERROR: ${e.message}\n`); } catch {} });
    child.unref();
  } catch (e: any) {
    try { fs.appendFileSync(logFile, `[spawn] THREW: ${e?.message || e}\n`); } catch {}
  } finally {
    try { fs.closeSync(out); } catch {}
  }

  // Wait until healthy (race: a parallel session start may win —
  // the second spawn then hits EADDRINUSE and dies, the first one listens).
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (await healthz(url, 1000)) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}
