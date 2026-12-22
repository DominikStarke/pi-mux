// Standalone smoke test for src/message.ts (runs with `node test-message.mjs`,
// needs only Node >= 23.6 / type stripping — no pi, no typebox).
// Tests: agent registry (.mux/session.json), ensureServer, SSE receiving
// (receiveLoop with stub pi), sendMsg routing, steering (immediate injection).
// Own test server: Port via MUX_TEST_PORT (Default 9617) — parallelism:
// every parallel run picks its own port.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import {
  registerAgentStart, getAgent, readAgentRegistry, attachSessionFile,
  ensureServer, sendMsg, listSessions,
  receiveLoop, stopReceiving, muxUrl, computeSpaceId,
  ingestFrame, postAck, muxMessageContent, stripMuxReplyNote, expandContextRefs,
  joinRooms, expandRoomTarget, registerTalk,
} from "../src/message.ts";
import { readContextUsage, formatContextUsage } from "../src/context-usage.ts";
import { parseAgentDef, resolveAgentDefPath, loadAgentDef, resolveSkillPath, resolvePromptPath, resolveMcpConfigs } from "../src/agent-def.ts";
import { parseMcpYaml } from "../src/mcp-yaml.ts";
import { statusUpsert, statusRemove, statusRead } from "../src/status.ts";
import { saveHandoff, loadHandoff, listHandoffs, isValidTaskName, normalizeHandoffKeys } from "../src/handoffs.ts";
import registerTelegramTools, { sendTelegramMessage } from "../src/tools/telegram.ts";

