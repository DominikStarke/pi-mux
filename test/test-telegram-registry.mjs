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
  check("WS: leer → leere Registry", Object.keys(readRegistry(dir).workspaces).length === 0);
  check("WS: registrieren", registerWorkspace("/w/one", { space: "sp-one", routeTo: "orchestrator", tokenHash: "h1" }, dir) === true);
  registerWorkspace("/w/two", { space: "sp-two", routeTo: "boss", tokenHash: "h1" }, dir);
  check("WS: beide Einträge vorhanden", listWorkspaces(dir).length === 2 && listWorkspaces(dir).map((w) => w.space).sort().join(",") === "sp-one,sp-two");
  check("WS: routeTo/cwd gespeichert", readRegistry(dir).workspaces["sp-two"].routeTo === "boss" && readRegistry(dir).workspaces["sp-two"].cwd === path.resolve("/w/two"));
  check("WS: Registry-File ist JSON mit Version", readRegistry(dir).version === 1 && fs.existsSync(registryFile(dir)));
  check("WS: kaputte Datei → leere Registry, wirft nie", (() => {
    const d = mkDir(); fs.writeFileSync(registryFile(d), "{kaputt");
    return Object.keys(readRegistry(d).workspaces).length === 0 && registerWorkspace("/x", { space: "sp-x", tokenHash: "h" }, d) === true;
  })());
}

// ─── 2. Chat-Claims: Routing, Kollision ⇒ default-deny, Deaktivierung ─────────
{
  const d = mkDir();
  check("CLAIM: unbekannter Chat → deny(unknown)", resolveChat("-100", d).ok === false && resolveChat("-100", d).reason === "unknown");
  check("CLAIM: erster Claim", claimChat("/w/a", { space: "sp-a", chatId: "-100", kind: "group", source: "group-binding" }, d).ok === true);
  const r = resolveChat("-100", d);
  check("CLAIM: routet auf space+cwd", r.ok === true && r.space === "sp-a" && r.cwd === path.resolve("/w/a") && r.kind === "group");
  // Gleicher Workspace erneut → kein Konflikt (idempotent).
  check("CLAIM: gleicher Workspace erneut → ok", claimChat("/w/a", { space: "sp-a", chatId: "-100", kind: "group", source: "group-binding" }, d).ok === true);
  // Anderer Workspace, gleicher Chat → Kollision ⇒ AMBIGUOUS für ALLE.
  const coll = claimChat("/w/b", { space: "sp-b", chatId: "-100", kind: "group", source: "group-binding" }, d);
  check("CLAIM: fremder Workspace → collision", coll.ok === false && coll.reason === "collision");
  check("CLAIM: Kollision → resolve deny(ambiguous)", (() => { const x = resolveChat("-100", d); return x.ok === false && x.reason === "ambiguous"; })());
  // Reihenfolge(unabhängig): der dritte Claim darf die Ambiguität NICHT lösen.
  claimChat("/w/c", { space: "sp-c", chatId: "-100", kind: "private", source: "workspace-file" }, d);
  check("CLAIM: Ambiguität bleibt (kein last/first-writer)", (() => { const x = resolveChat("-100", d); return x.ok === false && x.reason === "ambiguous"; })());
  check("CLAIM: Konflikte dokumentiert", (readRegistry(d).chats["-100"].conflicts ?? []).length >= 2);

  // Deaktivierung wirkt nur für den eigenen space.
  const d2 = mkDir();
  claimChat("/w/a", { space: "sp-a", chatId: "-200", kind: "private", source: "workspace-file" }, d2);
  claimChat("/w/b", { space: "sp-b", chatId: "-200", kind: "private", source: "workspace-file" }, d2); // Kollision → deny
  check("CLAIM:disableChat fremder space → false", disableChat("sp-b", "-200", "x", d2) === false);
  const d3 = mkDir();
  claimChat("/w/a", { space: "sp-a", chatId: "-300", kind: "private", source: "workspace-file" }, d3);
  check("CLAIM:disableChat eigener space → true + deny(disabled)",
    disableChat("sp-a", "-300", "superseded-by-group", d3) === true
    && (() => { const x = resolveChat("-300", d3); return x.ok === false && x.reason === "disabled"; })()
    && readRegistry(d3).chats["-300"].disabledReason === "superseded-by-group");
  check("CLAIM:leerer Chat → kein Claim", claimChat("/w/a", { space: "sp-a", chatId: "  ", kind: "group", source: "group-binding" }, d3).ok === false);
}

