/**
 * pi-mux telegram — lokale QR-Erzeugung für Pairing-Links (optional).
 *
 * Nutzt das vorhandene `qrencode`-Binary OHNE Shell: der Link (inkl. des
 * geheimen kurzlebigen Pairing-Tokens) geht ausschließlich über STDIN ins
 * Binary — nie in argv, nie über ein Netzwerk/externen Dienst. Fehlt das
 * Binary oder schlägt Erzeugung/Timeout fehl, liefert generatePairingQr
 * {ok:false} — der Aufrufer (Tool) fällt dann auf den Textlink zurück.
 * Wirft NIE.
 *
 * Runner ist für Tests injizierbar (setQrRun).
 */
import { spawn } from "node:child_process";

export type QrRun = (
  cmd: string,
  args: string[],
  opts: { input: string; timeoutMs: number; maxBytes: number },
) => Promise<{ ok: boolean; output?: string; error?: string }>;

/** Real-Runner: qrencode ohne Shell, Input via stdin, Timeout + Output-Limit. */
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
      try { child.kill("SIGKILL"); } catch { /* schon weg */ }
      finish({ ok: false, error: `timeout after ${timeoutMs}ms` });
    }, timeoutMs);
    child.on("error", (e) => {
      try { child.kill("SIGKILL"); } catch { /* schon weg */ }
      finish({ ok: false, error: String(e?.message || e) }); // ENOENT = Binary fehlt
    });
    child.stdout?.on("data", (c) => {
      out += c;
      if (Buffer.byteLength(out) > maxBytes) {
        try { child.kill("SIGKILL"); } catch { /* schon weg */ }
        finish({ ok: false, error: "output limit exceeded" });
      }
    });
    child.stderr?.on("data", (c) => { if (err.length < 4096) err += String(c); }); // begrenzt akkumulieren
    child.on("close", (code, signal) => {
      // Erfolg NUR bei Exitcode 0 und ohne Kill-Signal; Nicht-Null gilt auch
      // bei vorhandenem Output als Fehler (kurzer Grund).
      if (code === 0 && !signal) {
        finish({ ok: true, output: out, ...(err ? { error: err.slice(0, 200) } : {}) });
      } else {
        finish({ ok: false, error: `qrencode exit code ${code ?? "?"}${signal ? ` signal ${signal}` : ""}` });
      }
    });
    // Token/Link NUR über stdin — nie in argv.
    try { child.stdin?.end(input); } catch { /* stdin geschlossen */ }
    child.stdin?.on?.("error", () => { /* Binary weg — close/Error-Pfad fängt ab */ });
  });

let runner: QrRun = defaultQrRun;

/** Runner für Tests überschreiben (DI); ohne Arg → Real-Runner. */
export function setQrRun(r?: QrRun): void {
  runner = r ?? defaultQrRun;
}

export type QrResult = { ok: boolean; qr?: string; error?: string };

/** QR-Text für `link` erzeugen (qrencode -t utf8). Wirft nie. */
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
