// Standalone tests for workspace-group onboarding (src/telegram/group.ts):
// token lifecycle, reuse/pending/lock, confirm gates (pending/chatId/Space/
// admin), legacy binding deactivation, health-only semantics. fetch is mocked —
// no real tokens, no network. Start: `node test/test-telegram-groups.mjs`.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { computeSpaceId } from "../src/message/session.ts";
import { noteChatHealth, readRegistry, registerPairToken, resolveChat, claimChat, lookupStartToken, tokenIndexHash, readChatHealth, registerStartToken, removeStartToken } from "../src/telegram/registry.ts";
import { createPairing, readWorkspacePairing, confirmPairing, consumePairing, readPairingState, markPairingProposed } from "../src/telegram/shared.ts";
import {
  createGroupStart, peekGroupStart, consumeGroupStart, markGroupProposed, readGroupStartState,
  readGroupBinding, confirmGroupBinding, ensureGroupStart, groupOnboardingState, legacyStatus,
  checkGroupMembership, GROUP_START_ADMIN_PARAMS, startTokenHashRef, syncWorkspaceClaims,
  readDisabledChats, disabledChatReason, disabledChatsFile, unbindGroup, addDisabledChat,
} from "../src/telegram/group.ts";

let failures = 0;
const check = (name, cond, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? ` — ${extra}` : ""}`);
  if (!cond) failures++;
};
const mk = (tag = "grp") => fs.mkdtempSync(path.join(os.tmpdir(), `mux-${tag}-`));
const realFetch = globalThis.fetch;
const tgFetch = (handler) => async (url) => {
  const u = String(url);
  if (u.includes("/getMe")) return { ok: true, json: async () => ({ ok: true, result: { id: 555, username: "muxbot" } }) };
  return { ok: true, json: async () => ({ ok: true, result: handler(u) }) };
};

// ─── 1. Token-Lifecycle ───────────────────────────────────────────────────────
{
  const cwd = mk();
  const st = createGroupStart(cwd);
  check("START: Token erzeugt (16 hex) + Datei", /^[0-9a-f]{16}$/.test(st.token) && fs.existsSync(path.join(cwd, ".mux", "telegram-startgroup.json")));
  check("START: peek gültig", peekGroupStart(cwd, st.token) === true);
  check("START: peek falscher/leerer Token", peekGroupStart(cwd, "ffff") === false && peekGroupStart(cwd, "") === false);
  check("START: consume einmal", consumeGroupStart(cwd, st.token) === true && consumeGroupStart(cwd, st.token) === false);
  check("START: nach consume nicht mehr peek-bar", peekGroupStart(cwd, st.token) === false);
  check("START: markProposed erst nach consume", (() => {
    const c = mk(); createGroupStart(c);
    return markGroupProposed(c, "-100") === false; // nicht consumiert
  })());
  check("START: markProposed nach consume + pending", (() => {
    const c = mk(); const s = createGroupStart(c);
    consumeGroupStart(c, s.token);
    return markGroupProposed(c, "-100") === true && readGroupStartState(c).pending === true && readGroupStartState(c).chatId === "-100";
  })());
  check("START: abgelaufener Token nicht peek-bar", (() => {
    const c = mk();
    fs.mkdirSync(path.join(c, ".mux"), { recursive: true });
    fs.writeFileSync(path.join(c, ".mux", "telegram-startgroup.json"), JSON.stringify({ token: "aabbccddeeff0011", expiresAt: Date.now() - 1000, consumed: false }));
    return peekGroupStart(c, "aabbccddeeff0011") === false;
  })());
}

// ─── 2. ensureGroupStart: reuse / pending / lock / confirmed / token-only ─────
{
  const dir = mk(); const cwd = mk(); const space = computeSpaceId(cwd);
  const getUsername = async () => "muxbot";
  const r1 = await ensureGroupStart(cwd, { dir, getUsername, now: () => Date.now() });
  check("ENSURE: frischer Workspace → Link mit startgroup+admin", r1.status === "link" && r1.link === `https://t.me/muxbot?startgroup=${r1.token}&admin=${GROUP_START_ADMIN_PARAMS}`, r1.link);
  check("ENSURE: Token-Hash im Registry (Roh-Token nicht global)", !!lookupStartToken(r1.token, dir) && !fs.readFileSync(path.join(dir, "registry.json"), "utf8").includes(r1.token));
  const r2 = await ensureGroupStart(cwd, { dir, getUsername, now: () => Date.now() });
  check("ENSURE: offener Token wird wiederverwendet (kein Ersatz pro Start)", r2.token === r1.token && r2.status === "link");
  // Pending schlägt nie einen neuen Link vor.
  consumeGroupStart(cwd, r1.token); markGroupProposed(cwd, "-4242");
  const r3 = await ensureGroupStart(cwd, { dir, getUsername, now: () => Date.now() });
  check("ENSURE: pending → status pending, kein neuer Token", r3.status === "pending" && r3.chatId === "-4242" && r3.token === r1.token);
  // Abgelaufen → neu.
  const cwd2 = mk();
  fs.mkdirSync(path.join(cwd2, ".mux"), { recursive: true });
  fs.writeFileSync(path.join(cwd2, ".mux", "telegram-startgroup.json"), JSON.stringify({ token: "0123456789abcdef", expiresAt: Date.now() - 1, consumed: false }));
  const r4 = await ensureGroupStart(cwd2, { dir, getUsername, now: () => Date.now() });
  check("ENSURE: abgelaufen → neuer Token", r4.status === "link" && r4.token !== "0123456789abcdef");
  // Bestätigte Bindung → nichts zu tun.
  const cwd3 = mk(); const space3 = computeSpaceId(cwd3);
  fs.mkdirSync(path.join(cwd3, ".mux"), { recursive: true });
  fs.writeFileSync(path.join(cwd3, ".mux", "telegram-group.json"), JSON.stringify({ space: space3, chatId: "-777", kind: "group", confirmedAt: new Date().toISOString() }));
  check("ENSURE: bestätigte Bindung → confirmed", (await ensureGroupStart(cwd3, { dir, getUsername })).status === "confirmed");
  // Lock gehalten → skip.
  const cwd4 = mk();
  fs.mkdirSync(path.join(cwd4, ".mux"), { recursive: true });
  fs.writeFileSync(path.join(cwd4, ".mux", "telegram-startgroup.lock"), JSON.stringify({ pid: 999999, ts: Date.now() }));
  check("ENSURE: fremder lebender Lock → skip", (await ensureGroupStart(cwd4, { dir, getUsername, alive: () => true })).status === "skip");
  // getMe nicht erreichbar → token-only.
  check("ENSURE: kein Username → token-only", (await ensureGroupStart(mk(), { dir, getUsername: async () => null })).status === "token-only");
  check("ENSURE: space-validiert (fremde Bindung ignorieren)", (() => {
    const c = mk();
    fs.mkdirSync(path.join(c, ".mux"), { recursive: true });
    fs.writeFileSync(path.join(c, ".mux", "telegram-group.json"), JSON.stringify({ space: "sp-fremd", chatId: "-1", kind: "group", confirmedAt: "t" }));
    return readGroupBinding(c, space) === null && readGroupBinding(c) === null;
  })());
  check("START: startTokenHashRef zeigt nur den Hash", startTokenHashRef(cwd) === tokenIndexHash(r1.token));
}

