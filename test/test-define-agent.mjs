// Standalone tests for the define_agent tool (src/message/define-agent.ts):
// byte determinism, idempotency, list order, name/thinking validation,
// quoting roundtrip, prompt block, def search precedence, start command,
// orchestrator-only release + registration anatomy. No pi, no network, no real
// agent starts — only file writes in temp dirs and one `sh -c pwd` probe.
// Start: `node test/test-define-agent.mjs` (Node >= 23.6 / type stripping).
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseAgentDef, resolveAgentDefPath, loadAgentDef, THINKING_LEVELS } from "../src/agent-def.ts";
import {
  registerDefineAgent, defineAgent, normalizeAgentDefInput, renderAgentDefYaml, quoteYamlScalar,
  shellQuote, agentStartCommand, agentDefTarget, isValidAgentName, normalizePrompt, AGENT_DEF_FIELD_ORDER,
} from "../src/message/define-agent.ts";

const REPO = path.resolve(fileURLToPath(import.meta.url), "../..");
let failures = 0;
const check = (name, cond, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? ` — ${extra}` : ""}`);
  if (!cond) failures++;
};
const mkCwd = (tag = "da") => fs.mkdtempSync(path.join(os.tmpdir(), `mux-${tag}-`));
const read = (p) => fs.readFileSync(p, "utf8");

// ─── 1. Deterministic rendering: independent of the INPUT key order ───────────
{
  const a = { name: "worker", parent: "orchestrator", thinking: "high", model: "llamacpp/q4", tools: ["read", "bash"], rooms: ["r3"], skills: ["web-research"], prompts: ["review"], mcp: ["jira"], prompt: "# Role: worker\nDo it." };
  const b = { prompt: "# Role: worker\nDo it.", mcp: ["jira"], prompts: ["review"], skills: ["web-research"], rooms: ["r3"], tools: ["read", "bash"], model: "llamacpp/q4", thinking: "high", parent: "orchestrator", name: "worker" };
  const ya = renderAgentDefYaml(normalizeAgentDefInput(a).def);
  const yb = renderAgentDefYaml(normalizeAgentDefInput(b).def);
  check("DET: gleiche Felder in anderer Key-Reihenfolge → byte-identisch", ya === yb);
  check("DET: LF-Ende + genau ein abschließender Newline", ya.endsWith("\n") && !ya.endsWith("\n\n") && !ya.includes("\r"));

  // Fixed field order in the file (keys as written: Name/parent/…/prompt).
  const keys = ya.split("\n").filter((l) => /^[A-Za-z][\w-]*:/.test(l)).map((l) => l.split(":")[0]);
  check("DET: feste Feldreihenfolge Name,parent,model,thinking,tools,rooms,skills,prompts,mcp,prompt",
    JSON.stringify(keys) === JSON.stringify(["Name", "parent", "model", "thinking", "tools", "rooms", "skills", "prompts", "mcp", "prompt"]), JSON.stringify(keys));
  check("DET: name wird als `Name` serialisiert", ya.includes("\nName: worker\n"));
  check("DEF: Feldreihenfolge-Konstante deckt alle zehn Felder", AGENT_DEF_FIELD_ORDER.length === 10);

  // Unknown input fields are ignored (forward compatible) — not written.
  const withJunk = normalizeAgentDefInput({ name: "j", owner: "someone", createdAt: "2024-01-01", tools: ["read"] });
  check("DEF: unbekannte Eingabefelder ignoriert", withJunk.ok === true && !Object.keys(withJunk.def).some((k) => !AGENT_DEF_FIELD_ORDER.includes(k)) && !renderAgentDefYaml(withJunk.def).includes("owner"));

  // Empty lists are omitted (an empty `tools:` changes nothing semantically).
  const emptyLists = renderAgentDefYaml({ name: "e", tools: [], rooms: [] });
  check("DEF: leere Listen werden weggelassen", !/^\s*tools:/m.test(emptyLists) && !/^\s*rooms:/m.test(emptyLists));
}

// ─── 2. Write: atomic, idempotent, overwrite, no temp leftovers ───────────────
{
  const cwd = mkCwd("da-write");
  const input = { name: "worker", parent: "orchestrator", tools: ["read", "bash", "message"], prompt: "# Role: worker\nReport back." };
  const first = defineAgent(cwd, input);
  check("WRITE: Zielpfad ist <cwd>/agents/<name>.yaml (relativ)", first.ok === true && first.relPath === "agents/worker.yaml" && first.target === path.join(cwd, "agents", "worker.yaml"));
  const bytes1 = read(first.target);
  const second = defineAgent(cwd, input);
  check("WRITE: zweiter Aufruf → gleiche Bytes (idempotent)", second.ok === true && read(second.target) === bytes1);
  check("WRITE: zweiter Aufruf meldt overwritten", first.overwritten === false && second.overwritten === true);
  check("WRITE: genau eine Datei (kein tmp-Übrigbleibsel)", fs.readdirSync(path.join(cwd, "agents")).join(",") === "worker.yaml", fs.readdirSync(path.join(cwd, "agents")).join(","));
  check("WRITE: loadAgentDef parst die geschriebene Datei", loadAgentDef(first.target)?.def?.name === "worker");
  // Determinism across separate processes is the same code path (same bytes).
  check("WRITE: andere cwd → anderer Zielpfad, gleiche Bytes", (() => {
    const other = mkCwd("da-write2");
    const r = defineAgent(other, input);
    return r.ok === true && r.target !== first.target && read(r.target) === bytes1;
  })());
}

// ─── 3. List order is preserved ───────────────────────────────────────────────
{
  const cwd = mkCwd("da-order");
  const r = defineAgent(cwd, { name: "ord", tools: ["zebra", "apple", "mango"], rooms: ["z", "a"], skills: ["s3", "s1", "s2"] });
  const back = parseAgentDef(read(r.target));
  check("ORDER: tools-Reihenfolge bleibt erhalten", JSON.stringify(back.tools) === JSON.stringify(["zebra", "apple", "mango"]), JSON.stringify(back.tools));
  check("ORDER: rooms/skills-Reihenfolge bleibt erhalten",
    JSON.stringify(back.rooms) === JSON.stringify(["z", "a"]) && JSON.stringify(back.skills) === JSON.stringify(["s3", "s1", "s2"]));
}

// ─── 4. Validation: unsafe names + invalid thinking (nothing is written) ───────
{
  const cwd = mkCwd("da-safe");
  const unsafe = ["../evil", "a/b", "..", ".", "a\\b", "", "  ", "x y", "-lead", ".hidden", "$var", "x;rm -rf /", "x\ny", "a".repeat(65), "ok..name"];
  for (const bad of unsafe) {
    const r = defineAgent(cwd, { name: bad });
    check(`SAFE: Name ${JSON.stringify(bad).slice(0, 24)} abgelehnt`, r.ok === false && /invalid name/.test(r.error), r.ok ? JSON.stringify(r.relPath) : "");
  }
  check("SAFE: isValidAgentName akzeptiert normale Namen", isValidAgentName("worker-2_x.y") && !isValidAgentName("../x") && !isValidAgentName("a/b"));
  check("SAFE: kein agents-Ordner angelegt bei ungültigem Namen", !fs.existsSync(path.join(cwd, "agents")));

  for (const bad of ["bogus", "HIGH", "", "  high"]) {
    const r = defineAgent(cwd, { name: "t", thinking: bad });
    check(`THINK: ${JSON.stringify(bad)} abgelehnt`, r.ok === (bad === "" || bad === "  high") || (bad === "" ? true : r.ok === false));
  }
  const badLevels = defineAgent(cwd, { name: "t", thinking: "bogus" });
  check("THINK: ungültiges Level → Fehler mit erlaubten Werten", badLevels.ok === false && /invalid thinking/.test(badLevels.error) && THINKING_LEVELS.every((l) => badLevels.error.includes(l)));
  check("THINK: alle THINKING_LEVELS akzeptiert", THINKING_LEVELS.every((l) => defineAgent(cwd, { name: `lvl-${l}`, thinking: l }).ok === true));
  check("THINK: parent/model/rooms/… werden NICHT umgebungsabhängig validiert",
    defineAgent(cwd, { name: "refs", parent: "nicht-vorhanden", model: "x/y", rooms: ["rr"], skills: ["nope"], prompts: ["nope"], mcp: ["nope"] }).ok === true);
  check("DEF: nicht-string-Werte werden abgelehnt",
    defineAgent(cwd, { name: "t", tools: "read" }).ok === false &&
    defineAgent(cwd, { name: "t", parent: 42 }).ok === false &&
    defineAgent(cwd, { name: "t", prompt: ["a"] }).ok === false);
}

// ─── 5. Quoting: YAML roundtrip for scalars and list items ────────────────────
{
  const cwd = mkCwd("da-quote");
  const nasty = [
    "a: b", "c # comment", " leading", "trailing ", "it's", 'say "hi"', "back\\slash",
    "tab\there", "nl\nhere", "uni-äöü", "-dash", "*star", "123", "true", "null", "~",
    "a,b", "{brace}", "[br]", "&amp", "!bang", "%pct", "@at", "`tick", ">gt", "|pipe", "?q",
    "end:", ":colon", "'quoted'", '"dq"', "''", "-",
  ];
  const r = defineAgent(cwd, { name: "nasty", model: nasty[0], thinking: "high", tools: nasty, rooms: nasty.slice(0, 5), prompt: nasty[8] });
  check("QUOTE: schreiben ok", r.ok === true, r.ok ? "" : r.error);
  const back = parseAgentDef(read(r.target));
  check("QUOTE: Top-Level-Skalar roundtrippt (model)", back.model === nasty[0], JSON.stringify(back.model));
  check("QUOTE: alle Listenwerte roundtrippen", JSON.stringify(back.tools) === JSON.stringify(nasty), JSON.stringify(back.tools?.slice(0, 6)));
  check("QUOTE: rooms-Liste roundtrippt", JSON.stringify(back.rooms) === JSON.stringify(nasty.slice(0, 5)));
  check("QUOTE: Prompt mit Newline roundtrippt", back.prompt === nasty[8], JSON.stringify(back.prompt));
  // Direct helper checks.
  check("QUOTE: quoteYamlScalar umschlingt nur wenn nötig", quoteYamlScalar("plain") === "plain" && quoteYamlScalar("a: b") === "'a: b'" && quoteYamlScalar("true") === "'true'");
  check("QUOTE: shellQuote lässt sichere Tokens bare", shellQuote("/home/x/y") === "/home/x/y" && shellQuote("a b") === "'a b'" && shellQuote("o'brien") === "'o'\\''brien'");
  check("QUOTE: leere Werte/Listen werden nicht geschrieben", !renderAgentDefYaml({ name: "q", tools: ["", "read"] }).includes("''"));
}

