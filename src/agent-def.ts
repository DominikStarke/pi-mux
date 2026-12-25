/**
 * pi-mux agent definitions (MUX_AGENT=<file>.yaml).
 *
 * Minimal YAML schema (deliberately small, hand-written parser — no
 * dependencies, testable standalone):
 *
 *   Name: mydev                      # optional; default for MUX_NAME
 *   parent: orchestrator             # optional; family channel — only parent +
 *                                    #   own children (name in the same space)
 *   model: llamacpp/qwen4-35b-a3b    # optional; provider/modelId
 *   thinking: high                   # optional; off|minimal|low|medium|high|xhigh|max
 *   tools:                           # optional; unknown names are ignored
 *     - read
 *     - bash
 *     - message
 *   rooms:                           # optional; auto-join on session_start
 *     - r3-verify
 *   skills:                          # optional; additional skill dirs
 *     - web-research                 #   name → <def-dir>/skills/<name>/
 *     - ../shared/pdf-tools          #   relative path (vs. the def file)
 *     - /abs/path                    #   absolute → unchanged
 *   prompt: |                        # optional; full system prompt
 *     # Role: ...
 *
 * Unknown fields are ignored (forward compatible). Quoted scalars (`'…'` and
 * `"…"`) are unquoted again — top level and list items — so the deterministic
 * writer (src/message/define-agent.ts) roundtrips exactly.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parseMcpYaml } from "./mcp-yaml.ts";

/** Repo agents dir: <repo>/agents (one level up from this file's folder) — the
 *  single consolidated home for all agent defs (standard + examples). */
const REPO_AGENTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "agents");

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type AgentDef = {
  name?: string;
  parent?: string;    // name of the parent agent in the same space (family channel)
  model?: string;      // "provider/modelId"
  thinking?: string;   // THINKING_LEVELS
  tools?: string[];
  rooms?: string[];   // room names — auto-join on session_start (Spec Phase C1)
  skills?: string[];  // skill references — resolved via resources_discover (Spec Skills)
  prompts?: string[]; // prompt template references — resources_discover promptPaths (Spec Prompts)
  mcp?: string[];     // MCP server names — configs from <cwd>/.mux/mcp.json (Spec MCP)
  prompt?: string;
};

/**
 * Undo the quoting of ONE scalar (top level and list items — the writer
 * src/message/define-agent.ts quotes exactly these forms):
 *   'text'   → single quotes, `''` is an escaped apostrophe
 *   "text"   → double quotes with `\\ " \n \t \r \xHH` escapes (an unknown
 *              escape keeps the character; a leading backslash is dropped)
 * Anything else is returned as-is. A trailing `# comment` after a closing
 * quote is ignored.
 */
function unquoteScalar(raw: string): string {
  const s = String(raw ?? "");
  if (s.startsWith("'")) {
    let out = "";
    let i = 1;
    while (i < s.length) {
      if (s[i] === "'") {
        if (s[i + 1] === "'") { out += "'"; i += 2; continue; }
        return out; // closing quote — the rest (comment) is ignored
      }
      out += s[i]; i++;
    }
    return out; // unterminated → best effort
  }
  if (s.startsWith('"')) {
    let out = "";
    let i = 1;
    while (i < s.length) {
      const c = s[i];
      if (c === "\\") {
        const n = s[i + 1];
        if (n === "n") { out += "\n"; i += 2; continue; }
        if (n === "t") { out += "\t"; i += 2; continue; }
        if (n === "r") { out += "\r"; i += 2; continue; }
        if (n === "\\") { out += "\\"; i += 2; continue; }
        if (n === '"') { out += '"'; i += 2; continue; }
        if (n === "x" && /^[0-9a-fA-F]{2}$/.test(s.slice(i + 2, i + 4))) {
          out += String.fromCharCode(parseInt(s.slice(i + 2, i + 4), 16)); i += 4; continue;
        }
        out += n ?? ""; i += 2; continue; // unknown escape → the character
      }
      if (c === '"') return out; // closing quote — the rest (comment) is ignored
      out += c; i++;
    }
    return out; // unterminated → best effort
  }
  return s;
}