const PORT = Number(process.env.MUX_TEST_PORT || 9617);
process.env.MUX_PORT = String(PORT);

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "mux-test-"));
let failures = 0;
const check = (name, cond, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? ` — ${extra}` : ""}`);
  if (!cond) failures++;
};

// ─── Unit: agent registry (ONLY resume source) ─────────────────────────────
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mux-reg-"));

  // Unknown agent → created fresh on start.
  check("REG: unknown agent → null before creation", getAgent(dir, "alpha") === null);
  const rec = registerAgentStart(dir, { name: "alpha", sessionFile: "/tmp/alpha.jsonl" });
  check("REG: creation writes an entry", getAgent(dir, "alpha")?.uuid === rec.uuid);
  check("REG: sessionFile recorded", getAgent(dir, "alpha")?.sessionFile === "/tmp/alpha.jsonl");

  // Second agent in parallel — both entries survive.
  registerAgentStart(dir, { name: "beta", sessionFile: "/tmp/beta.jsonl" });
  check("REG: two agents coexist", Object.keys(readAgentRegistry(dir)).length === 2);
  check("REG: alpha untouched", getAgent(dir, "alpha")?.sessionFile === "/tmp/alpha.jsonl");

  // Restart of alpha: fresh UUID, resume target stays on the old file
  // (this is how registerAgentStart behaves for a planned resume).
  const before = getAgent(dir, "alpha");
  const restart = registerAgentStart(dir, { name: "alpha", sessionFile: before.sessionFile });
  check("REG: restart → fresh UUID", restart.uuid !== before.uuid);
  check("REG: restart → resume target stays", getAgent(dir, "alpha")?.sessionFile === "/tmp/alpha.jsonl");

  // attachSessionFile after resume: entry points to the loaded file.
  attachSessionFile(dir, "beta", "/tmp/beta-resumed.jsonl");
  check("REG: attachSessionFile takes effect", getAgent(dir, "beta")?.sessionFile === "/tmp/beta-resumed.jsonl");
  attachSessionFile(dir, "ghost", "/tmp/x.jsonl"); // unknown → no-op, no crash
  check("REG: attach to unknown agent is a no-op", getAgent(dir, "ghost") === null);

  // File format: exactly ONE session.json with an agents map.
  const doc = JSON.parse(fs.readFileSync(path.join(dir, ".mux", "session.json"), "utf8"));
  check("REG: shape { agents: {...} }", doc.agents && typeof doc.agents === "object");

  // Old-format migration (flat file with name/uuid).
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "mux-reg2-"));
  fs.mkdirSync(path.join(dir2, ".mux"), { recursive: true });
  fs.writeFileSync(path.join(dir2, ".mux", "session.json"), JSON.stringify({ uuid: "u1", name: "legacy", pid: 1, startedAt: "t" }));
  check("REG: old-format migration", getAgent(dir2, "legacy")?.uuid === "u1");

  // Broken file → empty, no crash.
  fs.writeFileSync(path.join(dir2, ".mux", "session.json"), "{kaputt");
  check("REG: broken file → empty registry", Object.keys(readAgentRegistry(dir2)).length === 0);
}

// ─── E2E: server + SSE + routing ─────────────────────────────────────────────
const regDir = fs.mkdtempSync(path.join(os.tmpdir(), "mux-e2e-"));
registerAgentStart(regDir, { name: "alpha", sessionFile: null });
registerAgentStart(regDir, { name: "beta", sessionFile: null });

// 2. Server boots via ensureServer (idempotent)
check("ensureServer starts the server", await ensureServer(regDir));
check("ensureServer is idempotent", await ensureServer(regDir));
check("healthz ok", (await fetch(`${muxUrl()}/healthz`)).ok);

// 3. Two sessions connect (stub pi collects injected messages)
const inboxA = [];
const inboxB = [];
const stubPi = (inbox) => ({ sendMessage: (m, opts) => { inbox.push({ m, opts }); return Promise.resolve(); } });
const s1 = { uuid: "aaaaaaaa-0000-0000-0000-000000000001", name: "alpha", pid: process.pid, cwd: regDir, startedAt: new Date().toISOString() };
const s2 = { uuid: "bbbbbbbb-0000-0000-0000-000000000002", name: "beta", pid: process.pid, cwd: regDir, startedAt: new Date().toISOString() };
const stateA = { active: true, runBusy: false, pending: [] };
const stateB = { active: true, runBusy: false, pending: [] };
receiveLoop(stubPi(inboxA), s1, stateA);
receiveLoop(stubPi(inboxB), s2, stateB);
await new Promise((r) => setTimeout(r, 800));

const sessions = await listSessions(muxUrl());
check("both sessions visible at the server", sessions.length === 2, sessions.map((x) => x.name).join(","));

// 4. Point-to-point
await sendMsg(muxUrl(), "alpha", "beta", "hallo beta");
await new Promise((r) => setTimeout(r, 500));
check("beta receives the message", inboxB.length === 1 && inboxB[0].m.content.includes("hallo beta"));
check("alpha receives NOTHING", inboxA.length === 0);
check("idle → triggerTurn true", inboxB[0]?.opts?.triggerTurn === true);

// 5. Unknown target
let err = null;
try { await sendMsg(muxUrl(), "alpha", "gamma", "x"); } catch (e) { err = e; }
check("unknown target → error", !!err && /not connected/.test(String(err?.message)));

// 7. Stop: receiveLoop ends, server stays (shared process)
stopReceiving(stateA); stopReceiving(stateB);
await new Promise((r) => setTimeout(r, 300));
check("server keeps running after receiver stop", (await fetch(`${muxUrl()}/healthz`)).ok);

// ─── Unit: steering — immediate injection on arrival (queue-free) ───────────
// Design: ingestFrame injects EVERY foreign message immediately with triggerTurn:true.
// Mid-run pi steers natively (delivery before the next LLM call); idle or
// turn-end race is guaranteed by triggerTurn → own turn. No pending queue.
{
  const inbox = [];
  const spyPi = { sendMessage: (m, o) => { inbox.push({ m, o }); return Promise.resolve(); } };
  const mk = (text) => `data: ${JSON.stringify({ id: Math.random().toString(36).slice(2), ts: "t", from: "alpha", to: "beta", text })}\n\n`;
  const me = { uuid: "steer-me", name: "beta" };

  // 1. Message during an active run → IMMEDIATE injection with triggerTurn (steering).
  const busy = { active: true, runBusy: true };
  ingestFrame(mk("STEER-1"), spyPi, busy, me);
  check("STEER: during run → immediate inject with triggerTurn",
    inbox.length === 1 && inbox[0].o.triggerTurn === true && inbox[0].m.content.includes("STEER-1"));

  // 2. Message while idle → likewise an immediate own turn.
  const idle = { active: true, runBusy: false };
  ingestFrame(mk("IDLE-1"), spyPi, idle, me);
  check("IDLE: immediate inject with triggerTurn",
    inbox.length === 2 && inbox[1].o.triggerTurn === true && inbox[1].m.content.includes("IDLE-1"));

  // 3. Own messages are ignored (by name AND uuid).
  ingestFrame(`data: ${JSON.stringify({ from: "beta", text: "selbst" })}\n\n`, spyPi, busy, me);
  ingestFrame(`data: ${JSON.stringify({ from: "steer-me", text: "selbst-uuid" })}\n\n`, spyPi, busy, me);
  check("OWN: ignored", inbox.length === 2);

  // 4. Keepalive/comments: no inject, no crash.
  ingestFrame(": keepalive\n\n", spyPi, busy, me);
  check("KEEPALIVE: no inject", inbox.length === 2);

  // 5. Inactive state: inject nothing more.
  const stopped = { active: false, runBusy: false };
  ingestFrame(mk("AFTER-STOP"), spyPi, stopped, me);
  check("STOPPED: no injection", inbox.length === 2);
}

// ─── Unit: dedup + ack (Delivery v1, client side) ────────────────────────────
{
  const inbox = [];
  const spyPi = { sendMessage: (m, o) => { inbox.push({ m, o }); return Promise.resolve(); } };
  const st = { active: true, runBusy: false };
  const me = { uuid: "dedup-me", name: "me" };
  const frame = (id, text) => `data: ${JSON.stringify({ id, ts: "t", from: "alpha", to: "me", text })}\n\n`;

  ingestFrame(frame("dup-1", "first"), spyPi, st, me);
  check("DEDUP: first delivery injected", inbox.length === 1);
  check("DEDUP: id remembered", st.seen?.includes("dup-1"));

  ingestFrame(frame("dup-1", "first"), spyPi, st, me);
  check("DEDUP: redelivery ignored (no double inject)", inbox.length === 1);

  ingestFrame(frame("dup-2", "second"), spyPi, st, me);
  check("DEDUP: new id passes", inbox.length === 2);

  let threw = false;
  try { postAck("http://127.0.0.1:1", "x", ["a"]); } catch { threw = true; }
  await new Promise((r) => setTimeout(r, 300));
  check("ACK: errors swallowed silently", !threw);
}

// ─── Unit: agent-def parser (MUX_AGENT) ────────────────────────────────────
{
  const yaml = [
    "# Kommentar",            // ignored
    "Name: mydev",             // scalar
    "model: llamacpp/qwen4",   // slashes in the value
    "thinking: high",
    "parent: orchestrator",
    "unknownField: x",         // unknown → stored, harmless
    "tools:",
    "  - read",
    "  - bash",
    "  - message",
    "prompt: |",
    "  # Role: mydev",
    "",
  "  line two with # in text",
    "",
    "  Done.",
  ].join("\n");
  const def = parseAgentDef(yaml);
  check("YAML: name", def.name === "mydev");
  check("YAML: parent", def.parent === "orchestrator");
  check("YAML: model with slashes", def.model === "llamacpp/qwen4");
  check("YAML: thinking", def.thinking === "high");
  check("YAML: tools list", Array.isArray(def.tools) && def.tools.length === 3 && def.tools[2] === "message");
check("YAML: prompt block scalar", def.prompt === "# Role: mydev\n\nline two with # in text\n\nDone.", JSON.stringify(def.prompt));

  // Empty def and missing file.
  check("YAML: empty file → loadAgentDef null", loadAgentDef(writeTemp("# only Kommentar\n")) === null);
  check("YAML: missing file → null", loadAgentDef("/nonexistent-xyz.yaml") === null);

  // Path resolution: absolute; relative names: exactly two search paths —
  // .mux/agents/<name> (project-local) then $MUX_AGENT_DIR/<name> (global).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mux-def-"));
  const globalDir = fs.mkdtempSync(path.join(os.tmpdir(), "mux-def-global-"));
  fs.writeFileSync(path.join(dir, "abs.yaml"), "Name: a");
  fs.mkdirSync(path.join(dir, ".mux", "agents"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".mux", "agents", "inner.yaml"), "Name: i");
  fs.writeFileSync(path.join(dir, ".mux", "agents", "dup.yaml"), "Name: dup-lokal");
  fs.writeFileSync(path.join(globalDir, "global.yaml"), "Name: g");
  fs.writeFileSync(path.join(globalDir, "dup.yaml"), "Name: dup-global");
  check("PATH: absolute", resolveAgentDefPath(path.join(dir, "abs.yaml"), "/somwhere") === path.join(dir, "abs.yaml"));
  check("PATH: .mux/agents without suffix", resolveAgentDefPath("inner", dir) === path.join(dir, ".mux", "agents", "inner.yaml"));
  check("PATH: .mux/agents with suffix", resolveAgentDefPath("inner.yaml", dir) === path.join(dir, ".mux", "agents", "inner.yaml"));
  check("PATH: unknown → null", resolveAgentDefPath("geheim", dir) === null);
  // Without MUX_AGENT_DIR the repo <repo>/agents is the default global level —
  // no "global" test name exists there, so still null.
  check("PATH: without env no global hit (repo agents empty for test name)", resolveAgentDefPath("global", dir) === null);
  // Default global: without env, "helper" finds the def in <repo>/agents.
  const builtin = resolveAgentDefPath("helper", dir);
check("PATH: without env → repo agents", builtin !== null && fs.readFileSync(builtin, "utf8").includes("Name: helper"), String(builtin));
  process.env.MUX_AGENT_DIR = globalDir;
  check("PATH: global fallback via MUX_AGENT_DIR", resolveAgentDefPath("global", dir) === path.join(globalDir, "global.yaml"));
  check("PATH: project wins on collision", resolveAgentDefPath("dup", dir) === path.join(dir, ".mux", "agents", "dup.yaml"));
  check("PATH: global, so with .yaml suffix", resolveAgentDefPath("global.yaml", dir) === path.join(globalDir, "global.yaml"));
  delete process.env.MUX_AGENT_DIR;
  // Repo agents (<repo>/agents) — independent of cwd.
  const repoHit = resolveAgentDefPath("orchestrator", "/irgendein/cwd");
  // Expected path derived dynamically from this file's own location:
  // test lives in <repo-root>/src/ → repo root = one level up.
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const expectedOrchestratorYaml = path.join(repoRoot, "agents", "orchestrator.yaml");
  check("PATH: repo fallback finds repo agents/orchestrator",
    repoHit !== null && repoHit === expectedOrchestratorYaml, String(repoHit));

  function writeTemp(content) {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "mux-empty-"));
    const f = path.join(d, "x.yaml");
    fs.writeFileSync(f, content);
    return f;
  }
}

// ─── Unit: reply note in the content (invisible text output) ───────────────
{
  const content = muxMessageContent({ from: "alpha", text: "hallo" });
  check("NOTE: present in the LLM content", content.includes("Nobody reads your plain-text output") && content.includes("hallo") && content.startsWith("[Message from alpha]"));
  const stripped = stripMuxReplyNote(content);
  check("NOTE: TUI rendering without the note", !stripped.includes("Nobody reads") && stripped === "[Message from alpha]\n\nhallo", JSON.stringify(stripped));
  check("NOTE: stripper leaves finished content unchanged", stripMuxReplyNote("[x]\n\ny") === "[x]\n\ny");
}

// ─── E2E: space isolation (shared server, two projects + legacy) ───────────
{
  // Unit: deterministic, full path, format.
  check("SPACE: format sp-<10 hex>", /^sp-[0-9a-f]{10}$/.test(computeSpaceId("/tmp")));
  check("SPACE: deterministic", computeSpaceId("/tmp") === computeSpaceId("/tmp"));
  check("SPACE: full path → foo/test ≠ bar/test with the same name part",
    computeSpaceId("/x/y/foo/test") !== computeSpaceId("/z/w/foo/test"));
  check("SPACE: different paths → different IDs", computeSpaceId("/tmp/a") !== computeSpaceId("/tmp/b"));

  // E2E: three sessions on the same server — two in their own spaces, one legacy.
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "mux-spaceA-"));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "mux-spaceB-"));
  const spA = computeSpaceId(dirA);
  const spB = computeSpaceId(dirB);
  const inboxX = [], inboxY = [], inboxL = [], inboxT1 = [], inboxT2 = [];
  const stub = (inbox) => ({ sendMessage: (m, o) => { inbox.push({ m, o }); return Promise.resolve(); } });
  const sX = { uuid: "cccccc00-0000-0000-0000-000000000001", name: "xed", pid: process.pid, cwd: dirA, startedAt: "t", space: spA };
  const sY = { uuid: "cccccc00-0000-0000-0000-000000000002", name: "yed", pid: process.pid, cwd: dirB, startedAt: "t", space: spB };
  const sL = { uuid: "cccccc00-0000-0000-0000-000000000003", name: "leg", pid: process.pid, cwd: regDir, startedAt: "t" }; // without space
  const sT1 = { uuid: "cccccc00-0000-0000-0000-000000000004", name: "dup", pid: process.pid, cwd: dirA, startedAt: "t", space: spA };
  const sT2 = { uuid: "cccccc00-0000-0000-0000-000000000005", name: "dup", pid: process.pid, cwd: dirA, startedAt: "t", space: spA };
  const st = () => ({ active: true, runBusy: false, pending: [] });
  const states = [st(), st(), st(), st(), st()];
  [sX, sY, sL, sT1, sT2].forEach((s, i) => receiveLoop(stub([inboxX, inboxY, inboxL, inboxT1, inboxT2][i]), s, states[i]));
  await new Promise((r) => setTimeout(r, 800));

  const listed = await listSessions(muxUrl());
  check("SPACE: /sessions shows the space field", listed.find((x) => x.name === "xed")?.space === spA && listed.find((x) => x.name === "leg")?.space === undefined);

  // 1. Isolation: Xed (space A) cannot see Yed (space B).
  let err1 = null;
  try { await sendMsg(muxUrl(), "xed", "yed", "hi", spA); } catch (e) { err1 = e; }
  check("SPACE: foreign space → 'not connected'", !!err1 && /not connected/.test(String(err1?.message)));
  // Leak check with a neutral target: the known list must not contain foreign names.
  let err1b = null;
  try { await sendMsg(muxUrl(), "xed", "ghost-z", "x", spA); } catch (e) { err1b = e; }
  check("SPACE: 404 leaks no foreign names", !!err1b && !String(err1b.message).includes("yed"), String(err1b?.message));

  // 3. Legacy sender (without space) sees everything — migration compatibility.
  await sendMsg(muxUrl(), "leg", "yed", "legacy→scoped");
  await new Promise((r) => setTimeout(r, 500));
  check("SPACE: legacy sender reaches scoped target", inboxY.length === 1 && inboxY[0].m.content.includes("legacy→scoped"));

  // 4. Two identical names IN the own space → 409 ambiguous (no first-wins).
  let err2 = null;
  try { await sendMsg(muxUrl(), "xed", "dup", "who of you?", spA); } catch (e) { err2 = e; }
  check("SPACE: duplicate in own space → 409 ambiguous", !!err2 && /ambiguous/.test(String(err2?.message)), String(err2?.message));

  states.forEach((s) => stopReceiving(s));
  await new Promise((r) => setTimeout(r, 300));
}

// ─── E2E: family channel (parent isolation within one space) ───────────────
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mux-family-"));
  const sp = computeSpaceId(dir);
  // boss (unconstrained), kid1+kid2 (parent=boss), peer (other family), outsider (free).
  const inBoss = [], inKid1 = [], inKid2 = [], inPeer = [], inOutsider = [];
  const stub = (inbox) => ({ sendMessage: (m, o) => { inbox.push({ m, o }); return Promise.resolve(); } });
  const mk = (uuid, name, parent) => ({ uuid, name, pid: process.pid, cwd: dir, startedAt: "t", space: sp, ...(parent ? { parent } : {}) });
  const sBoss = mk("ff000000-0000-0000-0000-000000000001", "boss", undefined);
  const sKid1 = mk("ff000000-0000-0000-0000-000000000002", "kid1", "boss");
  const sKid2 = mk("ff000000-0000-0000-0000-000000000003", "kid2", "boss");
  const sPeer = mk("ff000000-0000-0000-0000-000000000004", "peer", "boss"); // other family (so a child of boss)
  const sOut = mk("ff000000-0000-0000-0000-000000000005", "out", undefined);
  const inboxes = [inBoss, inKid1, inKid2, inPeer, inOutsider];
  const states = [sBoss, sKid1, sKid2, sPeer, sOut].map(() => ({ active: true, runBusy: false, pending: [] }));
  [sBoss, sKid1, sKid2, sPeer, sOut].forEach((s, i) => receiveLoop(stub(inboxes[i]), s, states[i]));
  await new Promise((r) => setTimeout(r, 800));

  const listed = await listSessions(muxUrl());
  check("FAMILY: /sessions shows the parent field", listed.find((x) => x.name === "kid1")?.parent === "boss" && listed.find((x) => x.name === "boss")?.parent === undefined);

  // 1. Upward: kid1 → boss delivers.
  await sendMsg(muxUrl(), "kid1", "boss", "up-report", sp, "boss");
  await new Promise((r) => setTimeout(r, 400));
  check("FAMILY: kid1 → boss (up) delivered", inBoss.length === 1 && inBoss[0].m.content.includes("up-report"));

  // 2. Downward: boss → kid1 delivers.
  await sendMsg(muxUrl(), "boss", "kid1", "down-task", sp);
  await new Promise((r) => setTimeout(r, 400));
  check("FAMILY: boss → kid1 (down) delivered", inKid1.length === 1 && inKid1[0].m.content.includes("down-task"));

  // 3. Sideways: kid1 → kid2 blocked (both children of boss, but siblings).
  let err3 = null;
  try { await sendMsg(muxUrl(), "kid1", "kid2", "hallo-geschwister", sp, "boss"); } catch (e) { err3 = e; }
  check("FAMILY: siblings blocked", !!err3 && /not connected/.test(String(err3?.message)));

  // 4. Stranger: kid1 → out (no family) blocked; leak check with a neutral target.
  let err4 = null;
  try { await sendMsg(muxUrl(), "kid1", "out", "hallo-fremder", sp, "boss"); } catch (e) { err4 = e; }
  check("FAMILY: stranger blocked", !!err4 && /not connected/.test(String(err4?.message)));
  let err4b = null;
  try { await sendMsg(muxUrl(), "kid1", "ghost-q", "x", sp, "boss"); } catch (e) { err4b = e; }
  check("FAMILY: 404 leaks no foreign family names", !!err4b && !/kid2|peer|out/.test(String(err4b?.message)), String(err4b?.message));

  // 5. boss → out (the unconstrained sender no longer sees the constrained out,
  //    because out... out is unconstrained and boss is unconstrained → both free,
  //    THEREFORE allowed (legacy rule: nobody declared parent in this pair).
  await sendMsg(muxUrl(), "boss", "out", "hi-free", sp);
  await new Promise((r) => setTimeout(r, 400));
  check("FAMILY: unconstrained pair stays free", inOutsider.length === 1 && inOutsider[0].m.content.includes("hi-free"));

  states.forEach((s) => stopReceiving(s));
  await new Promise((r) => setTimeout(r, 300));
}

// ─── E2E: Delivery v1 — Outbox / Ack (isierter Server on eigenem Port) ──
// Eigene Server-Instanz with kurzem TTL (1s) + Cap 5, with it flow/Grenzen
// without Wartezeiten testbar are. Raw-SSE-Client statt receiveLoop (volles
// Kontroll- over Reconnects); message.ts stays untouched (package A3).
{
  const OB_PORT = 9619;
  const obDir = fs.mkdtempSync(path.join(os.tmpdir(), "mux-outbox-"));
  const serverTs = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "server.ts");
  const srv = spawn(process.execPath, [serverTs], {
    env: { ...process.env, MUX_PORT: String(OB_PORT), MUX_OUTBOX_TTL_SEC: "1", MUX_OUTBOX_MAX: "5" },
    cwd: obDir,
    stdio: "ignore",
  });
  const obUrl = `http://127.0.0.1:${OB_PORT}`;
  const settle = (ms) => new Promise((r) => setTimeout(r, ms));
  let healthy = false;
  for (let i = 0; i < 40 && !healthy; i++) {
    try { healthy = (await fetch(`${obUrl}/healthz`)).ok; } catch { /* starts */ }
    if (!healthy) await settle(250);
  }
  check("OUTBOX: Server bootet with TTL/Cap-Env", healthy);

  const post = async (route, body) => {
    const r = await fetch(`${obUrl}${route}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: r.status, data: await r.json() };
  };

  // Minimaler SSE-Client: sammelt Data-Frames as Objekte.
  const openStream = (uuid, name) => {
    const frames = [];
    const ctrl = new AbortController();
    const done = (async () => {
      try {
        const res = await fetch(`${obUrl}/events?uuid=${encodeURIComponent(uuid)}&name=${encodeURIComponent(name)}`, { signal: ctrl.signal });
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        while (true) {
          const { done: fin, value } = await reader.read();
          if (fin) break;
          buf += dec.decode(value, { stream: true });
          let idx;
          while ((idx = buf.indexOf("\n\n")) !== -1) {
            const raw = buf.slice(0, idx); buf = buf.slice(idx + 2);
            for (const line of raw.split("\n")) if (line.startsWith("data: ")) { try { frames.push(JSON.parse(line.slice(6))); } catch { /* kaputt */ } }
          }
        }
      } catch { /* abgebrochen */ }
    })();
    return { frames, close: () => { ctrl.abort(); return done; } };
  };

  const OB_UUID = "abababab-1111-2222-3333-444444444444";

  // 1. Live-Zustellung (produziert so Audit-Event deliver-live).
  const s1 = openStream(OB_UUID, "obx");
  await settle(500);
  const live = await post("/msg", { from: "src", to: "obx", text: "live-eins" });
  await settle(300);
  check("OUTBOX: live zugestellt (queued:false, delivered:[uuid])",
    live.data.ok === true && live.data.queued === false && live.data.delivered.length === 1 && live.data.delivered[0] === OB_UUID &&
    s1.frames.some((f) => f.text === "live-eins" && f.queued === false));

  // 2. Offline → parked (delivered empty, queued:true, id returned).
  await s1.close();
  await settle(400);
  const m1 = await post("/msg", { from: "src", to: "obx", text: "is-parked" });
  check("OUTBOX: offline → parked (queued:true, delivered:[])",
    m1.data.ok === true && m1.data.queued === true && Array.isArray(m1.data.delivered) && m1.data.delivered.length === 0 && typeof m1.data.id === "string");

  // 3. Ack removes the Id SOFORT — Reconnect liefert nothing more.
  const ack1 = await post("/ack", { uuid: OB_UUID, ids: [m1.data.id] });
  check("OUTBOX: ack removed:1", ack1.data.ok === true && ack1.data.removed === 1);
  const ack2 = await post("/ack", { uuid: OB_UUID, ids: ["fremd-id-xyz"] });
  check("OUTBOX: ack unknown Id → stilles No-op (removed:0)", ack2.data.ok === true && ack2.data.removed === 0);
  const s2 = openStream(OB_UUID, "obx");
  await settle(600);
  check("OUTBOX: after Ack no Redelivery", !s2.frames.some((f) => f.id === m1.data.id));
  await s2.close();
  await settle(400);

  // 4. Redelivery with Reconnect — SELBE Msg-Id (Dedup-support), queued:true.
  const m2 = await post("/msg", { from: "src", to: "obx", text: "redeliver-mich" });
  const s3 = openStream(OB_UUID, "obx");
  await settle(600);
  const rf = s3.frames.find((f) => f.id === m2.data.id);
  check("OUTBOX: redelivered with SELBER id + queued:true", !!rf && rf.queued === true && rf.text === "redeliver-mich");
  await s3.close();
  await settle(400);

  // 5. TTL-flow: not abgeholte Entries verschwinden after TTL.
  const m3 = await post("/msg", { from: "src", to: "obx", text: "verfall-reich" });
  await settle(1500); // TTL = 1s
  const s4 = openStream(OB_UUID, "obx");
  await settle(600);
  check("OUTBOX: TTL abgelaufen → no Redelivery", !s4.frames.some((f) => f.id === m3.data.id));
  await s4.close();
  await settle(400);

  // 6. Cap: max 5 pro target — the oldest drop out, the newest stay.
  for (let i = 0; i < 8; i++) { await post("/msg", { from: "src", to: "obx", text: `cap-${i}` }); await settle(30); }
  const s5 = openStream(OB_UUID, "obx");
  await settle(600);
  const capTexts = s5.frames.map((f) => f.text).filter((t) => /^cap-\d/.test(t));
  check("OUTBOX: cap 5 — the last 5 stay (oldest drop out)",
    capTexts.length === 5 && capTexts[0] === "cap-3" && capTexts[4] === "cap-7", capTexts.join(","));
  await s5.close();
  await settle(300);

  // 7. Unbekanntes target stays 404 (never connected, no Outbox-Historie).
  const nf = await post("/msg", { from: "src", to: "niemand-je-gesehen", text: "x" });
  check("OUTBOX: unknown target → 404", nf.status === 404 && nf.data.ok === false);

}

// ─── Unit: status presence (.mux/status.json, Phase B1) ───────────────────
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mux-status-"));
  // 1. upsert creates an entry (idle).
  statusUpsert(dir, "alpha", { uuid: "u1", pid: 1, space: "sp-x", startedAt: "t0", state: "idle", since: "t0" });
  check("STATUS: upsert creates an entry", statusRead(dir).alpha?.state === "idle" && statusRead(dir).alpha?.uuid === "u1");

  // 2. Transition busy: since is updates.
  statusUpsert(dir, "alpha", { state: "busy", since: "t1" });
  check("STATUS: busy-Transition updates state+since", statusRead(dir).alpha?.state === "busy" && statusRead(dir).alpha?.since === "t1");

  // 3. a second agent does NOT overwrite a foreign entry.
  statusUpsert(dir, "beta", { uuid: "u2", pid: 2, startedAt: "t0", state: "idle", since: "t0" });
  check("STATUS: entries coexist", statusRead(dir).alpha?.uuid === "u1" && statusRead(dir).beta?.uuid === "u2");

  // 4. Remove (shutdown) — only eigener Key.
  statusRemove(dir, "alpha");
  check("STATUS: remove removes only eigenen entry", statusRead(dir).alpha === undefined && statusRead(dir).beta?.uuid === "u2");

  // 5. Unbekannten removes: No-op, no Crash.
  statusRemove(dir, "ghost");
  check("STATUS: No-op for Unbekannte", Object.keys(statusRead(dir)).length === 1);

  // 7. Kaputte file ⇒ empty, no Crash.
  fs.mkdirSync(path.join(dir, ".mux"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".mux", "status.json"), "{kaputt");
  check("STATUS: kaputte file ⇒ empty", Object.keys(statusRead(dir)).length === 0);
}

// ─── E2E/Unit: Phase B2 — priority parameter `urgent` ────────────────────
// Server-Slice: transparent in Frame + Outbox-Persistenz.
// Client-Slice: ingestFrame picks deliverAs:"followUp" with urgent:false.
{
  const post = async (route, body) => {
    const r = await fetch(`${muxUrl()}${route}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: r.status, data: await r.json() };
  };
  const settle = (ms) => new Promise((r) => setTimeout(r, ms));

  // knownPeers from the E2E part: s2 (uuid bbbb…) was connected → can be parked offline.
  const OB = s2.uuid;

  // 1. urgent:false live (target offline) → Frame carries urgent:false in the Outbox.
  const qUrg = await post("/msg", { from: "src", to: "beta", text: "b2-urgent-false", urgent: false });
  check("URGENT: offline-Park accepts (queued:true)", qUrg.data.ok === true && qUrg.data.queued === true && Array.isArray(qUrg.data.delivered) && qUrg.data.delivered.length === 0);

  // 2. Reconnect from beta → redelivery keeps urgent:false (outbox persistence).
  const frames = [];
  const ctrl = new AbortController();
  const reader = (async () => {
    try {
      const res = await fetch(`${muxUrl()}/events?uuid=${encodeURIComponent(OB)}&name=beta&pid=${process.pid}`, { signal: ctrl.signal });
      const rd = res.body.getReader(); const dec = new TextDecoder(); let buf = "";
      while (true) {
        const { done, value } = await rd.read(); if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n\n")) !== -1) {
          const raw = buf.slice(0, idx); buf = buf.slice(idx + 2);
          for (const line of raw.split("\n")) if (line.startsWith("data: ")) { try { frames.push(JSON.parse(line.slice(6))); } catch { /* kaputt */ } }
        }
      }
    } catch { /* abgebrochen */ }
  })();
  await settle(600);
  const fUrg = frames.find((f) => f.id === qUrg.data.id);
  check("URGENT: redelivered keeps urgent:false", !!fUrg && fUrg.urgent === false && fUrg.queued === true);

  // 3. backwards compatibility: urgent omitted → NO urgent-field im Frame.
  //    (From here beta is via SSE live — delivery live OR parked, both ok.)
  const qPlain = await post("/msg", { from: "src", to: "beta", text: "b2-without-field" });
  check("URGENT: omitted accepts (live or queued)",
    qPlain.data.ok === true && (qPlain.data.queued === true || (Array.isArray(qPlain.data.delivered) && qPlain.data.delivered.length === 1)));
  await settle(300);
  const fPlain = frames.find((f) => f.id === qPlain.data.id);
  check("URGENT: Frame without field with omitted (Default = JETZT)", !!fPlain && !("urgent" in fPlain));

  // 4. urgent:true explizit → as well NO extra field (identisch zu omitted).
  const qTrue = await post("/msg", { from: "src", to: "beta", text: "b2-true", urgent: true });
  await settle(300);
  const fTrue = frames.find((f) => f.id === qTrue.data.id);
  check("URGENT: explizites true behaves like omitted", !!fTrue && !("urgent" in fTrue));
  ctrl.abort();
  await reader.catch(() => {});

  // 5. Unit: ingestFrame-Wahl — urgent:false → deliverAs:"followUp" + triggerTurn;
  //    omitted/true → reines triggerTurn (Steering-Verhalten unchanged).
  const opts = [];
  const spyPi = { sendMessage: (_m, o) => { opts.push(o); return Promise.resolve(); } };
  const me = { uuid: "b2-me", name: "beta" };
  const st = { active: true, runBusy: true };
  const mkFrame = (obj) => `data: ${JSON.stringify({ id: Math.random().toString(36).slice(2), ts: "t", from: "src", to: "beta", ...obj })}\n\n`;
  ingestFrame(mkFrame({ text: "follows-later", urgent: false }), spyPi, st, me);
  check("URGENT-CLIENT: urgent:false → deliverAs followUp + triggerTurn",
    opts.length === 1 && opts[0].deliverAs === "followUp" && opts[0].triggerTurn === true);
  ingestFrame(mkFrame({ text: "right away" }), spyPi, st, me);
  ingestFrame(mkFrame({ text: "so right away", urgent: true }), spyPi, st, me);
  check("URGENT-CLIENT: omitted/true → no deliverAs (Steering as before)",
    opts.length === 3 && !("deliverAs" in opts[1]) && !("deliverAs" in opts[2]) && opts[1].triggerTurn === true && opts[2].triggerTurn === true);
}