// ─── 3. Token-Index: nur Hashes global, Ablauf, Entfernen ─────────────────────
{
  const d = mkDir();
  const secret = "deadbeefcafebabe";
  check("TOKEN: Hash ist sha256-Präfix des Tokens (kein Roh-Token im File)", tokenIndexHash(secret).length === 64);
  check("TOKEN: startgroup registrieren + finden", registerStartToken(secret, "/w/a", "sp-a", 60_000, d) === true && lookupStartToken(secret, d)?.space === "sp-a");
  check("TOKEN: Roh-Token NICHT im Registry-File", !fs.readFileSync(registryFile(d), "utf8").includes(secret));
  check("TOKEN: fremder/falscher Token → null", lookupStartToken("ffff", d) === null && lookupStartToken("", d) === null);
  check("TOKEN: entfernen", removeStartToken(secret, d) === true && lookupStartToken(secret, d) === null);
  check("TOKEN: pair-Index getrennt vom start-Index", (() => {
    registerPairToken(secret, "/w/a", "sp-a", 60_000, d);
    return lookupPairToken(secret, d)?.space === "sp-a" && lookupStartToken(secret, d) === null;
  })());
  check("TOKEN: abgelaufene Einträge werden nicht geliefert", (() => {
    const d2 = mkDir();
    registerStartToken("abc", "/w/a", "sp-a", 60_000, d2);
    const doc = JSON.parse(fs.readFileSync(registryFile(d2), "utf8"));
    doc.startTokens[tokenIndexHash("abc")].expiresAt = Date.now() - 1000; // vergangen
    fs.writeFileSync(registryFile(d2), JSON.stringify(doc));
    return lookupStartToken("abc", d2) === null;
  })());
  check("TOKEN: Health-Signal schreiben/lesen", (() => {
    noteChatHealth("-500", { memberOk: false, note: "left" }, d);
    return readChatHealth("-500", d)?.memberOk === false && readChatHealth("-500", d).note === "left";
  })());
}