// ─── 3. Confirm-Gates ─────────────────────────────────────────────────────────
{
  const dir = mk(); const cwd = mk(); const space = computeSpaceId(cwd);
  const adminYes = async () => ({ ok: true, member: true });
  const s = createGroupStart(cwd);
  check("CONFIRM: ohne pending → ablehnen", (await confirmGroupBinding(cwd, "-1", { dir, membershipCheck: adminYes })).ok === false);
  consumeGroupStart(cwd, s.token);
  check("CONFIRM: falscher Chat → ablehnen", (await confirmGroupBinding(cwd, "-999", { dir, membershipCheck: adminYes })).ok === false);
  markGroupProposed(cwd, "-555");
  const notMember = await confirmGroupBinding(cwd, "-555", { dir, membershipCheck: async () => ({ ok: true, admin: false }) });
  check("CONFIRM: Bot kein Mitglied (left/kicked) → Fehler mit Hinweis", notMember.ok === false && /not a member/.test(notMember.error ?? ""), notMember.error);
  const brokenCheck = await confirmGroupBinding(cwd, "-555", { dir, membershipCheck: async () => ({ ok: false, member: false, error: "getMe down" }) });
  check("CONFIRM: Rechteprüfung fehlgeschlagen → Fehler", brokenCheck.ok === false && /cannot verify/.test(brokenCheck.error ?? ""));
  const okConfirm = await confirmGroupBinding(cwd, "-555", { dir, membershipCheck: adminYes });
  check("CONFIRM: Erfolg → Bindung geschrieben", okConfirm.ok === true && readGroupBinding(cwd)?.chatId === "-555" && readGroupBinding(cwd).space === space);
  check("CONFIRM: Chat im Registry geclaimt", readRegistry(dir).chats["-555"]?.kind === "group" && readRegistry(dir).chats["-555"].source === "group-binding");
  check("CONFIRM: Start-Token aus dem Index entfernt", lookupStartToken(s.token, dir) === null);
  check("CONFIRM: doppelter Confirm → ablehnen", (await confirmGroupBinding(cwd, "-555", { dir, membershipCheck: adminYes })).ok === false);
  const d2 = mk(); const c2 = mk();
  const st2 = createGroupStart(c2); consumeGroupStart(c2, st2.token); markGroupProposed(c2, "-888");
  claimChat("/other", { space: "sp-anderer", chatId: "-888", kind: "group", source: "group-binding" }, d2); // fremder Claim zuerst
  const collision = await confirmGroupBinding(c2, "-888", { dir: d2, membershipCheck: adminYes });
  check("CONFIRM: Kollision mit fremdem Workspace → deny", collision.ok === false && /claimed by another/.test(collision.error ?? ""), collision.error);
}