// ─── Unit/E2E: Phase B3 — Context-Referenzen (expandContextRefs + Wire) ─────
{
  // Fixture: file with 100 numbered lines + a subdirectory file.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mux-ctx-"));
  fs.writeFileSync(path.join(dir, "file.txt"), Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join("\n"));
  fs.mkdirSync(path.join(dir, "sub"), { recursive: true });
  fs.writeFileSync(path.join(dir, "sub", "a.txt"), "A1\nA2\nA3\n");

  // 1. With Bereich → GENAU this Ausschnitt (inclusive), no Nachbarn.
  const r1 = expandContextRefs(dir, ["file.txt:10-20"], new Date(2026, 0, 1, 12, 34, 56));
  check("CTX: Bereich → exakter Ausschnitt",
    r1.includes("line 10") && r1.includes("line 20") && !r1.includes("line 9\n") && !r1.includes("line 21") && r1.includes("── file.txt:10-20 (snapshot 12:34:56) ──"));

  // 2. Without Bereich → Dateianfang, cap 40 Zeilen (line 41 missing).
  const r2 = expandContextRefs(dir, ["file.txt"]);
  check("CTX: without Bereich → Dateianfang (cap 40 Zeilen)",
    r2.includes("line 1\n") && r2.includes("line 40\n") && !r2.includes("line 41") && r2.includes("truncated"));

  // 3. Pfad-Escape (../ and absolut) → rejected, Referenz stays sichtbar.
  const r3 = expandContextRefs(dir, ["../geheim.txt", "/etc/passwd"]);
  check("CTX: Pfad-Escape/absolut → rejected + as Text sichtbar",
    r3.includes("[context] ../geheim.txt (not embedded:") && r3.includes("[context] /etc/passwd (not embedded:") && !r3.includes("root:"));

  // 4. unresolvable → reason visible.
  const r4 = expandContextRefs(dir, ["missing-name.txt"]);
  check("CTX: unresolvable → reason visible", r4.includes("[context] missing-name.txt (not embedded:"));

// 5. Too large (4 KB cap, one huge line) → hard truncate, no crash.
  fs.writeFileSync(path.join(dir, "riesig.txt"), "X".repeat(20000));
  const r5 = expandContextRefs(dir, ["riesig.txt"]);
  check("CTX: 4KB-Cap applies (huge line hard-truncated)",
    r5.includes("── riesig.txt") && r5.includes("truncated") && Buffer.byteLength(r5) < 5000);

  // 6. Gesamt-Cap: only 3 voll eingebacken, 4. stays Referenzliste.
  const r6 = expandContextRefs(dir, ["sub/a.txt", "file.txt:1-5", "file.txt:50-55", "file.txt:60-65"]);
  const blocks = (r6.match(/── /g) || []).length;
  check("CTX: cap 3 eingebacken, Rest as [context]-Liste",
    blocks === 3 && r6.includes("[context] file.txt:60-65 (not embedded: cap 3"));

  // 7. Pure + deterministisch: the same Timestamp → identischer Output.
  const t = new Date(2026, 0, 1, 7, 8, 9);
  check("CTX: pure/deterministisch", expandContextRefs(dir, ["sub/a.txt"], t) === expandContextRefs(dir, ["sub/a.txt"], t));

  // 8. Wire: Server transportiert context transparent in Frame + Outbox-Persistenz.
  const post = async (route, body) => {
    const r = await fetch(`${muxUrl()}${route}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: r.status, data: await r.json() };
  };
  const settle = (ms) => new Promise((r) => setTimeout(r, ms));
  // s2 (beta, uuid bbbb…) was last connected → known as parkable offline.
  const q = await post("/msg", { from: "src", to: "beta", text: "b3-wire", context: ["file.txt:1-3"] });
  check("CTX-WIRE: offline-Park with context accepts", q.data.ok === true && q.data.queued === true);
  const frames = [];
  const ctrl = new AbortController();
  const reader = (async () => {
    try {
      const res = await fetch(`${muxUrl()}/events?uuid=${encodeURIComponent(s2.uuid)}&name=beta&pid=${process.pid}`, { signal: ctrl.signal });
      const rd = res.body.getReader(); const dec = new TextDecoder(); let buf = "";
      while (true) {
        const { done, value } = await rd.read(); if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n\n")) !== -1) {
          const raw = buf.slice(0, idx); buf = buf.slice(idx + 2);
          for (const line of raw.split("\n")) if (line.startsWith("data: ")) { try { frames.push(JSON.parse(line.slice(6))); } catch { /* kaputt */ } }
        }
      }
    } catch { /* abgebrochen */ }
  })();
  await settle(600);
  const f = frames.find((x) => x.id === q.data.id);
  check("CTX-WIRE: Redelivery keeps context-field", !!f && Array.isArray(f.context) && f.context[0] === "file.txt:1-3");
  // backwards compatibility: without context ⇒ NO field im Frame.
  const q2 = await post("/msg", { from: "src", to: "beta", text: "b3-without" });
  await settle(300);
  const f2 = frames.find((x) => x.id === q2.data.id);
  check("CTX-WIRE: without context ⇒ no field (backwards compatible)", !!f2 && !("context" in f2));
  ctrl.abort();
  await reader.catch(() => {});

  // 9. ingestFrame-Einbau: the context block sits BEFORE the reply note in the content.
  const inbox = [];
  const spyPi = { sendMessage: (m, o) => { inbox.push({ m, o }); return Promise.resolve(); } };
  const st = { active: true, runBusy: false };
  const sess = { uuid: "b3-unit-uuid", name: "beta", cwd: dir };
  const mkFrame = (obj) => `data: ${JSON.stringify({ id: Math.random().toString(36).slice(2), ts: "t", from: "src", to: "beta", ...obj })}\n\n`;
  ingestFrame(mkFrame({ text: "look into it", context: ["file.txt:3-5"] }), spyPi, st, sess);
  const c = inbox[0]?.m?.content || "";
  const noteIdx = c.indexOf("(Nobody reads");
  const blockIdx = c.indexOf("── file.txt:3-5 (snapshot");
  check("CTX-EINBAU: Block before Reply-Note + korrekter Ausschnitt",
    blockIdx !== -1 && noteIdx !== -1 && blockIdx < noteIdx && c.includes("line 3") && c.includes("line 5") && !c.includes("line 6\n"));

  // 10. muxMessageContent without context unchanged (backwards compatible).
  const plain = muxMessageContent({ from: "a", text: "t" });
  check("CTX-EINBAU: muxMessageContent without Block unchanged",
    plain.startsWith("[Message from a]\n\nt\n\n(Nobody reads") && !plain.includes("── "));
}

// ─── C2: Handoffs (docs/spec-phase-c.md — save/load/list, Task-name-Validierung) ───
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mux-ho-"));

  // 1. No folder present ⇒ no Exceptions (load → null, list → []).
  check("HO: load without folder → null", loadHandoff(dir, "alpha") === null);
  check("HO: list without folder → []", Array.isArray(listHandoffs(dir)) && listHandoffs(dir).length === 0);

  // 2. save → load Roundtrip (save creates .mux/handoffs/ rekursiv an).
  const ok = saveHandoff(dir, "alpha", "agent2", "Kern: Server-Routing steht.", { next: "E2E laufen lassen", context: ["src/server.ts:63-70"] });
  check("HO: save returns true + creates the folder", ok === true && fs.existsSync(path.join(dir, ".mux", "handoffs", "alpha.md")));
  const content = loadHandoff(dir, "alpha");
  const raw0 = fs.readFileSync(path.join(dir, ".mux", "handoffs", "alpha.md"), "utf8");
  check("HO: Roundtrip: Summary + Next + Kopf im Content",
    !!content && content.includes("Kern: Server-Routing steht.") && content.includes("E2E laufen lassen")
    && content.includes("- task: alpha") && /^- from: agent2$/m.test(content) && /^- ts: .+$/m.test(content));
  check("HO: sections complete (new Key Open-Points)", !!content && content.includes("## Summary") && content.includes("## Next") && content.includes("## Open-Points") && content.includes("## Context") && !content.includes("## Offene-Punkte"));
  check("HO: file writes neuen Key (no Legacy-Header on disk)", !raw0.includes("## Offene-Punkte") && raw0.includes("## Open-Points"));

  // 3. Context-Refs stehen WORTGETREU in the file (B3-Referenzen unchanged).
  const raw = raw0;
  const ctxSection = raw.split("## Context")[1] || "";
  check("HO: Context-Refs wortgetreu as Liste", ctxSection.includes("- src/server.ts:63-70"));

  // 4. Task-name-Escapes are rejected (no Slashes/.., no Absolutpfade).
  for (const bad of ["../evil", "a/b", "..", "", "./x", "/abs/path", "a\\b", "a b", "x".repeat(65)]) {
    check(`HO: escape '${bad.slice(0, 12)}' invalid`, isValidTaskName(bad) === false);
    check(`HO: save '${bad.slice(0, 12)}' rejected`, saveHandoff(dir, bad, "agent2", "s") === false);
    check(`HO: load '${bad.slice(0, 12)}' → null`, loadHandoff(dir, bad) === null);
  }
  check("HO: legitime names valid", isValidTaskName("c2-handoffs") && isValidTaskName("Task.v2") && isValidTaskName("a_b-c:d"));
  check("HO: no Escape-Artefakt ausserhalb handoffs/", !fs.existsSync(path.join(dir, "evil.md")) && !fs.existsSync(path.join(os.tmpdir(), "evil.md")));

  // 5. save overwrites on purpose — new ts, new content, exactly one file.
  const t1 = "2026-01-01T10:00:00.000Z";
  const t2 = "2026-01-02T11:00:00.000Z";
  saveHandoff(dir, "beta", "agent2", "Stand 1", { ts: t1 });
  const okOverwrite = saveHandoff(dir, "beta", "agent2", "Stand 2", { ts: t2 });
  const betaRaw = loadHandoff(dir, "beta") || "";
  check("HO: Overwrite: true + new Stand", okOverwrite === true && betaRaw.includes("Stand 2") && !betaRaw.includes("Stand 1"));
  check("HO: Overwrite: ts updates", betaRaw.includes(`- ts: ${t2}`) && !betaRaw.includes(t1));

  // 6. listHandoffs: only .md, sortiert ascending after ts.
  saveHandoff(dir, "gamma", "agent1", "new", { ts: "2026-01-03T12:00:00.000Z" });
  const rows = listHandoffs(dir);
  check("HO: list = all 3 tasks", rows.length === 3 && ["alpha", "beta", "gamma"].every((t) => rows.some((r) => r.task === t)));
  const tsList = rows.map((r) => r.ts);
  check("HO: list sortiert after ts", JSON.stringify(tsList) === JSON.stringify([...tsList].sort()));
  check("HO: list liefert task+from+ts", rows.every((r) => r.task && r.from && r.ts));

  // 7. Dual-Read-Migration: legacy file with Legacy-Header "## Offene-Punkte"
  //    loads correctly and is normalised internally to "## Open-Points".
  const legacy = [
    "# Handoff: legacy-task", "",
    "- task: legacy-task", "- from: altagent", "- ts: 2025-01-01T00:00:00.000Z", "",
    "## Summary", "", "Altester Stand.", "",
    "## Next", "", "(no)", "",
    "## Offene-Punkte", "", "- alter offener Punkt", "",
    "## Context", "", "(no)", "",
  ].join("\n");
  fs.mkdirSync(path.join(dir, ".mux", "handoffs"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".mux", "handoffs", "legacy-task.md"), legacy, "utf8");
  const loadedLegacy = loadHandoff(dir, "legacy-task");
  check("HO: Dual-Read: legacy file loads", loadedLegacy === legacy || !!loadedLegacy);
  check("HO: Dual-Read: Header normalised on Open-Points", !!loadedLegacy && loadedLegacy.includes("## Open-Points") && !loadedLegacy.includes("## Offene-Punkte"));
  check("HO: Dual-Read: Body/content stays kept", !!loadedLegacy && loadedLegacy.includes("Altester Stand.") && loadedLegacy.includes("- alter offener Punkt") && /^- from: altagent$/m.test(loadedLegacy));
  check("HO: Dual-Read: Disk-file unchanged (only Load normalised)", fs.readFileSync(path.join(dir, ".mux", "handoffs", "legacy-task.md"), "utf8") === legacy);
  check("HO: normalizeHandoffKeys: only Header-line, otherwise no-op",
    normalizeHandoffKeys("Text ## Offene-Punkte im body text") === "Text ## Offene-Punkte im body text"
    && normalizeHandoffKeys("## Offene-Punkte\nx") === "## Open-Points\nx");
  const rowsAfter = listHandoffs(dir);
  check("HO: Dual-Read: list still korrekt (4 tasks, Legacy with Meta)",
    rowsAfter.length === 4 && rowsAfter.some((r) => r.task === "legacy-task" && r.from === "altagent"));
}

// ─── Unit/E2E: Phase C1 — Rooms (Membership + Client-Expansion + Fanout) ───
{
  const settle = (ms) => new Promise((r) => setTimeout(r, ms));
  const dirR = fs.mkdtempSync(path.join(os.tmpdir(), "mux-rooms-"));

  // 0. agent-def: the rooms: list is parsed like tools:.
  const defR = parseAgentDef(["Name: rmx", "rooms:", "  - rr-test", "  - rr-andere"].join("\n"));
  check("ROOMS-DEF: the rooms: list is parsed", Array.isArray(defR.rooms) && defR.rooms.length === 2 && defR.rooms[0] === "rr-test" && defR.rooms[1] === "rr-andere");

  // 1. Auto-Join: writes, deduppt, skips invalid names.
  joinRooms(dirR, "agentX", ["rr-test", "../evil", "", "a/b", null]);
  joinRooms(dirR, "agentX", ["rr-test"]); // zweiter Lauf → dedup
  const f1 = path.join(dirR, ".mux", "rooms", "rr-test.json");
  check("ROOMS-JOIN: writes member + deduppt + filtert invalid",
    fs.existsSync(f1) && JSON.parse(fs.readFileSync(f1, "utf8")).members.length === 1 && JSON.parse(fs.readFileSync(f1, "utf8")).members[0] === "agentX");
  check("ROOMS-JOIN: no file for invalid names", !fs.existsSync(path.join(dirR, ".mux", "rooms", "evil.json")) && !fs.existsSync(path.join(dirR, ".mux", "rooms", "a.json")));

  // 2. Expansion: Selbst raus; Unbekannter Raum → error.
  const exp1 = expandRoomTarget(dirR, "rr-test", "agentX");
  check("ROOMS-EXPAND: leerer Raum (only Selbst) → error, no sinnloses Fanout", exp1.ok === false, JSON.stringify(exp1));
  joinRooms(dirR, "rm-a", ["rm-a", "rm-b"]); // rm-b existiert not as Prozess — only for Unknown-Test irrelevant
  const exp2 = expandRoomTarget(dirR, "missing-name", "jemand");
  check("ROOMS-EXPAND: unknown room → error", exp2.ok === false && /unknown room/.test(exp2.error), JSON.stringify(exp2));

  // 3. E2E: Fanout over targets[] reaches ALL members under ONE msg id.
  const post = async (route, body) => {
    const r = await fetch(`${muxUrl()}${route}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: r.status, data: await r.json() };
  };
  const openStream = (uuid, name, extra = "") => {
    const frames = [];
    const ctrl = new AbortController();
    const done = (async () => {
      try {
        const res = await fetch(`${muxUrl()}/events?uuid=${encodeURIComponent(uuid)}&name=${encodeURIComponent(name)}${extra}`, { signal: ctrl.signal });
        const rd = res.body.getReader(); const dec = new TextDecoder(); let buf = "";
        while (true) {
          const { done: fin, value } = await rd.read(); if (fin) break;
          buf += dec.decode(value, { stream: true });
          let idx;
          while ((idx = buf.indexOf("\n\n")) !== -1) {
            const raw = buf.slice(0, idx); buf = buf.slice(idx + 2);
            for (const line of raw.split("\n")) if (line.startsWith("data: ")) { try { frames.push(JSON.parse(line.slice(6))); } catch { /* kaputt */ } }
          }
        }
      } catch { /* abgebrochen */ }
    })();
    return { frames, close: () => { ctrl.abort(); return done; } };
  };
  const U = { a: "cd000000-0000-0000-0000-0000000000a1", b: "cd000000-0000-0000-0000-0000000000b2", c: "cd000000-0000-0000-0000-0000000000c3", f: "cd000000-0000-0000-0000-0000000000f4" };
  const sA = openStream(U.a, "rm-a");
  const sB = openStream(U.b, "rm-b");
  await settle(600);
  const fan = await post("/msg", { from: "rm-sender", to: "#rr-test", text: "room-hallo", targets: ["rm-a", "rm-b"], room: "rr-test" });
  await settle(400);
  const fA = sA.frames.find((x) => x.id === fan.data.id);
  const fB = sB.frames.find((x) => x.id === fan.data.id);
  check("ROOMS-E2E: Fanout reaches all members (one msg id)",
    fan.data.ok === true && fan.data.delivered.length === 2 && !!fA && !!fB && fA.id === fB.id);
  check("ROOMS-E2E: Frame carries room-field + to=#room", !!fA && fA.room === "rr-test" && fA.to === "#rr-test" && fA.text === "room-hallo");

  // 4. Offline-member → queued (Outbox) → Redelivery keeps room.
  const sC = openStream(U.c, "rm-c");
  await settle(500);
  await sC.close();
  await settle(500);
  const q = await post("/msg", { from: "rm-sender", to: "#rr-test", text: "room-offline", targets: ["rm-c"], room: "rr-test" });
  check("ROOMS-E2E: offline → queued", q.data.ok === true && q.data.queued === true);
  const sC2 = openStream(U.c, "rm-c");
  await settle(600);
  const fC = sC2.frames.find((x) => x.id === q.data.id);
  check("ROOMS-E2E: Redelivery keeps room (selbe id)", !!fC && fC.room === "rr-test" && fC.queued === true);

  // 5. Space-Filter applies with targets: foreign Space → not reachable.
  const spOwn = computeSpaceId(fs.mkdtempSync(path.join(os.tmpdir(), "mux-rooms-own-")));
  const spForeign = computeSpaceId(fs.mkdtempSync(path.join(os.tmpdir(), "mux-rooms-for-")));
  const sF = openStream(U.f, "rm-f", `&space=${encodeURIComponent(spForeign)}`);
  await settle(500);
  const blocked = await post("/msg", { from: "rm-sender", to: "#x", text: "must-not", targets: ["rm-f"], space: spOwn });
  check("ROOMS-E2E: Space-Filter with targets (foreign Space → 404)", blocked.status === 404 && blocked.data.ok === false);
  await sF.close(); await sA.close(); await sB.close(); await sC2.close();
  await settle(300);

  // 6. ingestFrame: room-field reachingt im details through (Renderer-support ✉#room).
  const inbox = [];
  const spyPi = { sendMessage: (m, o) => { inbox.push({ m, o }); return Promise.resolve(); } };
  const st = { active: true, runBusy: false };
  const sess = { uuid: "c1-unit-uuid", name: "rm-a", cwd: dirR };
  ingestFrame(`data: ${JSON.stringify({ id: "c1r1", ts: "t", from: "rm-sender", to: "#rr-test", text: "x", room: "rr-test" })}\n\n`, spyPi, st, sess);
  ingestFrame(`data: ${JSON.stringify({ id: "c1r2", ts: "t", from: "rm-sender", to: "rm-a", text: "y" })}\n\n`, spyPi, st, sess);
  check("ROOMS-RENDER: room im details (Renderer can ✉#room zeigen)", inbox[0]?.m?.details?.room === "rr-test" && !("room" in (inbox[1]?.m?.details || {})));

  // 7. backwards compatibility: paths without #/targets unchanged — Frame without room.
  const sA2 = openStream(U.a, "rm-a");
  await settle(500);
  const plain = await post("/msg", { from: "rm-sender", to: "rm-a", text: "no-room" });
  await settle(300);
  const fPlain = sA2.frames.find((x) => x.text === "no-room");
  check("ROOMS-KOMPAT: normal delivery stays (queued:false, one delivered, no room-field)",
    plain.data.ok === true && plain.data.queued === false && Array.isArray(plain.data.delivered) && plain.data.delivered.length === 1 && !!fPlain && !("room" in fPlain) && !("targets" in fPlain));
  await sA2.close();
  await settle(200);
}

