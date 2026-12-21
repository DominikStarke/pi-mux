/**
 * pi-mux message — define_agent tool (docs/spec-define-agent.md).
 *
 * Deterministic writer for pi-mux agent definitions.
 *
 *   User:  "erstelle einen Agent für Task X"
 *     ↓    orchestrator calls define_agent with the YAML fields
 *   Tool:  writes <cwd>/agents/<name>.yaml  (fixed field order, atomic,
 *          idempotent — the SAME input ALWAYS produces the SAME bytes)
 *     ↓    and returns the ready-to-run start command
 *   User:  runs  `cd <cwd> && MUX_AGENT=<name>.yaml pi`  himself
 *
 * The tool NEVER starts an agent — it only writes the file. Every message it
 * produces (description, guidelines, result text) says so explicitly.
 *
 * PURE fs/path functions + one thin registration function (no pi runtime, no
 * network): unit-testable standalone (`node test/test-define-agent.mjs`).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { parseAgentDef, THINKING_LEVELS } from "../agent-def.ts";
import type { SessionInfo } from "./session.ts";

/** Fixed output order — the byte-determinism of the file depends on it
 *  (the input key order is irrelevant). */
export const AGENT_DEF_FIELD_ORDER = ["name", "parent", "model", "thinking", "tools", "rooms", "skills", "prompts", "mcp", "prompt"] as const;

/** Scalar fields written as `key: value` (name is serialized as `Name:`). */
const SCALAR_FIELDS = ["name", "parent", "model", "thinking"] as const;
/** List fields written as `key:` + `  - item` (order of the items is kept). */
const LIST_FIELDS = ["tools", "rooms", "skills", "prompts", "mcp"] as const;

/** Safe agent names: no path separators, no traversal, no shell/YAML metachars.
 *  First char: letter/digit; then letters/digits . _ - (max. 64 chars); `..`
 *  is rejected anywhere (belt and braces on top of the charset). */
const AGENT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Values that would be ambiguous for a YAML reader (bools/null) are quoted. */
const YAML_AMBIGUOUS = new Set(["true", "false", "yes", "no", "on", "off", "null", "~", "y", "n"]);

export type DefineAgentInput = {
  name: string;
  parent?: string;
  model?: string;
  thinking?: string;
  tools?: string[];
  rooms?: string[];
  skills?: string[];
  prompts?: string[];
  mcp?: string[];
  prompt?: string;
};

export type DefineAgentResult =
  | { ok: true; target: string; relPath: string; name: string; startCommand: string; overwritten: boolean; yaml: string }
  | { ok: false; error: string };

// ─── Validation / normalization ────────────────────────────────────────────────

/** Safe file name for an agent def (no `/`, `\`, no `..`, no shell metachars). */
export function isValidAgentName(name: unknown): boolean {
  return typeof name === "string" && AGENT_NAME_RE.test(name) && !name.includes("..");
}

/** Normalize line endings (CRLF/CR → LF), strip trailing whitespace per line
 *  (YAML block scalars would keep it — the roundtrip stays exact without it)
 *  and drop trailing (blank) lines. The file itself always ends with exactly
 *  one newline after the block (`|` clip). */
export function normalizePrompt(raw: unknown): string {
  return String(raw ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.replace(/[ \t]+$/, ""))
    .join("\n")
    .replace(/\n+$/, "");
}

function asStringList(v: unknown): string[] | null {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) return null;
  return v.filter((x) => typeof x === "string" && x !== "").map((x) => String(x));
}

/**
 * Validate + normalize the tool input into exactly the ten known fields.
 * Unknown keys are ignored (forward compatible); `thinking` is checked against
 * THINKING_LEVELS — the other references (parent/model/rooms/skills/prompts/mcp)
 * are deliberately NOT validated against the environment (they may point at
 * things that do not exist yet; a missing reference is harmless).
 */
export function normalizeAgentDefInput(input: any): { ok: true; def: DefineAgentInput } | { ok: false; error: string } {
  const raw = (input ?? {}) as Record<string, any>;
  const name = String(raw.name ?? "").trim();
  if (!isValidAgentName(name)) {
    return { ok: false, error: "invalid name: use letters/digits/._- (no '/', no '..', max 64 chars, first char letter or digit)" };
  }
  const def: DefineAgentInput = { name };
  for (const key of ["parent", "model", "thinking"] as const) {
    if (raw[key] === undefined || raw[key] === null || raw[key] === "") continue;
    if (typeof raw[key] !== "string") return { ok: false, error: `${key} must be a string` };
    (def as any)[key] = raw[key];
  }
  if (def.thinking && !(THINKING_LEVELS as readonly string[]).includes(def.thinking)) {
    return { ok: false, error: `invalid thinking level '${def.thinking}' (allowed: ${(THINKING_LEVELS as readonly string[]).join("|")})` };
  }
  for (const key of LIST_FIELDS) {
    const list = asStringList(raw[key]);
    if (list === null) return { ok: false, error: `${key} must be an array of strings` };
    if (list.length) (def as any)[key] = list;
  }
  if (raw.prompt !== undefined && raw.prompt !== null && raw.prompt !== "") {
    if (typeof raw.prompt !== "string") return { ok: false, error: "prompt must be a string" };
    const p = normalizePrompt(raw.prompt);
    if (p) def.prompt = p;
  }
  return { ok: true, def };
}