// ─── 4. Legacy-Bindung wird nach Confirm deaktiviert (inbound+outbound) ───────
{
  const dir = mk(); const cwd = mk(); const space = computeSpaceId(cwd);
  createPairing(cwd); // Privates Pairing bis zur Bestätigung führen ⇒ Legacy-Bindung
  const p1 = readGroupStartState(mk()); void p1;
  const { consumePairing, markPairingProposed: markPair } = await import("../src/telegram/shared.ts");
  const pstate = (await import("../src/telegram/shared.ts")).readPairingState(cwd);
  consumePairing(cwd, pstate.token); markPair(cwd, "424242");
  confirmPairing(cwd, "424242", space);
  syncWorkspaceClaims(cwd, { dir }); // Session-Start-Spiegelung: Legacy-Claim landet in der Registry
  check("LEGACY: Claim gespiegelt (privater Chat, space-validiert)", readRegistry(dir).chats["424242"]?.kind === "private" && readRegistry(dir).chats["424242"].source === "workspace-file");
  check("LEGACY: Ausgangsstatus Legacy-Bindung", readWorkspacePairing(cwd, space)?.chatId === "424242" && legacyStatus(cwd).legacyDisabled === false);
  const st = createGroupStart(cwd); consumeGroupStart(cwd, st.token); markGroupProposed(cwd, "-700");
  const res = await confirmGroupBinding(cwd, "-700", { dir, membershipCheck: async () => ({ ok: true, member: true }) });
  check("LEGACY: Confirm ok", res.ok === true);
  const status = legacyStatus(cwd);
  check("LEGACY: Gruppen-Chat ist Ziel, Legacy deaktiviert", status.groupChatId === "-700" && status.legacyChatId === "424242" && status.legacyDisabled === true);
  check("LEGACY: Registry-Claim des globalen Chats disabled", readRegistry(dir).chats["424242"]?.disabled === true && readRegistry(dir).chats["424242"].disabledReason === "superseded-by-group");
  check("LEGACY: Bindung dokumentiert disabledAt", !!readGroupBinding(cwd)?.legacyDisabled?.chatId && !!readGroupBinding(cwd).legacyDisabled.disabledAt);
  // Zwei Workspaces mit demselben globalen Chat in EINER Registry → Konflikt ⇒ deny.
  const dir3 = mk(); const wsA = mk(); const wsB = mk();
  for (const w of [wsA, wsB]) {
    createPairing(w);
    const ps = (await import("../src/telegram/shared.ts")).readPairingState(w);
    consumePairing(w, ps.token); markPair(w, "424242");
    confirmPairing(w, "424242", computeSpaceId(w));
    syncWorkspaceClaims(w, { dir: dir3 });
  }
  check("LEGACY: gleicher Chat in zwei Workspaces → ambiguous (default-deny)",
    readRegistry(dir3).chats["424242"].ambiguous === true
    && (await import("../src/telegram/registry.ts")).resolveChat("424242", dir3).reason === "ambiguous");
}

// ─── 5. checkGroupMembership (fetch gemockt) + Health-Signal-Semantik ─────────
{
  // User-Entscheid: Mitgliedschaft genügt — Admin-Rechte werden NICHT geprüft.
  for (const status of ["member", "administrator", "creator", "restricted"]) {
    globalThis.fetch = tgFetch(() => ({ status }));
    const r = await checkGroupMembership("TOK", "-100");
    check(`MEMBER: Status ${status} → Zugriff`, r.ok === true && r.member === true, JSON.stringify(r));
  }
  for (const status of ["left", "kicked"]) {
    globalThis.fetch = tgFetch(() => ({ status }));
    const r = await checkGroupMembership("TOK", "-100");
    check(`MEMBER: Status ${status} → kein Zugriff`, r.ok === true && r.member === false);
  }
  globalThis.fetch = tgFetch(() => ({ status: "" }));
  check("MEMBER: leerer Status → fail-closed", (await checkGroupMembership("TOK", "-100")).ok === false);
  globalThis.fetch = async () => ({ ok: false, status: 400, json: async () => ({ ok: false, description: "chat not found" }) });
  const bad = await checkGroupMembership("TOK", "-100");
  check("MEMBER: API-Fehler → ok:false + redigierte Meldung", bad.ok === false && !String(bad.error).includes("TOK"));
  globalThis.fetch = realFetch;
  // Kein Admin-Erfordernis mehr im Confirm: member genügt.
  const dir = mk(); const cwd = mk();
  const st = createGroupStart(cwd); consumeGroupStart(cwd, st.token); markGroupProposed(cwd, "-555");
  const okMember = await confirmGroupBinding(cwd, "-555", { dir, membershipCheck: async () => ({ ok: true, member: true }) });
  check("MEMBER: Confirm mit member-Status → ok", okMember.ok === true, okMember.error);
  // Confirm ruft KEINE Admin-Prüfung mehr (checkGroupAdmin existiert nicht).
  check("MEMBER: kein checkGroupAdmin-Export mehr", (await import("../src/telegram/group.ts")).checkGroupAdmin === undefined);
  // Health-Signal ist Mitgliedschaft (Mitglied ⇒ healthy, left ⇒ unhealthy).
  const dirH = mk();
  noteChatHealth("-100", { memberOk: false, note: "left" }, dirH);
  check("HEALTH: Signal lesbar (Routing bleibt unverändert)", readChatHealth("-100", dirH)?.memberOk === false && readRegistry(dirH).chats["-100"] === undefined);
}