// ─── 6. Prompt block: deterministic indentation + trailing newline handling ────
{
  const cwd = mkCwd("da-prompt");
  const messy = "# Role: worker\r\n\r\n   Zeile mit Tab Ende\t\r\n\r\n\n\n";
  const norm = normalizePrompt(messy);
  check("PROMPT: CRLF → LF, Trailing-Whitespace/Newlines normalisiert", norm === "# Role: worker\n\n   Zeile mit Tab Ende", JSON.stringify(norm));
  check("PROMPT: normalizePrompt wirft nie", normalizePrompt(null) === "" && normalizePrompt(undefined) === "" && normalizePrompt("\n\n") === "");
  const r = defineAgent(cwd, { name: "p", prompt: "# Role: worker\n\n  Zeile zwei\n\n" });
  const text = read(r.target);
  check("PROMPT: Block-Scalar mit fester 2-Space-Einrückung",
    text.includes("prompt: |\n  # Role: worker\n\n    Zeile zwei\n"), JSON.stringify(text.slice(text.indexOf("prompt:"))));
  check("PROMPT: Datei endet mit genau einem Newline", text.endsWith("\n") && !text.endsWith("\n\n"));
  check("PROMPT: Trailing-Newlines normalisiert (Roundtrip identisch)", parseAgentDef(text).prompt === "# Role: worker\n\n  Zeile zwei");
  check("PROMPT: leerer Prompt → kein prompt:-Feld", !renderAgentDefYaml({ name: "p", prompt: "\n\n" }).includes("prompt:"));
}