// ─── Unit: Skills in Agent-Defs (resolveSkillPath, additive) ───────────────
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mux-skills-"));
  const defDir = path.join(dir, "defs");
  const cwd = path.join(dir, "cwd");
  // Fixture trees: <defDir>/skills/web-research, <defDir>/../shared/pdf-tools,
  // <cwd>/.pi/skills/fallback-skill, plus an ABSOLUTE dir outside both.
  const mk = (p) => { fs.mkdirSync(p, { recursive: true }); };
  mk(path.join(defDir, "skills", "web-research"));
  mk(path.join(dir, "shared", "pdf-tools"));
  mk(path.join(cwd, ".pi", "skills", "fallback-skill"));
  const absDir = fs.mkdtempSync(path.join(os.tmpdir(), "mux-skills-abs-"));
  const defFile = path.join(defDir, "agent.yaml");

  // 1. Parse: the skills: list like tools:/rooms:.
  const defS = parseAgentDef(["Name: sk", "skills:", "  - web-research", "  - ../shared/pdf-tools"].join("\n"));
  check("SKILLS: parse reads skills:-Liste", Array.isArray(defS.skills) && defS.skills.length === 2 && defS.skills[0] === "web-research");
  check("SKILLS: Empty-Check erkennt skills-only Def", loadAgentDef(writeTempFile(defFile, "skills:\n  - x\n")) !== null);

  // 2. resolveSkillPath — all four paths:
  check("SKILLS: absolut → unchanged", resolveSkillPath(defFile, cwd, absDir) === absDir);
  check("SKILLS: name → <def-dir>/skills/<name>", resolveSkillPath(defFile, cwd, "web-research") === path.join(defDir, "skills", "web-research"));
  check("SKILLS: relativer Pfad → relativ to the def-dir", resolveSkillPath(defFile, cwd, "../shared/pdf-tools") === path.join(dir, "shared", "pdf-tools"));
  check("SKILLS: .pi/skills-Fallback (basename)", resolveSkillPath(defFile, cwd, "fallback-skill") === path.join(cwd, ".pi", "skills", "fallback-skill"));
  check("SKILLS: fehlend → weggelassen (null, no Throw)", resolveSkillPath(defFile, cwd, "missing-name") === null && resolveSkillPath(defFile, cwd, "") === null);

  // 3. resources_discover semantics (handler logic mirrored, since index.ts
  //    is not importable by pi): only skillPaths if skills are set, never throw.
  const discover = (def, source) => {
    try {
      if (!def?.skills?.length || !source) return { skillPaths: [] };
      return { skillPaths: def.skills.map((s) => resolveSkillPath(source, cwd, s)).filter(Boolean) };
    } catch { return { skillPaths: [] }; }
  };
  check("SKILLS: discover without skills → empty", discover({ name: "x" }, null).skillPaths.length === 0);
  check("SKILLS: discover liefert matched paths",
    discover(defS, defFile).skillPaths.length === 2 && discover(defS, defFile).skillPaths[0] === path.join(defDir, "skills", "web-research"));
  check("SKILLS: discover never throws (kaputte source → all References fehlen)", discover(defS, "/nonexistent-x/agent.yaml").skillPaths.length === 0);
}