// ─── 4. Zentraler Offset + Migrationsentscheidung ─────────────────────────────
{
  const d = mkDir();
  check("OFFSET: nichts gesetzt → null", readCentralOffset(d) === null);
  writeCentralOffset(4242, d);
  check("OFFSET: zentral persistiert", readCentralOffset(d) === 4242 && fs.existsSync(centralOffsetFile(d)));
  check("OFFSET: Legacy-File eines Workspaces lesen", (() => {
    const w = mkDir(); fs.mkdirSync(path.join(w, ".mux"), { recursive: true });
    fs.writeFileSync(path.join(w, ".mux", "telegram-offset.json"), JSON.stringify({ offset: 777 }));
    return readLegacyOffset(w) === 777 && readLegacyOffset(mkDir()) === null;
  })());

  // M1: aktiver/kennbarer Legacy-Holder → dessen Offset exakt übernehmen.
  const holder = mkDir(); fs.mkdirSync(path.join(holder, ".mux"), { recursive: true });
  fs.writeFileSync(path.join(holder, ".mux", "telegram-offset.json"), JSON.stringify({ offset: 900 }));
  const dFresh = mkDir(); // ohne zentralen Offset → M1 greift
  const m1 = decideStartOffset({ dir: dFresh, legacyCwd: holder });
  check("M1: Legacy-Holder-Offset exakt übernommen", m1.ok === true && m1.offset === 900 && m1.source === "legacy-holder");
  check("M1/C9: vorhandener zentraler Offset hat Vorrang vor dem Legacy-Holder", (() => {
    writeCentralOffset(1234, d);
    const r = decideStartOffset({ dir: d, legacyCwd: holder });
    return r.ok === true && r.offset === 1234 && r.source === "central";
  })());

  // M2: kein Holder, keine Entscheidung → FAIL-CLOSED (kein automatisches max()).
  const d2 = mkDir();
  const w1 = mkDir(); fs.mkdirSync(path.join(w1, ".mux"), { recursive: true });
  fs.writeFileSync(path.join(w1, ".mux", "telegram-offset.json"), JSON.stringify({ offset: 10 }));
  const w2 = mkDir(); fs.mkdirSync(path.join(w2, ".mux"), { recursive: true });
  fs.writeFileSync(path.join(w2, ".mux", "telegram-offset.json"), JSON.stringify({ offset: 9999 }));
  const m2 = decideStartOffset({ dir: d2, workspaces: [{ cwd: w1 }, { cwd: w2 }] });
  check("M2: ohne Entscheidung → fail-closed", m2.ok === false && m2.reason === "migration-required");
  check("M2: Diagnose listet Kandidaten (aber wählt nicht)", JSON.stringify(m2.candidates) === JSON.stringify([{ cwd: w1, offset: 10 }, { cwd: w2, offset: 9999 }]));
  check("M2: kein automatischer Offset geschrieben", readCentralOffset(d2) === null && readMigration(d2) === null);

  // Explizite Entscheidung wird respektiert (Vorrang vor M1).
  check("MIG: unbekannten Modus ablehnen", applyOffsetMigration("irgendwas", { dir: d2 }).ok === false);
  check("MIG: replay → Offset 0 dokumentiert", applyOffsetMigration("replay", { dir: d2 }).ok === true && readMigration(d2).offset === 0 && readMigration(d2).mode === "explicit");
  check("MIG: Entscheidung hat Vorrang vor M1", decideStartOffset({ dir: d2, legacyCwd: holder }).ok === true && decideStartOffset({ dir: d2, legacyCwd: holder }).offset === 0);
  check("MIG: skip-backlog ist expliziter Sentinel", (() => {
    const d3 = mkDir();
    applyOffsetMigration("skip-backlog", { dir: d3 });
    const dec = decideStartOffset({ dir: d3 });
    return dec.ok === true && dec.offset === OFFSET_SKIP_BACKLOG;
  })());
  check("MIG: manuell geschriebenes Migration-File wird gelesen", (() => {
    const d3 = mkDir(); writeMigration({ mode: "explicit", offset: 5 }, d3);
    return readMigration(d3).offset === 5 && decideStartOffset({ dir: d3 }).offset === 5;
  })());
  check("MIG: kaputtes Migration-File → ignoriert", (() => {
    const d3 = mkDir(); fs.writeFileSync(migrationFile(d3), "kein json");
    return readMigration(d3) === null && decideStartOffset({ dir: d3 }).ok === false;
  })());
}

// ─── 5. Nebenläufige Writer: kein verlorener Eintrag ─────────────────────────
{
  const d = mkDir();
  const results = [];
  for (let i = 0; i < 8; i++) results.push(claimChat(`/w/${i}`, { space: `sp-${i}`, chatId: `-${1000 + i}`, kind: "group", source: "group-binding" }, d));
  check("CONC: 8 sequentielle Claimer → alle geroutet", results.every((r) => r.ok === true) && Object.keys(readRegistry(d).chats).length === 8);
  check("CONC: jeder Chat zeigt auf seinen space", Array.from({ length: 8 }, (_, i) => resolveChat(`-${1000 + i}`, d).space === `sp-${i}`).every(Boolean));
}

console.log(failures === 0 ? "\nALL REGISTRY TESTS PASSED" : `\n${failures} REGISTRY TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);