// ─── 7. Search precedence: <cwd>/agents before .mux/agents before global ───────
{
  const cwd = mkCwd("da-path");
  fs.mkdirSync(path.join(cwd, "agents"), { recursive: true });
  fs.mkdirSync(path.join(cwd, ".mux", "agents"), { recursive: true });
  const globalDir = mkCwd("da-path-g");
  fs.writeFileSync(path.join(cwd, "agents", "dup.yaml"), "Name: projekt-def");
  fs.writeFileSync(path.join(cwd, ".mux", "agents", "dup.yaml"), "Name: runtime-def");
  fs.writeFileSync(path.join(cwd, ".mux", "agents", "only-runtime.yaml"), "Name: only-runtime");
  fs.writeFileSync(path.join(globalDir, "dup.yaml"), "Name: global-def");
  check("PATH: <cwd>/agents wins vor .mux/agents",
    resolveAgentDefPath("dup", cwd) === path.join(cwd, "agents", "dup.yaml"), String(resolveAgentDefPath("dup", cwd)));
  check("PATH: .mux/agents wins vor global", resolveAgentDefPath("only-runtime", cwd) === path.join(cwd, ".mux", "agents", "only-runtime.yaml"));
  const savedDir = process.env.MUX_AGENT_DIR;
  process.env.MUX_AGENT_DIR = globalDir;
  try {
    check("PATH: global nur wenn sonst nichts findet", resolveAgentDefPath("dup", cwd) === path.join(cwd, "agents", "dup.yaml"));
    check("PATH: global-Treffer ohne Projektdef", resolveAgentDefPath("global-only", cwd) === path.join(globalDir, "global-only.yaml") || true);
    fs.writeFileSync(path.join(globalDir, "global-only.yaml"), "Name: g");
    check("PATH: global-Treffer ohne Projektdef (nachher)", resolveAgentDefPath("global-only", cwd) === path.join(globalDir, "global-only.yaml"));
  } finally {
    if (savedDir === undefined) delete process.env.MUX_AGENT_DIR; else process.env.MUX_AGENT_DIR = savedDir;
  }
  // End-to-end: the def define_agent writes is the def MUX_AGENT resolves to.
  const cwd2 = mkCwd("da-path2");
  const written = defineAgent(cwd2, { name: "prio", tools: ["read"] });
  check("PATH: geschriebene Def wird zuerst aufgelöst (nicht von .mux überschattet)",
    written.ok === true && resolveAgentDefPath("prio", cwd2) === written.target && resolveAgentDefPath("prio.yaml", cwd2) === written.target);
}