// helper: temp def file for parse checks (skills-only must count as content)
function writeTempFile(p, content) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, content); return p; }

// ─── Unit: Prompts (Templates) in Agent-Defs (resolvePromptPath, additive) ──
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mux-prompts-"));
  const defDir = path.join(dir, "defs");
  const cwd = path.join(dir, "cwd");
  const mk = (p) => { fs.mkdirSync(p, { recursive: true }); };
  mk(path.join(defDir, "prompts", "review"));
  mk(path.join(defDir, "skills", "web-research")); // for the skillPaths-UNAFFECTED-Check
  mk(path.join(dir, "shared", "lint"));
  mk(path.join(cwd, ".pi", "prompts", "fallback-prompt"));
  const absDir = fs.mkdtempSync(path.join(os.tmpdir(), "mux-prompts-abs-"));
  const defFile = path.join(defDir, "agent.yaml");

  // 1. Parse: the prompts: list like skills:/tools:.
  const defP = parseAgentDef(["Name: pr", "prompts:", "  - review", "  - ../shared/lint"].join("\n"));
  check("PROMPTS: parse reads prompts:-Liste", Array.isArray(defP.prompts) && defP.prompts.length === 2 && defP.prompts[0] === "review");
  check("PROMPTS: Empty-Check erkennt prompts-only Def", loadAgentDef(writeTempFile(defFile, "prompts:\n  - x\n")) !== null);

  // 2. resolvePromptPath — all paths + fehlend:
  check("PROMPTS: absolut → unchanged", resolvePromptPath(defFile, cwd, absDir) === absDir);
  check("PROMPTS: name → <def-dir>/prompts/<name>", resolvePromptPath(defFile, cwd, "review") === path.join(defDir, "prompts", "review"));
  check("PROMPTS: relativer Pfad → relativ to the def-dir", resolvePromptPath(defFile, cwd, "../shared/lint") === path.join(dir, "shared", "lint"));
  check("PROMPTS: .pi/prompts-Fallback (basename)", resolvePromptPath(defFile, cwd, "fallback-prompt") === path.join(cwd, ".pi", "prompts", "fallback-prompt"));
  check("PROMPTS: fehlend → weggelassen (null, no Throw)", resolvePromptPath(defFile, cwd, "missing-name") === null && resolvePromptPath(defFile, cwd, "") === null);

  // 3. discover semantics (handler logic mirrored as in the SKILLS check):
  //    promptPaths only if prompts set; skillPaths UNAFFECTED; never werfen.
  const discover = (def, source) => {
    try {
      if (!def) return { skillPaths: [], promptPaths: [] };
      return {
        skillPaths: (def.skills?.length && source) ? def.skills.map((s) => resolveSkillPath(source, cwd, s)).filter(Boolean) : [],
        promptPaths: (def.prompts?.length && source) ? def.prompts.map((p) => resolvePromptPath(source, cwd, p)).filter(Boolean) : [],
      };
    } catch { return { skillPaths: [], promptPaths: [] }; }
  };
  check("PROMPTS: discover without prompts → promptPaths empty, skillPaths unchanged",
    discover({ skills: ["web-research"] }, defFile).promptPaths.length === 0);
  const both = discover({ skills: ["web-research"], prompts: ["review"] }, defFile);
  check("PROMPTS: discover liefert both Arrays nebeneinander",
    both.skillPaths.length === 1 && both.skillPaths[0] === path.join(defDir, "skills", "web-research")
    && both.promptPaths.length === 1 && both.promptPaths[0] === path.join(defDir, "prompts", "review"));
  check("PROMPTS: discover never throws (kaputte source → both empty)",
    discover(defP, "/nonexistent-x/agent.yaml").promptPaths.length === 0);
}