// ─── 6. groupOnboardingState (QR injiziert, kein echtes qrencode nötig) ───────
{
  const dir = mk(); const cwd = mk();
  const state = await groupOnboardingState(cwd, { dir, getUsername: async () => "muxbot", qr: async () => ({ ok: true, qr: "█▀█" }) });
  check("STATE: link + QR", state.kind === "link" && /startgroup=/.test(state.link) && state.qr === "█▀█");
  const cwd2 = mk();
  fs.mkdirSync(path.join(cwd2, ".mux"), { recursive: true });
  fs.writeFileSync(path.join(cwd2, ".mux", "telegram-group.json"), JSON.stringify({ space: computeSpaceId(cwd2), chatId: "-1", kind: "group", confirmedAt: "t" }));
  check("STATE: confirmed", (await groupOnboardingState(cwd2, { dir, qr: async () => ({ ok: false, error: "x" }) })).kind === "confirmed");
  const state2 = await groupOnboardingState(mk(), { dir, getUsername: async () => null });
  check("STATE: token-only ohne Username", state2.kind === "token-only");
}

// ─── 7. Review-Fixes: Confirm-Reihenfolge, Claims, Admin fail-closed ─────────
{
  // (A1) Kollision beim Confirm ⇒ KEIN Bindungs-Artefakt, Legacy bleibt aktiv.
  const dir = mk(); const cwd = mk(); const space = computeSpaceId(cwd);
  createPairing(cwd);
  const ps = readPairingStateLocal(cwd);
  consumePairing(cwd, ps.token); markPairPair(cwd, "424242");
  confirmPairing(cwd, "424242", space);
  syncWorkspaceClaims(cwd, { dir });
  const st = createGroupStart(cwd); consumeGroupStart(cwd, st.token); markGroupProposed(cwd, "-888");
  claimChat("/other", { space: "sp-anderer", chatId: "-888", kind: "group", source: "group-binding" }, dir);
  const coll = await confirmGroupBinding(cwd, "-888", { dir, membershipCheck: async () => ({ ok: true, member: true }) });
  check("CONFIRM-FIX: Kollision → Fehler", coll.ok === false && /claimed by another/.test(coll.error ?? ""), coll.error);
  check("CONFIRM-FIX: Kollision → keine Gruppen-Bindung", readGroupBinding(cwd) === null);
  check("CONFIRM-FIX: Kollision → Legacy bleibt aktiv (kein disable)", legacyStatus(cwd).legacyDisabled === false && readRegistry(dir).chats["424242"]?.disabled !== true);
  check("CONFIRM-FIX: Kollision → Start-State bleibt pending", readGroupStartState(cwd).pending === true);

  // (A2) Session-Start nach Confirm re-enabled den deaktivierten Chat nicht.
  const dir2 = mk(); const cwd2 = mk(); const space2 = computeSpaceId(cwd2);
  createPairing(cwd2);
  const ps2 = readPairingStateLocal(cwd2); consumePairing(cwd2, ps2.token); markPairPair(cwd2, "424242");
  confirmPairing(cwd2, "424242", space2);
  syncWorkspaceClaims(cwd2, { dir: dir2 });
  const st2 = createGroupStart(cwd2); consumeGroupStart(cwd2, st2.token); markGroupProposed(cwd2, "-700");
  await confirmGroupBinding(cwd2, "-700", { dir: dir2, membershipCheck: async () => ({ ok: true, member: true }) });
  check("SYNC-FIX: nach Confirm disabled", resolveChatLocal("424242", dir2).reason === "disabled");
  syncWorkspaceClaims(cwd2, { dir: dir2 }); // mehrfach, wie bei jedem Session-Start
  syncWorkspaceClaims(cwd2, { dir: dir2 });
  check("SYNC-FIX: syncWorkspaceClaims re-enabled NICHT", resolveChatLocal("424242", dir2).reason === "disabled");
  check("SYNC-FIX: Gruppen-Claim bleibt", resolveChatLocal("-700", dir2).ok === true && resolveChatLocal("-700", dir2).space === space2);

  // (A3) Admin-Prüfung ohne Token → fail-closed.
  const dir3 = mk(); const cwd3 = mk();
  const st3 = createGroupStart(cwd3); consumeGroupStart(cwd3, st3.token); markGroupProposed(cwd3, "-555");
  const savedTok = process.env.TELEGRAM_BOT_TOKEN; delete process.env.TELEGRAM_BOT_TOKEN;
  const noTok = await confirmGroupBinding(cwd3, "-555", { dir: dir3 });
  check("ADMIN-FIX: ohne Bot-Token → fail-closed, keine Bindung", noTok.ok === false && /TELEGRAM_BOT_TOKEN/.test(noTok.error ?? "") && readGroupBinding(cwd3) === null, noTok.error);
  const brokenAdmin = await confirmGroupBinding(cwd3, "-555", { dir: dir3, token: "T", membershipCheck: async () => ({ ok: false, member: false, error: "x" }) });
  check("ADMIN-FIX: Rechteprüfung fehlgeschlagen → keine Bindung", brokenAdmin.ok === false && readGroupBinding(cwd3) === null);
  if (savedTok === undefined) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = savedTok;

  // (A3) Tokenvergleich konstant Zeit: gleiches Format, fremdes Ende → kein Treffer.
  const cwd4 = mk();
  const st4 = createGroupStart(cwd4, 60_000);
  const wrong = st4.token.slice(0, 14) + (st4.token[14] === "a" ? "b" : "a") + st4.token[15];
  check("TOKEN-FIX: peek lehnt fast-gleichen Token ab", peekGroupStart(cwd4, st4.token) === true && peekGroupStart(cwd4, wrong) === false);
  check("TOKEN-FIX: consume lehnt fast-gleichen Token ab", consumeGroupStart(cwd4, wrong) === false && consumeGroupStart(cwd4, st4.token) === true);

  // (A3) Registry-Schreibfehler ⇒ kein nicht routbarer Link.
  const dirBad = mk();
  fs.mkdirSync(path.join(dirBad, "registry.json")); // Registry-Datei ist ein Ordner ⇒ rename scheitert
  const bad = await ensureGroupStart(mk(), { dir: dirBad, getUsername: async () => "muxbot" });
  check("REGISTRY-FIX: Registry nicht schreibbar → status error, kein Link", bad.status === "error" && !bad.link, JSON.stringify(bad));
}

