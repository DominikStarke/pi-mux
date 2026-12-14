/**
 * Secrets for pi-mux: <agent-dir>/mux.env — KEY=VALUE, one line per entry.
 *
 * Location: ~/.pi/agent/mux.env (pi convention: secrets live at user level in
 * the agent directory, like auth.json). The extension loads the file itself —
 * no shell export, other programs cannot see the key.
 *
 * Order: a real environment variable always wins (CLI/CI special cases);
 * otherwise the file is loaded as a fallback — existing env values are
 * NEVER overwritten. A missing/broken file is not an error (silent).
 *
 * Format: `KEY=value` — comments (#) and blank lines are ignored;
 * surrounding single/double quotes are stripped.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Default path: <HOME>/.pi/agent/mux.env (override for tests: MUX_SECRETS_FILE). */
export function secretsFilePath(): string {
  return process.env.MUX_SECRETS_FILE?.trim() || path.join(os.homedir(), ".pi", "agent", "mux.env");
}

/** Parse the file and load entries into process.env. Returns the adopted keys
 *  (for tests/logs — NO values). Never throws. */
export function loadMuxSecrets(file: string = secretsFilePath()): string[] {
  const loaded: string[] = [];
  let text: string;
  try { text = fs.readFileSync(file, "utf8"); } catch { return loaded; } // missing/broken ⇒ empty
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue; // not a valid KEY=VALUE
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    const q = value[0];
    if ((q === '"' || q === "'") && value.endsWith(q) && value.length >= 2) value = value.slice(1, -1);
    if (!value) continue;
    if (process.env[key] !== undefined) continue; // real env wins
    process.env[key] = value;
    loaded.push(key);
  }
  return loaded;
}