// ─── Deterministic YAML rendering ──────────────────────────────────────────────

/** Charset that can be written bare (unquoted) without changing the value. */
const BARE_SAFE = /^[A-Za-z][A-Za-z0-9._/-]*$/;

/** True when the value must be quoted to survive a YAML roundtrip. */
export function needsQuoting(v: string): boolean {
  if (v === "") return true;
  if (v !== v.trim()) return true;
  if (!BARE_SAFE.test(v)) return true;
  if (YAML_AMBIGUOUS.has(v.toLowerCase())) return true;
  return false; // digits/punctuation-leading values never match BARE_SAFE anyway
}

/**
 * Quote a YAML scalar safely. Single quotes (`''` escape) whenever possible —
 * values without `'` and without control characters. Otherwise double quotes
 * with backslash escapes (`\\ \" \n \t \r \xHH`) — parseAgentDef unquotes both
 * forms again (top level AND list items), so the roundtrip is exact.
 */
export function quoteYamlScalar(v: string): string {
  const s = String(v ?? "");
  if (!needsQuoting(s)) return s;
  const hasControl = /[\u0000-\u001f\u007f]/.test(s);
  if (!s.includes("'") && !hasControl) return `'${s}'`;
  const esc = s
    .replace(/\\/g, "\\\\")
    .replace(/"/g, "\\\"")
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t")
    .replace(/\r/g, "\\r")
    .replace(/[\u0000-\u001f\u007f]/g, (c) => "\\x" + c.charCodeAt(0).toString(16).padStart(2, "0"));
  return `"${esc}"`;
}

/** Shell-quote a token for `sh -c` (POSIX single quotes; `'` → `'\''`).
 *  Values that are unambiguously safe stay bare (readable start command). */