function readPairingStateLocal(cwd) { return readPairingState(cwd); }
function markPairPair(cwd, chat) { markPairingProposed(cwd, chat); }
function resolveChatLocal(chat, dir) { return resolveChat(chat, dir); }

// ─── 8c. Punkt 3: Rollback sichert auch den START-TOKEN-INDEX (nicht nur
//      Claims/Start-State) und den ROHEN Bindungs-Dateiinhalt. ────────────────
{
  const adminYes = async () => ({ ok: true, member: true });
  const setup = (dir) => {
    const cwd = mk();
    createPairing(cwd);
    const ps = readPairingState(cwd); consumePairing(cwd, ps.token); markPairingProposed(cwd, "424242");
    confirmPairing(cwd, "424242", computeSpaceId(cwd));
    syncWorkspaceClaims(cwd, { dir });
    const st = createGroupStart(cwd); consumeGroupStart(cwd, st.token); markGroupProposed(cwd, "-700");
    registerStartToken(st.token, cwd, computeSpaceId(cwd), 10 * 60 * 1000, dir);
    return { cwd, token: st.token };
  };
  const idx = (dir, token) => readRegistry(dir).startTokens?.[tokenIndexHash(token)] ?? null;

  // (a) removeStartToken schlägt FEHL (und entfernt trotzdem) ⇒ Index zurück.
  const d = mk(); const { cwd, token } = setup(d);
  const before = idx(d, token);
  const r = await confirmGroupBinding(cwd, "-700", { dir: d, membershipCheck: adminYes, removeStartTokenImpl: (tk, dd) => { removeStartToken(tk, dd); return false; } });
  check("TX3: token-index-Fehler → ok:false", r.ok === false, r.error);
  check("TX3: Start-Token-Index nach Rollback wiederhergestellt",
    JSON.stringify(idx(d, token)) === JSON.stringify(before) && !!idx(d, token), JSON.stringify(idx(d, token)));
  check("TX3: Bindung nicht angelegt + Start-State pending",
    readGroupBinding(cwd) === null && readGroupStartState(cwd).pending === true);

  // (b) ROHER Inhalt einer bereits vorhandenen (ungültigen) Bindungs-Datei bleibt.
  const d2 = mk(); const s2 = setup(d2);
  const bindingPath = path.join(s2.cwd, ".mux", "telegram-group.json");
  fs.writeFileSync(bindingPath, '{ "kaputt": true }\n');
  const raw = fs.readFileSync(bindingPath, "utf8");
  const r2 = await confirmGroupBinding(s2.cwd, "-700", { dir: d2, membershipCheck: adminYes, removeStartTokenImpl: () => false });
  check("TX3: alter Bindungsinhalt wird nach Rollback byte-identisch restored",
    r2.ok === false && fs.existsSync(bindingPath) && fs.readFileSync(bindingPath, "utf8") === raw, r2.error);

  // (c) Scheitert der ROLLBACK selbst, darf NICHT "unchanged" behauptet werden.
  const d3 = mk(); const s3 = setup(d3);
  const r3 = await confirmGroupBinding(s3.cwd, "-700", { dir: d3, membershipCheck: adminYes, removeStartTokenImpl: (tk, dd) => {
    fs.rmSync(path.join(dd, "registry.json")); fs.mkdirSync(path.join(dd, "registry.json")); // Registry unbeschreibbar
    return false;
  } });
  check("TX3: Rollback-Fehler → klare Meldung, kein 'unchanged'-Anspruch",
    r3.ok === false && /ROLLBACK UNVOLLSTÄNDIG/.test(r3.error ?? "") && !/unchanged/.test(r3.error ?? ""), r3.error);
}