/** Minimal parser: top-level scalars (quoted scalars are unquoted), lists under
 *  `tools:` (list items may be quoted), block scalar under `prompt: |`.
 *  Comments (#) and blank lines are skipped. */
export function parseAgentDef(text: string): AgentDef {
  const def: AgentDef = {};
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  while (i < lines.length) {
    const raw = lines[i];
    const line = raw.trimEnd();
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) { i++; continue; }

    const m = line.match(/^([A-Za-z][\w-]*):\s*(.*)$/);
    if (!m) { i++; continue; } // skip foreign line
    const key = m[1];
    const rest = m[2].trim();
    const keyNorm = key.toLowerCase(); // Name/name, Tools/tools — either way

    if (keyNorm === "tools" || keyNorm === "rooms" || keyNorm === "skills" || keyNorm === "prompts" || keyNorm === "mcp") {
      const items: string[] = [];
      i++;
      while (i < lines.length) {
        const item = lines[i].match(/^\s+-\s+(.*)$/);
        if (!item) break;
        const v = unquoteScalar(item[1].trim());
        if (v && !v.startsWith("#")) items.push(v);
        i++;
      }
      (def as any)[keyNorm] = items;
      continue;
    }

    if (keyNorm === "prompt" && (rest === "|" || rest === "|-" || rest === ">")) {
      // Block scalar: all indented lines after it, dedent to the first
      // indentation level; empty lines are preserved.
      i++;
      const block: string[] = [];
      let indent = -1;
      while (i < lines.length) {
        const l = lines[i];
        if (l.trim() === "") { block.push(""); i++; continue; }
        const cur = l.match(/^(\s*)/)?.[1].length ?? 0;
        if (cur === 0) break; // no longer indented → end
        if (indent === -1) indent = cur;
        block.push(l.slice(Math.min(indent, cur)));
        i++;
      }
      while (block.length && block[block.length - 1] === "") block.pop();
      def.prompt = block.join("\n");
      continue;
    }

    if (keyNorm === "name" || keyNorm === "parent" || keyNorm === "model" || keyNorm === "thinking") {
      const v = unquoteScalar(rest);
      (def as any)[keyNorm] = v || undefined;
    }
    // Unknown fields: ignored (forward compatible).
    i++;
  }
  return def;
}

/**
 * Resolve the MUX_AGENT value: absolute path (explicit, no search) or — for
 * relative names — search paths in this order:
 *   1. project defs:   <cwd>/agents/<name>[.yaml]        (what define_agent writes)
 *   2. project-local:  <cwd>/.mux/agents/<name>[.yaml]   (runtime/local defs)
 *   3. global:         $MUX_AGENT_DIR/<name>[.yaml]      (if the env is set),
 *                      otherwise <repo>/agents/<name>[.yaml]
 * The closest level wins (1 before 2 before 3) — so a definition written by
 * define_agent is never shadowed by a same-named runtime def. All standard
 * defs live in <repo>/agents (single consolidated home). null if no file exists.
 */
export function resolveAgentDefPath(raw: string, cwd: string): string | null {
  if (!raw) return null;
  if (path.isAbsolute(raw)) {
    try { if (fs.statSync(raw).isFile()) return raw; } catch { /* null */ }
    return null;
  }
  const searchDirs = [path.join(cwd, "agents"), path.join(cwd, ".mux", "agents")];
  const globalDir = process.env.MUX_AGENT_DIR?.trim();
  searchDirs.push(globalDir || REPO_AGENTS_DIR);
  for (const dir of searchDirs) {
    for (const candidate of [raw, `${raw}.yaml`]) {
      const c = path.join(dir, candidate);
      try { if (fs.statSync(c).isFile()) return c; } catch { /* continue */ }
    }
  }
  return null;
}

/** Canonical (lowercase) stem of the orchestrator template that gets seeded. */
export const ORCHESTRATOR_TEMPLATE = "orchestrator";