// ─── Unit: MCP in Agent-Defs (resolveMcpConfigs, companion .mux/mcp.yaml) ────
{
  // 1. Parse: the mcp: list like skills:/tools:.
  const defM = parseAgentDef(["Name: mc", "mcp:", "  - jira", "  - filesystem"].join("\n"));
  check("MCP: parse reads mcp:-Liste", Array.isArray(defM.mcp) && defM.mcp.length === 2 && defM.mcp[0] === "jira");
  const dirM = fs.mkdtempSync(path.join(os.tmpdir(), "mux-mcp-"));
  check("MCP: Empty-Check erkennt mcp-only Def", loadAgentDef(writeTempFile(path.join(dirM, "d.yaml"), "mcp:\n  - x\n")) !== null);

  // 2. resolveMcpConfigs (now uses parseMcpYaml) — found / missing / invalid / only-named.
  const yamlCfg = [
    "mcpServers:",
    "  jira:",
    "    url: https://mcp.example.com/jira",
    "  filesystem:",
    "    command: npx",
    "    args:",
    "      - -y",
    "      - srv",
    "  unrelated:",
    "    command: nope",
  ].join("\n");
  const got = resolveMcpConfigs(yamlCfg, ["jira", "filesystem"]);
  check("MCP: gefundenen names → config (from YAML)", got.jira?.url === "https://mcp.example.com/jira" && got.filesystem?.command === "npx"
    && Array.isArray(got.filesystem.args) && got.filesystem.args[0] === "-y");
  check("MCP: only named Names (unrelated stays outside)", !("unrelated" in got) && Object.keys(got).length === 2);
  const missing = resolveMcpConfigs(yamlCfg, ["missing-name", ""]);
  check("MCP: fehlender name/empty → skipped, no entry", Object.keys(missing).length === 0);
  check("MCP: invalid YAML → empty, no Throw", Object.keys(resolveMcpConfigs("mcpServers: [", ["jira"])).length === 0);
  check("MCP: fehlende file (leerer Text) → empty, no Throw", Object.keys(resolveMcpConfigs("", ["jira"])).length === 0);
  check("MCP: mcpServers missing/not-Objekt → empty", Object.keys(resolveMcpConfigs("command: npx\n", ["jira"])).length === 0);
}