// ─── 8. Review-Fixes 1/2/4: Registry-Fehler in der Confirm-Schreibphase ───────
{
  const adminYes = async () => ({ ok: true, member: true });
  /** Workspace mit Legacy-Bindung + offenem Gruppen-Proposal. */
  const fresh = (dir) => {
    const cwd = mk();
    createPairing(cwd);
    const ps = readPairingState(cwd); consumePairing(cwd, ps.token); markPairingProposed(cwd, "424242");
    confirmPairing(cwd, "424242", computeSpaceId(cwd));
    syncWorkspaceClaims(cwd, { dir });
    const st = createGroupStart(cwd); consumeGroupStart(cwd, st.token); markGroupProposed(cwd, "-700");
    return cwd;
  };

  // (1) Legacy-Disable-Fehler ⇒ kein ok:true, kompletter Rollback.
  const d1 = mk(); const c1 = fresh(d1);
  const r1 = await confirmGroupBinding(c1, "-700", { dir: d1, membershipCheck: adminYes, disableChatImpl: () => "failed" });
  check("TX: disable-Fehler → ok:false", r1.ok === false && /rolled back/.test(r1.error ?? ""), r1.error);
  check("TX: disable-Fehler → keine Bindung, Gruppen-Claim entfernt", readGroupBinding(c1) === null && readRegistry(d1).chats["-700"] === undefined);
  check("TX: disable-Fehler → Legacy-Claim wieder aktiv", resolveChat("424242", d1).ok === true && readRegistry(d1).chats["424242"].disabled !== true);
  check("TX: disable-Fehler → Start-State bleibt pending", readGroupStartState(c1).pending === true && readGroupStartState(c1).confirmed !== true);

  // (1) Token-Index-Fehler ⇒ ebenso Rollback.
  const d2 = mk(); const c2 = fresh(d2);
  const r2 = await confirmGroupBinding(c2, "-700", { dir: d2, membershipCheck: adminYes, removeStartTokenImpl: () => false });
  check("TX: token-index-Fehler → ok:false + Rollback", r2.ok === false && readGroupBinding(c2) === null && readGroupStartState(c2).pending === true && readRegistry(d2).chats["-700"] === undefined);

  // (2) Schreibfehler in der Bindungs-Datei ⇒ Claim + Legacy zurück.
  const d3 = mk(); const c3 = fresh(d3);
  const r3 = await confirmGroupBinding(c3, "-700", { dir: d3, membershipCheck: adminYes, onWrite: (f) => { if (f.endsWith("telegram-group.json")) throw new Error("ENOSPC"); } });
  check("TX: Schreibfehler Bindung → ok:false", r3.ok === false && /ENOSPC/.test(r3.error ?? ""), r3.error);
  check("TX: Schreibfehler Bindung → kein Gruppen-Claim zurückgeblieben", readRegistry(d3).chats["-700"] === undefined);
  check("TX: Schreibfehler Bindung → Legacy bleibt aktiv", resolveChat("424242", d3).ok === true && readRegistry(d3).chats["424242"].disabled !== true);
  check("TX: Schreibfehler Bindung → Start-State pending", readGroupStartState(c3).pending === true);

  // (2) Schreibfehler beim Legacy-Rewrite (zweiter Write) ⇒ sauber zurück.
  const d4 = mk(); const c4 = fresh(d4);
  let writes = 0;
  const r4 = await confirmGroupBinding(c4, "-700", { dir: d4, membershipCheck: adminYes, onWrite: (f) => { if (f.endsWith("telegram-group.json") && ++writes === 2) throw new Error("EIO"); } });
  check("TX: Fehler beim Legacy-Rewrite → ok:false + Rollback", r4.ok === false && readGroupBinding(c4) === null && readRegistry(d4).chats["424242"].disabled !== true);

  // (2b) Erfolgspfad mit Legacy bleibt korrekt (kein Regressionstrigger).
  const d5 = mk(); const c5 = fresh(d5);
  const okRes = await confirmGroupBinding(c5, "-700", { dir: d5, membershipCheck: adminYes });
  check("TX: Erfolg mit Legacy → Bindung + Legacy disabled", okRes.ok === true && readGroupBinding(c5)?.chatId === "-700" && resolveChat("424242", d5).reason === "disabled");

  // (4) syncWorkspaceClaims meldet Registry-Fehler als Wert (nicht nur Exception).
  const dBad = mk();
  fs.mkdirSync(path.join(dBad, "registry.json")); // Schreibzugriff unmöglich
  const cBad = mk();
  createPairing(cBad);
  const psBad = readPairingState(cBad); consumePairing(cBad, psBad.token); markPairingProposed(cBad, "424242");
  confirmPairing(cBad, "424242", computeSpaceId(cBad));
  const badSync = syncWorkspaceClaims(cBad, { dir: dBad });
  check("SYNC-ERR: Registry-Fehler → error als Rückgabewert", !!badSync.error && /claim failed/.test(badSync.error), JSON.stringify(badSync));
}

