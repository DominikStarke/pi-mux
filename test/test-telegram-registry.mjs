// Standalone tests for the global workspace registry (src/telegram/registry.ts):
// chat→workspace routing, collisions (default-deny), token index (hashes only),
// central offset + explicit migration decision. No network, no real tokens.
// Start: `node test/test-telegram-registry.mjs`.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  registerWorkspace, listWorkspaces, claimChat, disableChat, resolveChat, readRegistry,
  registerStartToken, lookupStartToken, removeStartToken, registerPairToken, lookupPairToken,
  tokenIndexHash, noteChatHealth, readChatHealth,
  readCentralOffset, writeCentralOffset, readMigration, writeMigration, applyOffsetMigration,
  decideStartOffset, readLegacyOffset, registryFile, migrationFile, centralOffsetFile, OFFSET_SKIP_BACKLOG,
} from "../src/telegram/registry.ts";

let failures = 0;
const check = (name, cond, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? ` — ${extra}` : ""}`);
  if (!cond) failures++;
};
const mkDir = (tag = "reg") => fs.mkdtempSync(path.join(os.tmpdir(), `mux-${tag}-`));
const dir = mkDir();

// ─── 1. Workspaces ────────────────────────────────────────────────────────────
{
  check("WS: empty → an empty registry", Object.keys(readRegistry(dir).workspaces).length === 0);
  check("WS: register", registerWorkspace("/w/one", { space: "sp-one", routeTo: "orchestrator", tokenHash: "h1" }, dir) === true);
  registerWorkspace("/w/two", { space: "sp-two", routeTo: "boss", tokenHash: "h1" }, dir);
  check("WS: both entries present", listWorkspaces(dir).length === 2 && listWorkspaces(dir).map((w) => w.space).sort().join(",") === "sp-one,sp-two");
  check("WS: routeTo/cwd stored", readRegistry(dir).workspaces["sp-two"].routeTo === "boss" && readRegistry(dir).workspaces["sp-two"].cwd === path.resolve("/w/two"));
  check("WS: the registry file is JSON with a version", readRegistry(dir).version === 1 && fs.existsSync(registryFile(dir)));
  check("WS: a broken file → an empty registry, never throws", (() => {
    const d = mkDir(); fs.writeFileSync(registryFile(d), "{kaputt");
    return Object.keys(readRegistry(d).workspaces).length === 0 && registerWorkspace("/x", { space: "sp-x", tokenHash: "h" }, d) === true;
  })());
}

// ─── 2. chat claims: routing, collision ⇒ default-deny, deactivation ─────────
{
  const d = mkDir();
  check("CLAIM: an unknown chat → deny(unknown)", resolveChat("-100", d).ok === false && resolveChat("-100", d).reason === "unknown");
  check("CLAIM: the first claim", claimChat("/w/a", { space: "sp-a", chatId: "-100", kind: "group", source: "group-binding" }, d).ok === true);
  const r = resolveChat("-100", d);
  check("CLAIM: routes by space+cwd", r.ok === true && r.space === "sp-a" && r.cwd === path.resolve("/w/a") && r.kind === "group");
  // The same workspace again → no conflict (idempotent).
  check("CLAIM: the same Workspace again → ok", claimChat("/w/a", { space: "sp-a", chatId: "-100", kind: "group", source: "group-binding" }, d).ok === true);
  // Another workspace, the same chat → collision ⇒ ambiguous for ALL.
  const coll = claimChat("/w/b", { space: "sp-b", chatId: "-100", kind: "group", source: "group-binding" }, d);
  check("CLAIM: a foreign workspace → collision", coll.ok === false && coll.reason === "collision");
  check("CLAIM: a collision → resolve deny(ambiguous)", (() => { const x = resolveChat("-100", d); return x.ok === false && x.reason === "ambiguous"; })());
  // (independent of order): the third claim must NOT resolve the ambiguity.
  claimChat("/w/c", { space: "sp-c", chatId: "-100", kind: "private", source: "workspace-file" }, d);
  check("CLAIM: ambiguity stays (no last/first-writer)", (() => { const x = resolveChat("-100", d); return x.ok === false && x.reason === "ambiguous"; })());
  check("CLAIM: conflicts are documented", (readRegistry(d).chats["-100"].conflicts ?? []).length >= 2);

  // Deactivation only applies within the own space.
  const d2 = mkDir();
  claimChat("/w/a", { space: "sp-a", chatId: "-200", kind: "private", source: "workspace-file" }, d2);
  claimChat("/w/b", { space: "sp-b", chatId: "-200", kind: "private", source: "workspace-file" }, d2); // Kollision → deny
  check("CLAIM:disableChat in a foreign space → false", disableChat("sp-b", "-200", "x", d2) === false);
  const d3 = mkDir();
  claimChat("/w/a", { space: "sp-a", chatId: "-300", kind: "private", source: "workspace-file" }, d3);
  check("CLAIM:disableChat in the own space → true + deny(disabled)",
    disableChat("sp-a", "-300", "superseded-by-group", d3) === true
    && (() => { const x = resolveChat("-300", d3); return x.ok === false && x.reason === "disabled"; })()
    && readRegistry(d3).chats["-300"].disabledReason === "superseded-by-group");
  check("CLAIM: an empty chat → no claim", claimChat("/w/a", { space: "sp-a", chatId: "  ", kind: "group", source: "group-binding" }, d3).ok === false);
}

// ─── 3. Token-Index: only Hashes global, flow, Entfernen ─────────────────────
{
  const d = mkDir();
  const secret = "deadbeefcafebabe";
  check("TOKEN: the hash is the sha256 prefix of the tokens (no raw token in the file)", tokenIndexHash(secret).length === 64);
  check("TOKEN: register + find a startgroup token", registerStartToken(secret, "/w/a", "sp-a", 60_000, d) === true && lookupStartToken(secret, d)?.space === "sp-a");
  check("TOKEN: no raw token in the registry file", !fs.readFileSync(registryFile(d), "utf8").includes(secret));
  check("TOKEN: a foreign/wrong token → null", lookupStartToken("ffff", d) === null && lookupStartToken("", d) === null);
  check("TOKEN: removes", removeStartToken(secret, d) === true && lookupStartToken(secret, d) === null);
  check("TOKEN: pair-Index disconnected from the start-Index", (() => {
    registerPairToken(secret, "/w/a", "sp-a", 60_000, d);
    return lookupPairToken(secret, d)?.space === "sp-a" && lookupStartToken(secret, d) === null;
  })());
  check("TOKEN: expired entries are not returned", (() => {
    const d2 = mkDir();
    registerStartToken("abc", "/w/a", "sp-a", 60_000, d2);
    const doc = JSON.parse(fs.readFileSync(registryFile(d2), "utf8"));
    doc.startTokens[tokenIndexHash("abc")].expiresAt = Date.now() - 1000; // vergangen
    fs.writeFileSync(registryFile(d2), JSON.stringify(doc));
    return lookupStartToken("abc", d2) === null;
  })());
  check("TOKEN: the health signal is written/read", (() => {
    noteChatHealth("-500", { memberOk: false, note: "left" }, d);
    return readChatHealth("-500", d)?.memberOk === false && readChatHealth("-500", d).note === "left";
  })());
}

// ─── 4. central offset + migration decision ─────────────────────────────
{
  const d = mkDir();
  check("OFFSET: nothing set → null", readCentralOffset(d) === null);
  writeCentralOffset(4242, d);
  check("OFFSET: persisted centrally", readCentralOffset(d) === 4242 && fs.existsSync(centralOffsetFile(d)));
  check("OFFSET: the legacy file of a workspace is read", (() => {
    const w = mkDir(); fs.mkdirSync(path.join(w, ".mux"), { recursive: true });
    fs.writeFileSync(path.join(w, ".mux", "telegram-offset.json"), JSON.stringify({ offset: 777 }));
    return readLegacyOffset(w) === 777 && readLegacyOffset(mkDir()) === null;
  })());

  // M1: an active/identifiable legacy holder → take over its offset exactly.
  const holder = mkDir(); fs.mkdirSync(path.join(holder, ".mux"), { recursive: true });
  fs.writeFileSync(path.join(holder, ".mux", "telegram-offset.json"), JSON.stringify({ offset: 900 }));
  const dFresh = mkDir(); // without zentralen Offset → M1 applies
  const m1 = decideStartOffset({ dir: dFresh, legacyCwd: holder });
  check("M1: the legacy holder offset is taken over exactly", m1.ok === true && m1.offset === 900 && m1.source === "legacy-holder");
  check("M1/C9: an existing central offset takes precedence over the legacy holder", (() => {
    writeCentralOffset(1234, d);
    const r = decideStartOffset({ dir: d, legacyCwd: holder });
    return r.ok === true && r.offset === 1234 && r.source === "central";
  })());

  // M2: no holder, no decision → FAIL-CLOSED (no automatic max()).
  const d2 = mkDir();
  const w1 = mkDir(); fs.mkdirSync(path.join(w1, ".mux"), { recursive: true });
  fs.writeFileSync(path.join(w1, ".mux", "telegram-offset.json"), JSON.stringify({ offset: 10 }));
  const w2 = mkDir(); fs.mkdirSync(path.join(w2, ".mux"), { recursive: true });
  fs.writeFileSync(path.join(w2, ".mux", "telegram-offset.json"), JSON.stringify({ offset: 9999 }));
  const m2 = decideStartOffset({ dir: d2, workspaces: [{ cwd: w1 }, { cwd: w2 }] });
  check("M2: without a decision → fail-closed", m2.ok === false && m2.reason === "migration-required");
  check("M2: the diagnosis lists candidates (but does not choose)", JSON.stringify(m2.candidates) === JSON.stringify([{ cwd: w1, offset: 10 }, { cwd: w2, offset: 9999 }]));
  check("M2: no automatic offset is written", readCentralOffset(d2) === null && readMigration(d2) === null);

  // An explicit decision is respected (takes precedence over M1).
  check("MIG: an unknown mode is rejected", applyOffsetMigration("irgendwas", { dir: d2 }).ok === false);
  check("MIG: replay → offset 0 documented", applyOffsetMigration("replay", { dir: d2 }).ok === true && readMigration(d2).offset === 0 && readMigration(d2).mode === "explicit");
  check("MIG: a decision takes precedence over M1", decideStartOffset({ dir: d2, legacyCwd: holder }).ok === true && decideStartOffset({ dir: d2, legacyCwd: holder }).offset === 0);
  check("MIG: skip-backlog is an explicit sentinel", (() => {
    const d3 = mkDir();
    applyOffsetMigration("skip-backlog", { dir: d3 });
    const dec = decideStartOffset({ dir: d3 });
    return dec.ok === true && dec.offset === OFFSET_SKIP_BACKLOG;
  })());
  check("MIG: a manually written migration file is read", (() => {
    const d3 = mkDir(); writeMigration({ mode: "explicit", offset: 5 }, d3);
    return readMigration(d3).offset === 5 && decideStartOffset({ dir: d3 }).offset === 5;
  })());
  check("MIG: a broken migration file → ignored", (() => {
    const d3 = mkDir(); fs.writeFileSync(migrationFile(d3), "no json");
    return readMigration(d3) === null && decideStartOffset({ dir: d3 }).ok === false;
  })());
}

// ─── 5. concurrent writers: no lost entry ─────────────────────────
{
  const d = mkDir();
  const results = [];
  for (let i = 0; i < 8; i++) results.push(claimChat(`/w/${i}`, { space: `sp-${i}`, chatId: `-${1000 + i}`, kind: "group", source: "group-binding" }, d));
  check("CONC: 8 sequential claimers → all routed", results.every((r) => r.ok === true) && Object.keys(readRegistry(d).chats).length === 8);
  check("CONC: every chat shows its space", Array.from({ length: 8 }, (_, i) => resolveChat(`-${1000 + i}`, d).space === `sp-${i}`).every(Boolean));
}

console.log(failures === 0 ? "\nALL REGISTRY TESTS PASSED" : `\n${failures} REGISTRY TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);