// ─── Unit: parseMcpYaml (focused YAML parser — the risky part, tested thoroughly) ─
{
  // 1. example-Config from the Spec → korrekter Baum.
  const example = [
    "mcpServers:",
    "  jira:",
    "    url: https://mcp.example.com/jira",
    "    headers:",
    "      Authorization: Bearer token",
    "  filesystem:",
    "    command: npx",
    "    args:",
    "      - -y",
    "      - \"@modelcontextprotocol/server-filesystem\"",
    "      - .",
    "    env:",
    "      HOME: /tmp",
  ].join("\n");
  const doc = parseMcpYaml(example);
  const j = doc.mcpServers?.jira;
  const f = doc.mcpServers?.filesystem;
  check("YAML: example-Baum korrekt (nested url/headers/args/env)",
    j?.url === "https://mcp.example.com/jira"
    && j?.headers?.Authorization === "Bearer token"
    && f?.command === "npx"
    && Array.isArray(f?.args) && f.args.length === 3 && f.args[2] === "."
    && f?.env?.HOME === "/tmp", JSON.stringify(doc));
  check("YAML: Quote abgeschliffen (args[1])", f?.args?.[1] === "@modelcontextprotocol/server-filesystem");

  // 2. Kommentare + Leerzeilen ignoriert (so with Indent).
  const commented = [
    "# Kopfkommentar",
    "mcpServers:",
    "  # Ein server folgt",
    "",
    "  jira:",
    "    url: https://x.example/x   # after-value kommentarzeile NOT supportet → stays im value?",
    "",
    "    command: npx",
  ].join("\n");
  const cdoc = parseMcpYaml(commented);
  check("YAML: Full-Line-Kommentare/Leerzeilen ignoriert",
    cdoc.mcpServers?.jira?.url?.startsWith("https://x.example/x") === true && cdoc.mcpServers?.jira?.command === "npx",
    JSON.stringify(cdoc));

  // 3. URL with "://" → only ERSTER ": " trennt.
  const urlDoc = parseMcpYaml("mcpServers:\n  s:\n    url: https://mcp.example.com:8443/path?a=1\n");
  check("YAML: URL with :// stays intakt", urlDoc.mcpServers?.s?.url === "https://mcp.example.com:8443/path?a=1", JSON.stringify(urlDoc));

  // 4. Quotes abgeschliffen; bool/number-Koercion.
  const coerced = parseMcpYaml("mcpServers:\n  s:\n    a: \"quoted\"\n    b: 'single'\n    t: true\n    f: false\n    n: 42\n    fl: 3.5\n    plain: hallo\n");
  const cs = coerced.mcpServers?.s;
  check("YAML: quotes + bool/number-Koercion",
    cs?.a === "quoted" && cs?.b === "single" && cs?.t === true && cs?.f === false && cs?.n === 42 && cs?.fl === 3.5 && cs?.plain === "hallo",
    JSON.stringify(coerced));

  // 5. never throw: broken/weird inputs → best effort / empty.
  const noThrow = [
    parseMcpYaml("mcpServers: ["),
    parseMcpYaml("\ttab: ja"),
    parseMcpYaml(""),
    parseMcpYaml("kompletter Mist\n!!! ###"),
    parseMcpYaml("mcpServers: no-map"),
    parseMcpYaml(null),
  ];
  check("YAML: never throws (kaputt/tab/empty/null → valid Objekt)",
    noThrow.every((d) => d && typeof d === "object" && d.mcpServers && typeof d.mcpServers === "object"));

// 6. A list may sit at key level (YAML convention) and in map form?
  const listAtKey = parseMcpYaml("mcpServers:\n  s:\n    args:\n    - a\n    - b\n");
  check("YAML: Block-Liste on Key-level (args with s)", Array.isArray(listAtKey.mcpServers?.s?.args) && listAtKey.mcpServers.s.args[1] === "b",
    JSON.stringify(listAtKey));
}

// ─── Unit: telegram_send (Registrierungs-Gate + Send-Struktur) ────────────────
{
  // Minimaler TypeBox-Stub for the Registrierungs-Anatomy (telegram.ts
  // nutzt Type?.Object / Type.String — no echtes typebox needed).
  const TypeStub = { Object: (o) => o, String: (o) => ({ type: "string", ...o }) };
  const mkPi = () => { const tools = {}; return { tools, registerTool: (t) => { tools[t.name] = t; } }; };
  const T = "SECRETTOKEN42";
  // This block tests the LEGACY send path (TELEGRAM_CHAT_ID without Claim):
  // Group-Mode (Default) would be fail-closed here — deliberately off.
  const savedEnv = { token: process.env.TELEGRAM_BOT_TOKEN, chat: process.env.TELEGRAM_CHAT_ID, group: process.env.TELEGRAM_GROUP_MODE };
  process.env.TELEGRAM_GROUP_MODE = "0";

  // 1. Without Token/Chat-ID → Tool is NOT registriert (graceful).
  delete process.env.TELEGRAM_BOT_TOKEN;
  delete process.env.TELEGRAM_CHAT_ID;
  const piNoCfg = mkPi();
  registerTelegramTools(piNoCfg, TypeStub);
  check("TELEGRAM: without Token/Chat-ID → not registriert", !piNoCfg.tools.telegram_send);

  // 2. Token only (no chat id) → registered NOW (First-Chat-Fix):
  //    Pairing funktioniert without target-Chat; send/invite melden erst with the Call.
  process.env.TELEGRAM_BOT_TOKEN = T;
  const piHalfCfg = mkPi();
  registerTelegramTools(piHalfCfg, TypeStub);
  check("TELEGRAM: only Token → registriert (First-Chat-Fix)", !!piHalfCfg.tools.telegram_send && !!piHalfCfg.tools.telegram_pairing_start);

  // 3. both set → registriert (the schema has a text parameter).
  process.env.TELEGRAM_CHAT_ID = "-100123";
  const piCfg = mkPi();
  registerTelegramTools(piCfg, TypeStub);
  check("TELEGRAM: with Token+Chat-ID → registriert (Schema text)",
    !!piCfg.tools.telegram_send && piCfg.tools.telegram_send.parameters?.text?.type === "string");

  // 4. sendTelegramMessage — Call-Form (fetch gemockt): URL + Body + Timeout.
  const realFetch = globalThis.fetch;
  let seenUrl = "";
  let seenBody = "";
  let seenTimeoutMs = 0;
  globalThis.fetch = async (url, opts) => {
    seenUrl = String(url);
    seenBody = String(opts?.body ?? "");
    try { seenTimeoutMs = opts?.signal ? Number(opts.signal.__timeout ?? 0) : 0; } catch { seenTimeoutMs = 0; }
    return { ok: true, json: async () => ({ ok: true, result: { message_id: 77 } }) };
  };
  const okRes = await sendTelegramMessage(T, "-100123", "hello world");
  const bodyObj = JSON.parse(seenBody);
  check("TELEGRAM: sendMessage-Call-Form (URL/Body)",
    seenUrl === `https://api.telegram.org/bot${T}/sendMessage`
    && bodyObj.chat_id === "-100123" && bodyObj.text === "hello world"
    && okRes?.ok === true && okRes?.result?.message_id === 77);
  seenTimeoutMs = 0;

  // 5. API-error → {ok:false} with description; Token NOT im Fehlerstring.
  globalThis.fetch = async () => ({ ok: false, status: 401, json: async () => ({ ok: false, description: "Unauthorized" }) });
  const errRes = await sendTelegramMessage(T, "-100123", "x");
  check("TELEGRAM: API-error → ok:false + description, no Token-Leak",
    errRes?.ok === false && /401/.test(errRes.error) && /Unauthorized/.test(errRes.error) && !errRes.error.includes(T));

  // 6. Netzwerk-error with Token in the Message → redigiert.
  globalThis.fetch = async () => { throw new Error(`connect ECONNREFUSED https://api.telegram.org/bot${T}/x`); };
  const netRes = await sendTelegramMessage(T, "-100123", "x");
  check("TELEGRAM: error-Message redigiert Token", netRes?.ok === false && !String(netRes.error).includes(T) && /\[redacted\]/.test(netRes.error));

  // 7. execute-Pfad over registriertes Tool: Erfolg → message_id in details.
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ ok: true, result: { message_id: 5 } }) });
  const okTool = await piCfg.tools.telegram_send.execute("t1", { text: "hi" });
  check("TELEGRAM: execute Erfolg → details.message_id", okTool.details?.ok === true && okTool.details?.message_id === 5);
  // 8. execute-Pfad error → Fehlermeldung im content, no Token.
  globalThis.fetch = async () => ({ ok: false, status: 500, json: async () => ({ ok: false, description: "boom" }) });
  const errTool = await piCfg.tools.telegram_send.execute("t2", { text: "hi" });
  check("TELEGRAM: execute error → content with message, no Token",
    /Telegram send failed/.test(errTool.content[0].text) && /boom/.test(errTool.content[0].text) && !errTool.content[0].text.includes(T));

  // Restore
  globalThis.fetch = realFetch;
  if (savedEnv.token === undefined) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = savedEnv.token;
  if (savedEnv.chat === undefined) delete process.env.TELEGRAM_CHAT_ID; else process.env.TELEGRAM_CHAT_ID = savedEnv.chat;
  if (savedEnv.group === undefined) delete process.env.TELEGRAM_GROUP_MODE; else process.env.TELEGRAM_GROUP_MODE = savedEnv.group;
}