/** Canonical file names of the orchestrator template (with and without `.yaml`). */
function defCandidates(): string[] {
  return [`${ORCHESTRATOR_TEMPLATE}.yaml`, ORCHESTRATOR_TEMPLATE];
}

function isFile(p: string): boolean {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

/**
 * Template seeding — orchestrator only. `<repo>/agents/orchestrator.yaml` is a
 * TEMPLATE: in a workspace the definition should come from the local
 * `<cwd>/.mux/agents/orchestrator.yaml` so it can be adapted there. This helper
 * copies the global template to that location ONCE, before the definition is
 * resolved (see src/index.ts).
 *
 * Scope: ONLY the canonical spelling — `MUX_AGENT` must be exactly
 * `orchestrator` or `orchestrator.yaml`. Anything else (another case such as
 * `Orchestrator`, another name, an absolute path, a path with a directory
 * part) is never seeded: the target file is always the canonical
 * `.mux/agents/orchestrator.yaml`, so a differently spelled MUX_AGENT would
 * never find it on a case-sensitive filesystem (that stays pre-existing
 * behaviour: no definition, `session_start` reports it honestly).
 *
 * No seeding when a project-local definition already exists — `<cwd>/agents/…`
 * keeps winning anyway, and `<cwd>/.mux/agents/…` is the seeding target. In
 * that case the resolution falls back to a global source only, which is exactly
 * when copying makes sense.
 *
 * The copy is byte-identical and no-clobber atomic: the bytes are written to a
 * temporary file next to the target and then linked into place (a concurrent
 * seeder wins). Any error — including a filesystem without hard links — falls
 * back to an exclusive copy, and if that fails too the function returns null so
 * `session_start` keeps using the global definition. NEVER throws.
 *
 * Returns the local path when a copy was made, otherwise null.
 */
export function seedLocalOrchestratorDef(cwd: string, rawAgent: unknown): string | null {
  try {
    // Canonical spelling only — anything else must not create a file the
    // resolver would never look for. Deliberately NO trimming: resolveAgentDefPath
    // uses the raw env value, so a padded name would never find the copy either.
    const raw = String(rawAgent ?? "");
    if (!cwd) return null;
    if (!defCandidates().includes(raw)) return null;

    const target = path.join(cwd, ".mux", "agents", `${ORCHESTRATOR_TEMPLATE}.yaml`);
    // 1) A project-local definition exists → seeding would change nothing.
    for (const dir of [path.join(cwd, "agents"), path.join(cwd, ".mux", "agents")]) {
      if (defCandidates().some((n) => isFile(path.join(dir, n)))) return null;
    }
    // 2) Global source: $MUX_AGENT_DIR when set, otherwise <repo>/agents.
    const globalDir = process.env.MUX_AGENT_DIR?.trim() || REPO_AGENTS_DIR;
    const src = defCandidates().map((n) => path.join(globalDir, n)).find(isFile);
    if (!src) return null;

    const dir = path.dirname(target);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.${ORCHESTRATOR_TEMPLATE}.yaml.seed-${process.pid}-${Date.now()}`);
    fs.writeFileSync(tmp, fs.readFileSync(src));                    // byte-identical
    try {
      fs.linkSync(tmp, target);                                     // atomic, fails when it exists
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code === "EEXIST") return null;                           // a concurrent seeder won
      try {                                                          // no hard links here?
        fs.copyFileSync(tmp, target, fs.constants.COPYFILE_EXCL);
        return target;
      } catch { return null; }
    }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    return target;
  } catch { return null; }
}

/** Load + parse the def; missing/broken ⇒ null (the caller reports honestly). */
export function loadAgentDef(rawPath: string): { def: AgentDef; source: string } | null {
  try {
    const text = fs.readFileSync(rawPath, "utf8");
    const def = parseAgentDef(text);
    if (!def.name && !def.tools && !def.rooms && !def.skills && !def.prompts && !def.mcp && !def.prompt && !def.model && !def.thinking) return null; // empty
    return { def, source: rawPath };
  } catch { return null; }
}
/**
 * Resolve ONE skill reference (Spec Skills — additive, PURE, no throw):
 *   1. absolute path            → returned unchanged (if it is a directory)
 *   2. relative to the def dir  → <dirname(defFile)>/<s> (if a directory)
 *      plus the def-local skills dir: <dirname(defFile)>/skills/<s> —
 *      a bare name maps to <def-dir>/skills/<name>/ (Spec example)
 *   3. fallback                 → <cwd>/.pi/skills/<basename(s)>/ (if exists)
 *   4. otherwise dropped (null) — missing skills are harmless by design.
 * `defFile` is the YAML path from loadAgentDef().source.
 */
export function resolveSkillPath(defFile: string, cwd: string, s: string): string | null {
  const entry = String(s ?? "").trim();
  if (!entry) return null;
  const isDir = (p: string) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
  if (path.isAbsolute(entry)) return isDir(entry) ? entry : null;
  const rel = path.resolve(path.dirname(path.resolve(defFile)), entry);
  if (isDir(rel)) return rel;
  // Bare name (or any relative entry) also tries the def-local skills dir:
  // <def-dir>/skills/<entry> — so `skills: [web-research]` works.
  const defSkills = path.resolve(path.dirname(path.resolve(defFile)), "skills", entry);
  if (isDir(defSkills)) return defSkills;
  const fallback = path.join(cwd, ".pi", "skills", path.basename(entry));
  return isDir(fallback) ? fallback : null;
}

/**
 * Resolve ONE prompt template reference (Spec Prompts — additive, PURE,
 * no throw; mirrors resolveSkillPath with the prompts/ dir):
 *   1. absolute path            → returned unchanged (if it is a directory)
 *   2. relative to the def dir  → <dirname(defFile)>/<p> (if a directory)
 *   3. def-local prompts dir    → <dirname(defFile)>/prompts/<p> — so bare
 *      names like `review` map to <def-dir>/prompts/review/
 *   4. fallback                 → <cwd>/.pi/prompts/<basename(p)>/ (if exists)
 *   5. otherwise dropped (null) — missing templates are harmless.
 */
export function resolvePromptPath(defFile: string, cwd: string, p: string): string | null {
  const entry = String(p ?? "").trim();
  if (!entry) return null;
  const isDir = (q: string) => { try { return fs.statSync(q).isDirectory(); } catch { return false; } };
  if (path.isAbsolute(entry)) return isDir(entry) ? entry : null;
  const rel = path.resolve(path.dirname(path.resolve(defFile)), entry);
  if (isDir(rel)) return rel;
  const defPrompts = path.resolve(path.dirname(path.resolve(defFile)), "prompts", entry);
  if (isDir(defPrompts)) return defPrompts;
  const fallback = path.join(cwd, ".pi", "prompts", path.basename(entry));
  return isDir(fallback) ? fallback : null;
}

/**
 * Resolve MCP server configs from the companion file <cwd>/.mux/mcp.yaml
 * (Spec MCP — Option A, Format mcp-yaml). PURE: takes the FILE TEXT (no fs)
 * — unit-testable standalone. Uses parseMcpYaml (focused subset parser):
 * for every requested name, picks mcpServers[name]; missing names /
 * missing file / invalid YAML are skipped silently (additive, never
 * throws). Returns only the names that were found.
 */
export function resolveMcpConfigs(mcpYamlText: string, names: string[]): Record<string, any> {
  const out: Record<string, any> = {};
  try {
    if (!Array.isArray(names) || names.length === 0) return out;
    // mcp-yaml spec: uses the focused parser (parseMcpYaml) instead of JSON.
    const servers = parseMcpYaml(mcpYamlText).mcpServers;
    if (!servers || typeof servers !== "object") return out;
    for (const raw of names) {
      const name = String(raw ?? "").trim();
      if (!name) continue;
      const config = servers[name];
      if (config && typeof config === "object") out[name] = config;
    }
  } catch { /* invalid YAML / whatever ⇒ skip everything (additive) */ }
  return out;
}
