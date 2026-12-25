// Standalone tests for template seeding (src/agent-def.ts seedLocalOrchestratorDef):
// the global <repo>/agents/orchestrator.yaml is a TEMPLATE — in a workspace the
// definition should come from <cwd>/.mux/agents/orchestrator.yaml so it can be
// adapted. Covers: seeding + local resolution, never overwriting an existing
// local def, <cwd>/agents blocking, scope limits (other names, absolute paths,
// directory parts), byte-identical copy, missing global source, idempotency,
// $MUX_AGENT_DIR and no temp leftovers. No pi, no network, no agent starts.
// Start: `node test/test-agent-def-seed.mjs` (Node >= 23.6 / type stripping).
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { seedLocalOrchestratorDef, resolveAgentDefPath, loadAgentDef, ORCHESTRATOR_TEMPLATE } from "../src/agent-def.ts";

const REPO = path.resolve(fileURLToPath(import.meta.url), "../..");
let failures = 0;
const check = (name, cond, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? ` — ${extra}` : ""}`);
  if (!cond) failures++;
};

/** Fresh temp workspace + a private "global" agent dir (MUX_AGENT_DIR). */
function setup(template = "Name: orchestrator\ntools:\n  - read\n") {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "mux-seed-cwd-"));
  const globalDir = fs.mkdtempSync(path.join(os.tmpdir(), "mux-seed-global-"));
  fs.writeFileSync(path.join(globalDir, "orchestrator.yaml"), template);
  return { cwd, globalDir, target: path.join(cwd, ".mux", "agents", "orchestrator.yaml") };
}
const withEnv = (dir, fn) => {
  const prev = process.env.MUX_AGENT_DIR;
  if (dir) process.env.MUX_AGENT_DIR = dir; else delete process.env.MUX_AGENT_DIR;
  try { return fn(); } finally {
    if (prev === undefined) delete process.env.MUX_AGENT_DIR; else process.env.MUX_AGENT_DIR = prev;
  }
};
const read = (p) => { try { return fs.readFileSync(p, "utf8"); } catch { return null; } };

// 1. The template is copied and resolved locally afterwards.
{
  const { cwd, globalDir, target } = setup();
  const seeded = withEnv(globalDir, () => seedLocalOrchestratorDef(cwd, "orchestrator"));
  check("SEED: a bare relative name is seeded", seeded === target, String(seeded));
  check("SEED: the copy is byte-identical", read(target) === read(path.join(globalDir, "orchestrator.yaml")));
  check("SEED: resolution finds the local def first",
    resolveAgentDefPath("orchestrator", cwd) === target, String(resolveAgentDefPath("orchestrator", cwd)));
  const loaded = loadAgentDef(resolveAgentDefPath("orchestrator", cwd) ?? "");
  check("SEED: loadAgentDef loads the local copy", loaded?.def.name === "orchestrator", JSON.stringify(loaded?.def));
  check("SEED: no temp leftovers", fs.readdirSync(path.join(cwd, ".mux", "agents")).join(",") === "orchestrator.yaml",
    fs.readdirSync(path.join(cwd, ".mux", "agents")).join(","));
}

// 2. An existing local def is never touched.
{
  const { cwd, globalDir, target } = setup();
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, "Name: orchestrator\nprompt: local adaptation\n");
  const before = read(target);
  const seeded = withEnv(globalDir, () => seedLocalOrchestratorDef(cwd, "orchestrator"));
  check("SEED: an existing .mux/agents def is not overwritten", seeded === null && read(target) === before);
}

// 3. <cwd>/agents wins anyway → no seeding at all.
{
  const { cwd, globalDir } = setup();
  fs.mkdirSync(path.join(cwd, "agents"), { recursive: true });
  fs.writeFileSync(path.join(cwd, "agents", "orchestrator.yaml"), "Name: orchestrator\nprompt: project def\n");
  const seeded = withEnv(globalDir, () => seedLocalOrchestratorDef(cwd, "orchestrator"));
  check("SEED: <cwd>/agents blocks the seeding", seeded === null && !fs.existsSync(path.join(cwd, ".mux", "agents")));
}

// 4. Scope: only the canonical spelling (orchestrator / orchestrator.yaml).
{
  const { cwd, globalDir } = setup();
  fs.writeFileSync(path.join(globalDir, "worker.yaml"), "Name: worker\n");
  const cases = [
    ["worker", "another name"],
    ["Orchestrator", "an upper-case spelling"],
    ["ORCHESTRATOR", "an upper-case spelling"],
    ["orchestratorYaml", "a typo"],
    ["sub/orchestrator", "a directory part"],
    ["./orchestrator", "a directory part (./)"],
    ["/abs/orchestrator.yaml", "an absolute path"],
    ["orchestrator.local", "a different extension"],
    [" orchestrator ", "whitespace around a canonical name"],
  ];
  const out = withEnv(globalDir, () => cases.map(([raw]) => seedLocalOrchestratorDef(cwd, raw)));
  check("SEED: no seeding outside the canonical scope", out.every((r) => r === null), JSON.stringify(out));
  check("SEED: nothing was written", !fs.existsSync(path.join(cwd, ".mux")));
}

// 5. Both canonical spellings are accepted.
{
  const { cwd, globalDir, target } = setup();
  const a = withEnv(globalDir, () => seedLocalOrchestratorDef(cwd, "orchestrator.yaml"));
  check("SEED: the canonical .yaml name is seeded", a === target, String(a));
  const cwd2 = fs.mkdtempSync(path.join(os.tmpdir(), "mux-seed-cwd2-"));
  const b = withEnv(globalDir, () => seedLocalOrchestratorDef(cwd2, "orchestrator"));
  check("SEED: the bare canonical name is seeded", b === path.join(cwd2, ".mux", "agents", "orchestrator.yaml"), String(b));
  const cwd3 = fs.mkdtempSync(path.join(os.tmpdir(), "mux-seed-cwd3-"));
  const c = withEnv(globalDir, () => seedLocalOrchestratorDef(cwd3, " Orchestrator "));
  check("SEED: a differently cased name is NOT seeded", c === null, String(c));
}

// 6. Missing global source → no-op, and the global fallback stays available.
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "mux-seed-empty-"));
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "mux-seed-emptyg-"));
  const seeded = withEnv(empty, () => seedLocalOrchestratorDef(cwd, "orchestrator"));
  check("SEED: a missing global template → null", seeded === null);
  check("SEED: no .mux/agents created", !fs.existsSync(path.join(cwd, ".mux")));
  check("SEED: resolution falls back to the global template (fallback intact)", (() => {
    const p = resolveAgentDefPath("orchestrator", cwd);
    return typeof p === "string" && !p.startsWith(cwd + path.sep);
  })(), String(resolveAgentDefPath("orchestrator", cwd)));
}

// 7. Idempotent: a second run changes nothing.
{
  const { cwd, globalDir, target } = setup();
  withEnv(globalDir, () => seedLocalOrchestratorDef(cwd, "orchestrator"));
  fs.writeFileSync(path.join(globalDir, "orchestrator.yaml"), "Name: orchestrator\nprompt: changed template\n");
  const before = read(target);
  const again = withEnv(globalDir, () => seedLocalOrchestratorDef(cwd, "orchestrator"));
  check("SEED: the second run is a no-op", again === null && read(target) === before);
}

// 8. Never throws on junk input.
{
  const { cwd, globalDir } = setup();
  const junk = ["", "   ", undefined, null, 42, "/", "..", "../orchestrator", "a/b/orchestrator.yaml", ".yaml", "orchestrator.yaml.bak"];
  const out = withEnv(globalDir, () => junk.map((v) => { try { return seedLocalOrchestratorDef(cwd, v); } catch (e) { return `THREW ${e}`; } }));
  check("SEED: junk input never throws and never seeds", out.every((r) => r === null), JSON.stringify(out));
}

// 9. The real repo template exists (the feature is wired to reality).
{
  check("REPO: agents/orchestrator.yaml exists", fs.statSync(path.join(REPO, "agents", "orchestrator.yaml")).isFile());
  check("REPO: the exported template stem is 'orchestrator'", ORCHESTRATOR_TEMPLATE === "orchestrator");
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "mux-seed-repo-"));
  const seeded = withEnv(null, () => seedLocalOrchestratorDef(cwd, "orchestrator")); // <repo>/agents
  check("REPO: seeding from <repo>/agents works", seeded === path.join(cwd, ".mux", "agents", "orchestrator.yaml"), String(seeded));
  const loaded = loadAgentDef(seeded ?? "");
  check("REPO: the seeded copy parses as the orchestrator", loaded?.def.name === "orchestrator", JSON.stringify(loaded?.def?.name));
}

console.log(failures === 0 ? "\nALL SEEDING TESTS PASSED" : `\n${failures} SEEDING TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
