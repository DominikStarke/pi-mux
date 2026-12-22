/**
 * pi-mux telegram — local QR generation for pairing links (optional).
 *
 * Uses the installed `qrencode` binary WITHOUT a shell: the link (including
 * the secret short-lived pairing token) goes exclusively through STDIN into
 * the binary — never in argv, never over the network/an external service. If
 * the binary is missing or generation/timing out fails, generatePairingQr
 * returns {ok:false} — the caller (tool) then falls back to the text link.
 * Wirft NIE.
 *
 * The runner is injectable for tests (setQrRun).
 */
import { spawn } from "node:child_process";

export type QrRun = (
  cmd: string,
  args: string[],
  opts: { input: string; timeoutMs: number; maxBytes: number },
) => Promise<{ ok: boolean; output?: string; error?: string }>;

/** Real runner: qrencode without a shell, input via stdin, timeout + output limit. */
export const defaultQrRun: QrRun = (cmd, args, { input, timeoutMs, maxBytes }) =>
  new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    } catch (e: any) {
      resolve({ ok: false, error: String(e?.message || e) });
      return;
    }
    let out = "";
    let err = "";
    let done = false;
    const finish = (r: { ok: boolean; output?: string; error?: string }) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
      finish({ ok: false, error: `timeout after ${timeoutMs}ms` });
    }, timeoutMs);
    child.on("error", (e) => {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
      finish({ ok: false, error: String(e?.message || e) }); // ENOENT = Binary fehlt
    });
    child.stdout?.on("data", (c) => {
      out += c;
      if (Buffer.byteLength(out) > maxBytes) {
        try { child.kill("SIGKILL"); } catch { /* already gone */ }
        finish({ ok: false, error: "output limit exceeded" });
      }
    });
    child.stderr?.on("data", (c) => { if (err.length < 4096) err += String(c); }); // begrenzt akkumulieren
    child.on("close", (code, signal) => {
      // Success ONLY with exit code 0 and no kill signal; non-zero counts as a
      // failure even when output exists (short reason).
      if (code === 0 && !signal) {
        finish({ ok: true, output: out, ...(err ? { error: err.slice(0, 200) } : {}) });
      } else {
        finish({ ok: false, error: `qrencode exit code ${code ?? "?"}${signal ? ` signal ${signal}` : ""}` });
      }
    });
    // Token/link ONLY via stdin — never in argv.
    try { child.stdin?.end(input); } catch { /* stdin geschlossen */ }
    child.stdin?.on?.("error", () => { /* binary gone — the close/error path catches it */ });
  });

let runner: QrRun = defaultQrRun;

/** Override the runner for tests (DI); without an argument → the real runner. */
export function setQrRun(r?: QrRun): void {
  runner = r ?? defaultQrRun;
}

export type QrResult = { ok: boolean; qr?: string; error?: string };

/** Generate the QR text for `link` (qrencode -t utf8). Never throws. */
export async function generatePairingQr(
  link: string,
  opts?: { timeoutMs?: number; maxBytes?: number },
): Promise<QrResult> {
  const timeoutMs = opts?.timeoutMs ?? 5000;
  const maxBytes = opts?.maxBytes ?? 64 * 1024;
  try {
    const r = await runner("qrencode", ["-t", "utf8", "-m", "4"], { input: link, timeoutMs, maxBytes });
    if (!r.ok) return { ok: false, error: r.error ?? "qr generation failed" };
    if (!r.output || !r.output.trim()) return { ok: false, error: "empty qr output" };
    return { ok: true, qr: r.output };
  } catch (e: any) {
    return { ok: false, error: String(e?.message || e) };
  }
}