// ─── Unit: Kontextauslastung (Spec Phase 1 — Publishing + list_agents-Anzeige) ─
// Seam-Tests: readContextUsage (Stub-ctx) + statusUpsert/usage-field +
// list_agents-Display over registerTalk. index.ts selbst is not standalone
// importierbar (pi/typebox) — the Verdrahtung is there zeilenweise gespiegelt.
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mux-usage-"));
  const now = new Date();
  const freshUsage = { tokens: 44564, contextWindow: 524288, percent: 8.5, at: now.toISOString() };

  // 1. Publishing with Stub-ctx: usage additiv, busy/since stay korrekt.
  const ctxOk = { getContextUsage: () => ({ tokens: 44564, contextWindow: 524288, percent: 8.5 }) };
  const meta = readContextUsage(ctxOk, now);
  statusUpsert(dir, "self", { uuid: "u-self", pid: 1, state: "busy", since: "t-busy" });
  if (meta) statusUpsert(dir, "self", { usage: meta });
  const selfSt = statusRead(dir).self;
  check("USAGE: publishing adds usage, busy/since stay", selfSt?.state === "busy" && selfSt?.since === "t-busy" && selfSt?.usage?.tokens === 44564 && selfSt?.usage?.contextWindow === 524288);

  // 2. readContextUsage null (unklar/wertlos/wirft) ⇒ NO Patch written.
  statusUpsert(dir, "self2", { uuid: "u2", pid: 2, state: "idle", since: "t0" });
  const before2 = JSON.stringify(statusRead(dir).self2);
  const badCtxs = [null, undefined, {}, { getContextUsage: () => null }, { getContextUsage: () => { throw new Error("boom"); } }, { getContextUsage: () => ({ tokens: 5 }) }]; // letztes: no contextWindow ⇒ null
  for (const bad of badCtxs) { const m = readContextUsage(bad); if (m) statusUpsert(dir, "self2", { usage: m }); }
  check("USAGE: null/throw/kein-Fenster ⇒ no kaputter Patch", JSON.stringify(statusRead(dir).self2) === before2);

  // 3. Format-Helper (Anzeige-String for list_agents).
  check("USAGE: formatContextUsage → '8.5% · 44.5k/524k tokens'", formatContextUsage(freshUsage) === "8.5% · 44.5k/524k tokens");
  check("USAGE: formatContextUsage empty with tokens+percent null (after compaction)", formatContextUsage({ tokens: null, contextWindow: 524288, percent: null, at: now.toISOString() }) === "");

  // 4. list_agents-Display: fresh Peer bekommt [ctx …], stale/fehlend/empty gone.
  statusUpsert(dir, "alpha", { uuid: "ua", pid: 11, space: "sp-x", startedAt: "t0", state: "busy", since: "t1", usage: freshUsage });
  statusUpsert(dir, "beta", { uuid: "ub", pid: 12, space: "sp-x", startedAt: "t0", state: "idle", since: "t0", usage: { ...freshUsage, at: new Date(now.getTime() - 20 * 60 * 1000).toISOString() } }); // >15 min ⇒ stale
  statusUpsert(dir, "gamma", { uuid: "ug", pid: 13, space: "sp-x", startedAt: "t0", state: "idle", since: "t0" }); // old Format: no usage-field
  statusUpsert(dir, "delta", { uuid: "ud", pid: 14, space: "sp-x", startedAt: "t0", state: "idle", since: "t0", usage: { tokens: null, contextWindow: 524288, percent: null, at: now.toISOString() } }); // empty ⇒ gone
  const iso = (min) => new Date(now.getTime() - min * 60 * 1000).toISOString();
  statusUpsert(dir, "epsilon", { uuid: "ue", pid: 16, space: "sp-x", startedAt: "t0", state: "idle", since: iso(60), usage: { tokens: 1200, contextWindow: 524288, percent: 0.2, at: iso(60) } }); // very old ⇒ last known value + stale
  statusUpsert(dir, "zeta", { uuid: "uz", pid: 17, space: "sp-x", startedAt: "t0", state: "idle", since: iso(60), usage: { tokens: 10, contextWindow: 0, percent: null, at: iso(1) } }); // invalid (no Fenster) ⇒ gone

  const TypeStub = { Object: (o) => o, String: (o) => ({ type: "string", ...o }), Boolean: (o) => ({ type: "boolean", ...o }), Optional: (t, o) => ({ ...t, optional: true }), Array: (t, o) => ({ type: "array", ...o }) };
  const tools = {};
  const piStub = { registerTool: (t) => { tools[t.name] = t; }, registerCommand: () => {} };
  const selfS = { uuid: "u-self", name: "self", pid: process.pid, cwd: dir, startedAt: now.toISOString(), space: "sp-x" };
  registerTalk(piStub, () => selfS, TypeStub);

  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ json: async () => ({ sessions: [
    { uuid: "u-self", name: "self", pid: process.pid, space: "sp-x" }, // selbst → ausgeschlossen
    { uuid: "ua", name: "alpha", pid: 11, space: "sp-x" },
    { uuid: "ub", name: "beta", pid: 12, space: "sp-x" },
    { uuid: "ug", name: "gamma", pid: 13, space: "sp-x" },
    { uuid: "ud", name: "delta", pid: 14, space: "sp-x" },
    { uuid: "ue", name: "epsilon", pid: 16, space: "sp-x" },
    { uuid: "uz", name: "zeta", pid: 17, space: "sp-x" },
    { uuid: "uo", name: "outsider", pid: 15, space: "sp-other" }, // fremder Space → gefiltert
  ] }) });
  let res;
  try { res = await tools.list_agents.execute("t1", {}); } finally { globalThis.fetch = realFetch; }
  const out = res.content[0].text;
  const lineOf = (name) => out.split("\n").find((l) => l.startsWith(`- ${name} `)) ?? "";
  check("USAGE: fresh Peer → [ctx 8.5% · 44.5k/524k tokens]", lineOf("alpha").includes("[ctx 8.5% · 44.5k/524k tokens]"));
  check("USAGE: busy/since stays with the frischen Peer kept", /\[busy since /.test(lineOf("alpha")));
  check("USAGE: stale (>15 min) → last known value WITH · stale", lineOf("beta").includes("[ctx 8.5% · 44.5k/524k tokens · stale]"));
  check("USAGE: fehlendes usage-field (alter Peer) → line without [ctx]", lineOf("gamma").includes("gamma") && !lineOf("gamma").includes("[ctx"));
  check("USAGE: empty values (tokens/percent null) → weggelassen", lineOf("delta").includes("delta") && !lineOf("delta").includes("[ctx"));
  check("USAGE: invalid (contextWindow 0) → weggelassen", lineOf("zeta").includes("zeta") && !lineOf("zeta").includes("[ctx"));
  check("USAGE: very alter value → last known value · stale",
    lineOf("epsilon").includes("[ctx 0.2% · 1.2k/524k tokens · stale]"));
  // No NaN/undefined-garbage values in IRGENDEINER ctx-Anzeige (age() nutzt eigene
  // Fixtures-Timestamps and is here not Gegenstand).
  const ctxParts = out.match(/\[ctx [^\]]*\]/g) ?? [];
  check("USAGE: ctx-Anzeigen present and NaN-/undefined-frei",
    ctxParts.length === 3 && ctxParts.every((p) => !/NaN|undefined|null/.test(p)));
  check("USAGE: fremder Space not gelistet", !out.includes("outsider"));
  check("USAGE: Tool-Beschreibung mentions ctx-Anzeige", /\[ctx /.test(String(tools.list_agents.description)));
}

console.log(failures === 0 ? "\nALL TESTS PASSED" : `\n${failures} TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);