// ─── 9. Offboarding-Sperre: disabled-Tombstones überleben Registry-Rebuilds ────
{
  const OLD = "424242"; // der alte (private) Chat nach einem user-reset
  const writeTomb = (cwd, chats) => {
    fs.mkdirSync(path.join(cwd, ".mux"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".mux", "telegram-disabled-chats.json"), JSON.stringify({ chats }));
  };

  // (1) Reader/Validator: gültig, ungültige Einträge ignoriert, kaputte Datei wirft nicht.
  const cw = mk();
  check("TOMB: ohne Datei → leer (wirft nicht)", readDisabledChats(cw).length === 0);
  writeTomb(cw, [{ chatId: OLD, reason: "user-reset" }]);
  check("TOMB: gültiger Eintrag gelesen", JSON.stringify(readDisabledChats(cw)) === JSON.stringify([{ chatId: OLD, reason: "user-reset" }]));
  check("TOMB: reason fehlt → Default user-reset", (writeTomb(cw, [{ chatId: "-1" }]), readDisabledChats(cw)[0].reason === "user-reset"));
  fs.writeFileSync(path.join(cw, ".mux", "telegram-disabled-chats.json"), "{kaputt");
  check("TOMB: kaputte Datei → leer, kein Throw", readDisabledChats(cw).length === 0);
  fs.writeFileSync(path.join(cw, ".mux", "telegram-disabled-chats.json"), JSON.stringify({ chats: [{ chatId: "  " }, { chatId: "a b" }, null, "x", { chatId: 7 }, { chatId: OLD }, { chatId: OLD }] }));
  check("TOMB: ungültige Einträge ignoriert (Zahl normalisiert) + Dedup",
    JSON.stringify(readDisabledChats(cw)) === JSON.stringify([{ chatId: "7", reason: "user-reset" }, { chatId: OLD, reason: "user-reset" }]), JSON.stringify(readDisabledChats(cw)));
  check("TOMB: disabledChatReason nur für den gespiegelten Chat", disabledChatReason(cw, OLD) === "user-reset" && disabledChatReason(cw, "-1") === null);

  // (2) sync spiegelt als disabled — Registry zunächst LER, danach und mehrfach.
  const d = mk(); const cwd = mk();
  writeTomb(cwd, [{ chatId: OLD, reason: "user-reset" }]);
  check("TOMB-SYNC: Registry ist zunächst leer", Object.keys(readRegistry(d).chats).length === 0);
  const s1 = syncWorkspaceClaims(cwd, { dir: d });
  check("TOMB-SYNC: disabled-Liste gemeldet", JSON.stringify(s1.disabled) === JSON.stringify([OLD]) && !s1.error, JSON.stringify(s1));
  check("TOMB-SYNC: resolveChat → disabled mit Reason",
    resolveChat(OLD, d).reason === "disabled" && readRegistry(d).chats[OLD].disabledReason === "user-reset");
  // Registry-Rebuild (Datei weg) → erneuter sync stellt die Sperre wieder her.
  fs.rmSync(path.join(d, "registry.json"), { force: true });
  check("TOMB-SYNC: nach Rebuild ist die Registry leer", Object.keys(readRegistry(d).chats).length === 0);
  syncWorkspaceClaims(cwd, { dir: d }); syncWorkspaceClaims(cwd, { dir: d });
  check("TOMB-SYNC: wiederholte syncs halten disabled", resolveChat(OLD, d).reason === "disabled");
  // Ein anderer Workspace darf den Claim nicht still re-enablen (claimChat-Verhalten).
  claimChat("/anderer", { space: "sp-fremd", chatId: OLD, kind: "private", source: "workspace-file" }, d);
  check("TOMB-SYNC: fremder sync ohne disabled:false → bleibt disabled",
    readRegistry(d).chats[OLD].disabled === true && readRegistry(d).chats[OLD].disabledReason === "user-reset");
}