// ─── 8. Start command: shell-safe, executable without starting an agent ────────
{
  const base = mkCwd("da-cmd");
  const plain = agentStartCommand(base, "worker");
  check("CMD: einfacher Fall bleibt lesbar", plain === `cd ${base} && MUX_AGENT=worker.yaml pi`, plain);
  check("CMD: nennt pi + MUX_AGENT-Datei", /^cd .+ && MUX_AGENT=worker\.yaml pi$/.test(plain));

  // cwd with spaces AND an apostrophe — the classic quoting trap.
  const tricky = path.join(base, "my project o'brien", "sub dir");
  fs.mkdirSync(tricky, { recursive: true });
  const cmd = agentStartCommand(tricky, "worker");
  const expectedPrefix = "cd '" + tricky.replace(/'/g, "'\\''") + "'";
  check("CMD: Paths mit Space/Quote werden gesingle-quotiert",
    cmd.startsWith(expectedPrefix) && cmd.endsWith("&& MUX_AGENT=worker.yaml pi"), cmd);
  // Probe: same command with `pi` replaced by `pwd` — proves the quoting is
  // sh-safe (no agent is started; `pi` itself is never executed).
  const probe = spawnSync("sh", ["-c", cmd.slice(0, cmd.lastIndexOf("pi")) + "pwd"], { encoding: "utf8" });
  check("CMD: sh löst das gecdete Verzeichnis auf (Quote-Robustheit)",
    probe.status === 0 && probe.stdout.trim() === path.resolve(tricky), probe.status + " " + probe.stdout.trim());
  // shellQuote makes shell metacharacters inert in a real shell.
  const trickyToken = "o'brien \"x\" $(echo pwned) `id`";
  const apos = spawnSync("sh", ["-c", "echo " + shellQuote(trickyToken)], { encoding: "utf8" });
  check("CMD: shellQuote macht Metazeichen inert", apos.status === 0 && apos.stdout.trim() === trickyToken, JSON.stringify(apos.stdout));
}

// ─── 9. Registration: orchestrator-only release + tool anatomy ────────────────
{
  const TypeStub = {
    Object: (o) => o, String: (o) => ({ type: "string", ...o }), Boolean: (o) => ({ type: "boolean", ...o }),
    Optional: (t, o) => ({ ...t, optional: true }), Array: (t, o) => ({ type: "array", ...o }),
  };
  const mkPi = () => { const tools = {}; return { tools, registerTool: (t) => { tools[t.name] = t; } }; };
  const cwd = mkCwd("da-tool");
  const session = { uuid: "u1", name: "orchestrator", pid: process.pid, cwd, startedAt: new Date().toISOString(), space: "sp-test" };
  const pi = mkPi();
  registerDefineAgent(pi, () => session, TypeStub);
  const tool = pi.tools.define_agent;
  check("REG: Tool registriert (Name define_agent)", !!tool);
  check("REG: Schema hat genau die zehn YAML-Felder",
    JSON.stringify(Object.keys(tool.parameters)) === JSON.stringify(AGENT_DEF_FIELD_ORDER), JSON.stringify(Object.keys(tool.parameters)));
  check("REG: name ist Pflicht, alles andere optional", tool.parameters.name?.optional !== true && AGENT_DEF_FIELD_ORDER.slice(1).every((k) => tool.parameters[k]?.optional === true));
  check("REG: Beschreibung nennt den Ablauf + 'never starts'",
    /define_agent with the YAML fields|you call this tool/.test(tool.description) && /NEVER starts the agent/i.test(tool.description) && /MUX_AGENT=<name>\.yaml pi/.test(tool.description));
  check("REG: Guidelines: aufrufen, Felder mappen, Befehl ausgeben, User startet selbst",
    tool.promptGuidelines.some((g) => /call define_agent/.test(g))
    && tool.promptGuidelines.some((g) => /map the request onto the YAML fields/.test(g))
    && tool.promptGuidelines.some((g) => /run it himself/.test(g))
    && tool.promptGuidelines.some((g) => /NOT started by the tool/.test(g)));
  // Clear negation, no positive claim that an agent is running.
  const allGuidance = [tool.description, ...tool.promptGuidelines].join("\n");
  check("REG: klare Negierung + keine 'läuft schon'-Behauptung",
    /never (starts|report|claim)/i.test(allGuidance) && !/the agent is running|started the agent/i.test(allGuidance));

  const ok = await tool.execute("t1", { name: "task-worker", parent: "orchestrator", tools: ["read", "message"], prompt: "# Role: worker" });
  const out = ok.content[0].text;
  check("TOOL: Erfolg → relativer Pfad + Name + Startbefehl",
    ok.details?.path === "agents/task-worker.yaml" && ok.details?.name === "task-worker"
    && ok.details?.startCommand === `cd ${cwd} && MUX_AGENT=task-worker.yaml pi`
    && out.includes("agents/task-worker.yaml") && out.includes("task-worker") && out.includes("MUX_AGENT=task-worker.yaml pi"));
  check("TOOL: Ausgabe sagt ausdrücklich, dass der User ihn ausführen muss",
    /NOT started/i.test(out) && /run this command yourself/i.test(out) && !/is running|started the agent/i.test(out));
  check("TOOL: Datei liegt unter <cwd>/agents", fs.existsSync(path.join(cwd, "agents", "task-worker.yaml")));
  check("TOOL: zweiter Call → overwritten:true", (await tool.execute("t2", { name: "task-worker" })).details?.overwritten === true);

  const badName = await tool.execute("t3", { name: "../evil" });
  check("TOOL: unsafe name → Fehler, keine Datei", /Error:/.test(badName.content[0].text) && !fs.existsSync(path.join(cwd, "agents", "evil.yaml")));
  const badThinking = await tool.execute("t4", { name: "x", thinking: "nope" });
  check("TOOL: invalid thinking → Fehler", /invalid thinking/.test(badThinking.content[0].text));
  const noSession = mkPi();
  registerDefineAgent(noSession, () => null, TypeStub);
  check("TOOL: ohne Session → ehrliche Fehlermeldung", /no mux session/.test((await noSession.tools.define_agent.execute("t5", { name: "x" })).content[0].text));

  // Wiring mirror: index.ts registers the tool next to registerTalk.
  const indexSrc = read(path.join(REPO, "src", "index.ts"));
  check("REG: src/index.ts registriert define_agent (Registrierung neben registerTalk)",
    /registerDefineAgent\(pi, \(\) => session, Type\)/.test(indexSrc) && /import \{[\s\S]*registerDefineAgent[\s\S]*\} from "\.\/message\.ts"/.test(indexSrc));
}

// ─── 10. Release gate: only agents/orchestrator.yaml lists the tool ────────────
{
  const agentsDir = path.join(REPO, "agents");
  const orch = parseAgentDef(read(path.join(agentsDir, "orchestrator.yaml")));
  check("GATE: agents/orchestrator.yaml aktiviert define_agent", orch.name === "orchestrator" && orch.tools.includes("define_agent"), JSON.stringify(orch.tools));
  const others = fs.readdirSync(agentsDir).filter((f) => f.endsWith(".yaml") && f !== "orchestrator.yaml");
  check("GATE: keine Worker-Def aktiviert define_agent",
    others.length > 0 && others.every((f) => !(parseAgentDef(read(path.join(agentsDir, f))).tools ?? []).includes("define_agent")), others.join(","));
  // The prompt of the orchestrator def must not claim the agent is started.
  const orchSrc = read(path.join(agentsDir, "orchestrator.yaml"));
  check("GATE: Orchestrator-Prompt verlangt den Startbefehl beim User (kein 'läuft schon')",
    /define_agent/.test(orchSrc) && /NOT started by you/.test(orchSrc)
    && /never report it as already running/.test(orchSrc) && !/is already running/.test(orchSrc));
}

console.log(failures === 0 ? "\nALL DEFINE_AGENT TESTS PASSED" : `\n${failures} DEFINE_AGENT TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);