export function shellQuote(s: string): string {
  const v = String(s ?? "");
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(v)) return v;
  return `'${v.replace(/'/g, `'\\''`)}'`;
}

/** The start command the USER has to run — the tool never runs it. */
export function agentStartCommand(cwd: string, name: string): string {
  return `cd ${shellQuote(path.resolve(String(cwd ?? "")))} && MUX_AGENT=${shellQuote(`${name}.yaml`)} pi`;
}

/**
 * Render the definition as YAML — deterministic: fixed field order
 * (Name, parent, model, thinking, tools, rooms, skills, prompts, mcp, prompt),
 * list order preserved, empty lists omitted, 2-space indentation, prompt as a
 * `|` block with a fixed 2-space indent, exactly one trailing newline.
 * The same normalized input always yields the SAME bytes (LF endings).
 */
export function renderAgentDefYaml(def: DefineAgentInput): string {
  const lines: string[] = ["# pi-mux agent definition — written by define_agent (see docs/spec-define-agent.md)."];
  for (const key of AGENT_DEF_FIELD_ORDER) {
    const value = (def as any)[key];
    if (value === undefined || value === null) continue;
    const outKey = key === "name" ? "Name" : key;
    if (key === "prompt") {
      const text = normalizePrompt(value);
      if (!text) continue;
      lines.push("prompt: |");
      for (const line of text.split("\n")) lines.push(line ? `  ${line}` : "");
      continue;
    }
    if ((LIST_FIELDS as readonly string[]).includes(key)) {
      const items = Array.isArray(value) ? value.filter((x) => typeof x === "string" && x !== "") : [];
      if (!items.length) continue;
      lines.push(`${outKey}:`);
      for (const item of items) lines.push(`  - ${quoteYamlScalar(String(item))}`);
      continue;
    }
    const str = String(value);
    if (!str) continue;
    lines.push(`${outKey}: ${quoteYamlScalar(str)}`);
  }
  return `${lines.join("\n")}\n`;
}

// ─── Write (atomic + idempotent) ───────────────────────────────────────────────

/** Deterministic target path for an agent def: <cwd>/agents/<name>.yaml */
export function agentDefTarget(cwd: string, name: string): string {
  return path.join(path.resolve(String(cwd ?? "")), "agents", `${name}.yaml`);
}

function verifyRoundtrip(file: string, def: DefineAgentInput): boolean {
  try {
    const back = parseAgentDef(fs.readFileSync(file, "utf8"));
    const eq = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
    return (
      back.name === def.name
      && eq(back.parent ?? null, def.parent ?? null)
      && eq(back.model ?? null, def.model ?? null)
      && eq(back.thinking ?? null, def.thinking ?? null)
      && eq(back.prompt ?? null, def.prompt ?? null)
      && LIST_FIELDS.every((k) => eq((back as any)[k] ?? [], (def as any)[k] ?? []))
    );
  } catch { return false; }
}

/**
 * Validate → render → write <cwd>/agents/<name>.yaml atomically (temp file +
 * rename) and verify the roundtrip. Idempotent: the same input always writes
 * the same bytes (an existing file is replaced, no merge, no timestamps).
 */
export function defineAgent(cwd: string, input: any): DefineAgentResult {
  const norm = normalizeAgentDefInput(input);
  if (!norm.ok) return { ok: false, error: norm.error };
  const def = norm.def;
  const target = agentDefTarget(cwd, def.name);
  const yaml = renderAgentDefYaml(def);
  const relPath = path.posix.join("agents", `${def.name}.yaml`);
  try {
    const dir = path.dirname(target);
    fs.mkdirSync(dir, { recursive: true });
    const overwritten = fs.existsSync(target);
    const tmp = path.join(dir, `.${def.name}.yaml.${process.pid}.tmp`);
    fs.writeFileSync(tmp, yaml, "utf8");
    fs.renameSync(tmp, target);
    if (!verifyRoundtrip(target, def)) {
      return { ok: false, error: `roundtrip check failed for ${relPath} — the file was written but does not parse back identically` };
    }
    return { ok: true, target, relPath, name: def.name, startCommand: agentStartCommand(cwd, def.name), overwritten, yaml };
  } catch (e: any) {
    return { ok: false, error: `could not write ${relPath}: ${e?.message || e}` };
  }
}

// ─── Registration ──────────────────────────────────────────────────────────────

/**
 * Register the `define_agent` tool. Registration itself is unconditional (like
 * the other pi-mux tools) — WHICH agent may use it is decided by the `tools:`
 * list in the agent def (only agents/orchestrator.yaml lists it).
 */
export function registerDefineAgent(pi: any, getSession: () => SessionInfo | null, Type: any): void {
  pi.registerTool({
    name: "define_agent",
    label: "Define Agent",
    description:
      "Create (or update) a pi-mux agent definition. " +
      "Flow: the user asks for an agent → you call this tool with the YAML fields → the tool deterministically writes " +
      "<cwd>/agents/<name>.yaml (fixed field order, atomic, idempotent: the same input always produces the same bytes) → " +
      "you print the returned start command `cd <cwd> && MUX_AGENT=<name>.yaml pi` for the user. " +
      "The tool ONLY writes the file — it NEVER starts the agent; the user has to run that command himself. " +
      "Never claim the agent is already running.",
    promptSnippet: "Write a pi-mux agent definition YAML and return the start command (does NOT start the agent)",
    promptGuidelines: [
      "When the user asks to create an agent (e.g. 'create an agent for task x'), call define_agent and map the request onto the YAML fields: name (required), parent, model, thinking, tools, rooms, skills, prompts, mcp, prompt.",
      "define_agent only writes <cwd>/agents/<name>.yaml — the agent is NOT started by the tool.",
      "After a successful call print the returned start command (`cd <cwd> && MUX_AGENT=<name>.yaml pi`) verbatim and tell the user he has to run it himself; never report the agent as already running.",
    ],
    parameters: Type.Object({
      name: Type.String({ description: "Agent name / file name (required) — written as `Name:`; letters/digits/._-, no '/', no '..', max 64 chars" }),
      parent: Type.Optional(Type.String({ description: "Name of the parent agent in the same space (family channel)" })),
      model: Type.Optional(Type.String({ description: "provider/modelId" })),
      thinking: Type.Optional(Type.String({ description: `Thinking level: ${(THINKING_LEVELS as readonly string[]).join("|")}` })),
      tools: Type.Optional(Type.Array(Type.String(), { description: "Tool names activated for that agent" })),
      rooms: Type.Optional(Type.Array(Type.String(), { description: "Rooms auto-joined at session start" })),
      skills: Type.Optional(Type.Array(Type.String(), { description: "Skill references (name, relative or absolute path)" })),
      prompts: Type.Optional(Type.Array(Type.String(), { description: "Prompt template references" })),
      mcp: Type.Optional(Type.Array(Type.String(), { description: "MCP server names (configs from <cwd>/.mux/mcp.yaml)" })),
      prompt: Type.Optional(Type.String({ description: "Full system prompt (written as a `|` block; trailing newlines normalized)" })),
    }),
    async execute(_id: string, input: any) {
      const s = getSession();
      if (!s) return { content: [{ type: "text", text: "Error: no mux session registered." }], details: {} };
      let res: DefineAgentResult;
      try { res = defineAgent(s.cwd, input); }
      catch (e: any) { return { content: [{ type: "text", text: `Error: ${e?.message || e}` }], details: {} }; }
      if (!res.ok) return { content: [{ type: "text", text: `Error: ${res.error}` }], details: {} };
      return {
        content: [{
          type: "text",
          text:
            `${res.overwritten ? "Updated" : "Wrote"} agent definition ${res.relPath} (name: ${res.name}).\n` +
            "The agent is NOT started — run this command yourself to start it:\n" +
            res.startCommand,
        }],
        details: { path: res.relPath, name: res.name, startCommand: res.startCommand, overwritten: res.overwritten },
      };
    },
  });
}