// ─── 9. unbindGroup: Offboarding ohne Legacy-Fallback ────────────────────────
{
  const dir = mk();
  // Ohne Bindung → Fehler.
  const empty = mk();
  check("UNBIND: ohne Bindung → Fehler", unbindGroup(empty, { dir }).ok === false && /no group binding/.test(unbindGroup(empty, { dir }).error ?? ""));

  // Mit Bindung: Datei weg, Claim disabled (+ Tombstone), Legacy bleibt aus.
  const cwd = mk(); const space = computeSpaceId(cwd);
  createPairing(cwd);
  const ps = readPairingState(cwd); consumePairing(cwd, ps.token); markPairingProposed(cwd, "-424242");
  confirmPairing(cwd, "-424242", space);
  syncWorkspaceClaims(cwd, { dir });
  const st = createGroupStart(cwd); consumeGroupStart(cwd, st.token); markGroupProposed(cwd, "-700");
  await confirmGroupBinding(cwd, "-700", { dir, membershipCheck: async () => ({ ok: true, member: true }) });
  check("UNBIND: Voraussetzung (Bindung + disabled Legacy)", readGroupBinding(cwd)?.chatId === "-700" && legacyStatus(cwd).legacyDisabled === true);

  const wrong = unbindGroup(cwd, { dir, chatId: "-999" });
  check("UNBIND: falscher chat_id → Fehler", wrong.ok === false && /is not the bound group/.test(wrong.error ?? ""));

  const res = unbindGroup(cwd, { dir });
  check("UNBIND: Erfolg mit chatId", res.ok === true && res.chatId === "-700", JSON.stringify(res));
  check("UNBIND: Bindungs-Datei weg", readGroupBinding(cwd) === null && !fs.existsSync(path.join(cwd, ".mux", "telegram-group.json")));
  check("UNBIND: Gruppen-Claim disabled (nicht gelöscht)", (() => { const r = resolveChat("-700", dir); return r.ok === false && r.reason === "disabled" && readRegistry(dir).chats["-700"].disabledReason === "unbound"; })());
  check("UNBIND: Tombstone für den Gruppen-Chat", disabledChatReason(cwd, "-700") === "unbound");
  check("UNBIND: Legacy-Chat bleibt deaktiviert (Tombstone + Claim)", disabledChatReason(cwd, "-424242") === "unbound-legacy" && resolveChat("-424242", dir).reason === "disabled");
  check("UNBIND: legacyStatus meldet deaktiviert", legacyStatus(cwd).legacyDisabled === true && legacyStatus(cwd).groupChatId === null);

  // Ein Session-Start (Claim-Sync) reaktiviert NICHTS.
  syncWorkspaceClaims(cwd, { dir });
  check("UNBIND: syncWorkspaceClaims reaktiviert keinen Chat", resolveChat("-700", dir).reason === "disabled" && resolveChat("-424242", dir).reason === "disabled");

  // Danach: erneutes Onboarding möglich (frischer Link), Bindung wieder herstellbar.
  const after = await ensureGroupStart(cwd, { dir, getUsername: async () => "muxbot" });
  check("UNBIND: Onboarding danach verfügbar", after.status === "link" && /startgroup=/.test(after.link ?? ""), JSON.stringify(after));
  const st2 = createGroupStart(cwd); consumeGroupStart(cwd, st2.token); markGroupProposed(cwd, "-700");
  // Der Claim ist disabled (eigener Workspace) → Re-Confirm muss ihn heben können.
  const re = await confirmGroupBinding(cwd, "-700", { dir, membershipCheck: async () => ({ ok: true, member: true }) });
  check("UNBIND: Re-Bindung möglich (eigener Workspace hebt disabled)", re.ok === true && readGroupBinding(cwd)?.chatId === "-700");

  // addDisabledChat ist idempotent/dedup.
  const cw = mk();
  addDisabledChat(cw, "-1", "a"); addDisabledChat(cw, "-1", "b"); addDisabledChat(cw, "  ", "x");
  check("UNBIND: addDisabledChat dedup + lehnt leere ids ab", JSON.stringify(readDisabledChats(cw)) === JSON.stringify([{ chatId: "-1", reason: "a" }]), JSON.stringify(readDisabledChats(cw)));
}


console.log(failures === 0 ? "\nALL GROUP TESTS PASSED" : `\n${failures} GROUP TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);