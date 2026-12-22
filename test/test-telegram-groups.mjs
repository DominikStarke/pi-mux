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
  check("START: Token creates (16 hex) + file", /^[0-9a-f]{16}$/.test(st.token) && fs.existsSync(path.join(cwd, ".mux", "telegram-startgroup.json")));
  check("START: peek valid", peekGroupStart(cwd, st.token) === true);
  check("START: peek falscher/leerer Token", peekGroupStart(cwd, "ffff") === false && peekGroupStart(cwd, "") === false);
  check("START: consume einmal", consumeGroupStart(cwd, st.token) === true && consumeGroupStart(cwd, st.token) === false);
  check("START: after consume not more peek-bar", peekGroupStart(cwd, st.token) === false);
  check("START: markProposed erst after consume", (() => {
    const c = mk(); createGroupStart(c);
    return markGroupProposed(c, "-100") === false; // not consumiert
  })());
  check("START: markProposed after consume + pending", (() => {
    const c = mk(); const s = createGroupStart(c);
    consumeGroupStart(c, s.token);
    return markGroupProposed(c, "-100") === true && readGroupStartState(c).pending === true && readGroupStartState(c).chatId === "-100";
  })());
  check("START: abgelaufener Token not peek-bar", (() => {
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
  check("ENSURE: fresh Workspace → Link with startgroup+admin", r1.status === "link" && r1.link === `https://t.me/muxbot?startgroup=${r1.token}&admin=${GROUP_START_ADMIN_PARAMS}`, r1.link);
  check("ENSURE: Token-Hash im Registry (Roh-Token not global)", !!lookupStartToken(r1.token, dir) && !fs.readFileSync(path.join(dir, "registry.json"), "utf8").includes(r1.token));
  const r2 = await ensureGroupStart(cwd, { dir, getUsername, now: () => Date.now() });
  check("ENSURE: offener Token is wiederverwendet (no Ersatz pro Start)", r2.token === r1.token && r2.status === "link");
  // a pending proposal never wins over a new link.
  consumeGroupStart(cwd, r1.token); markGroupProposed(cwd, "-4242");
  const r3 = await ensureGroupStart(cwd, { dir, getUsername, now: () => Date.now() });
  check("ENSURE: pending → status pending, no new Token", r3.status === "pending" && r3.chatId === "-4242" && r3.token === r1.token);
  // Abgelaufen → new.
  const cwd2 = mk();
  fs.mkdirSync(path.join(cwd2, ".mux"), { recursive: true });
  fs.writeFileSync(path.join(cwd2, ".mux", "telegram-startgroup.json"), JSON.stringify({ token: "0123456789abcdef", expiresAt: Date.now() - 1, consumed: false }));
  const r4 = await ensureGroupStart(cwd2, { dir, getUsername, now: () => Date.now() });
  check("ENSURE: abgelaufen → new Token", r4.status === "link" && r4.token !== "0123456789abcdef");
  // Confirmed binding → nothing to do.
  const cwd3 = mk(); const space3 = computeSpaceId(cwd3);
  fs.mkdirSync(path.join(cwd3, ".mux"), { recursive: true });
  fs.writeFileSync(path.join(cwd3, ".mux", "telegram-group.json"), JSON.stringify({ space: space3, chatId: "-777", kind: "group", confirmedAt: new Date().toISOString() }));
  check("ENSURE: confirmed binding → confirmed", (await ensureGroupStart(cwd3, { dir, getUsername })).status === "confirmed");
  // Lock gehalten → skip.
  const cwd4 = mk();
  fs.mkdirSync(path.join(cwd4, ".mux"), { recursive: true });
  fs.writeFileSync(path.join(cwd4, ".mux", "telegram-startgroup.lock"), JSON.stringify({ pid: 999999, ts: Date.now() }));
  check("ENSURE: fremder lebender Lock → skip", (await ensureGroupStart(cwd4, { dir, getUsername, alive: () => true })).status === "skip");
  // getMe not erreichbar → token-only.
  check("ENSURE: no Username → token-only", (await ensureGroupStart(mk(), { dir, getUsername: async () => null })).status === "token-only");
  check("ENSURE: space-validiert (foreign binding ignorieren)", (() => {
    const c = mk();
    fs.mkdirSync(path.join(c, ".mux"), { recursive: true });
    fs.writeFileSync(path.join(c, ".mux", "telegram-group.json"), JSON.stringify({ space: "sp-fremd", chatId: "-1", kind: "group", confirmedAt: "t" }));
    return readGroupBinding(c, space) === null && readGroupBinding(c) === null;
  })());
  check("START: startTokenHashRef shows only the hash", startTokenHashRef(cwd) === tokenIndexHash(r1.token));
}

// ─── 3. Confirm-Gates ─────────────────────────────────────────────────────────
{
  const dir = mk(); const cwd = mk(); const space = computeSpaceId(cwd);
  const adminYes = async () => ({ ok: true, member: true });
  const s = createGroupStart(cwd);
  check("CONFIRM: without pending → ablehnen", (await confirmGroupBinding(cwd, "-1", { dir, membershipCheck: adminYes })).ok === false);
  consumeGroupStart(cwd, s.token);
  check("CONFIRM: falscher Chat → ablehnen", (await confirmGroupBinding(cwd, "-999", { dir, membershipCheck: adminYes })).ok === false);
  markGroupProposed(cwd, "-555");
  const notMember = await confirmGroupBinding(cwd, "-555", { dir, membershipCheck: async () => ({ ok: true, admin: false }) });
  check("CONFIRM: Bot no member (left/kicked) → error with Hinweis", notMember.ok === false && /not a member/.test(notMember.error ?? ""), notMember.error);
  const brokenCheck = await confirmGroupBinding(cwd, "-555", { dir, membershipCheck: async () => ({ ok: false, member: false, error: "getMe down" }) });
  check("CONFIRM: rights check failed → error", brokenCheck.ok === false && /cannot verify/.test(brokenCheck.error ?? ""));
  const okConfirm = await confirmGroupBinding(cwd, "-555", { dir, membershipCheck: adminYes });
  check("CONFIRM: Erfolg → binding written", okConfirm.ok === true && readGroupBinding(cwd)?.chatId === "-555" && readGroupBinding(cwd).space === space);
  check("CONFIRM: Chat im Registry geclaimt", readRegistry(dir).chats["-555"]?.kind === "group" && readRegistry(dir).chats["-555"].source === "group-binding");
  check("CONFIRM: Start-Token from the Index removes", lookupStartToken(s.token, dir) === null);
  check("CONFIRM: doppelter Confirm → ablehnen", (await confirmGroupBinding(cwd, "-555", { dir, membershipCheck: adminYes })).ok === false);
  const d2 = mk(); const c2 = mk();
  const st2 = createGroupStart(c2); consumeGroupStart(c2, st2.token); markGroupProposed(c2, "-888");
  claimChat("/other", { space: "sp-other", chatId: "-888", kind: "group", source: "group-binding" }, d2); // a foreign claim first
  const collision = await confirmGroupBinding(c2, "-888", { dir: d2, membershipCheck: adminYes });
  check("CONFIRM: Kollision with fremdem Workspace → deny", collision.ok === false && /claimed by another/.test(collision.error ?? ""), collision.error);
}

// ─── 4. Legacy-binding is after Confirm disabled (inbound+outbound) ───────
{
  const dir = mk(); const cwd = mk(); const space = computeSpaceId(cwd);
  createPairing(cwd); // a private pairing up to the confirmation ⇒ legacy binding
  const p1 = readGroupStartState(mk()); void p1;
  const { consumePairing, markPairingProposed: markPair } = await import("../src/telegram/shared.ts");
  const pstate = (await import("../src/telegram/shared.ts")).readPairingState(cwd);
  consumePairing(cwd, pstate.token); markPair(cwd, "424242");
  confirmPairing(cwd, "424242", space);
  syncWorkspaceClaims(cwd, { dir }); // Session-Start-Spiegelung: Legacy-Claim landet in the Registry
  check("LEGACY: Claim gespiegelt (privater Chat, space-validiert)", readRegistry(dir).chats["424242"]?.kind === "private" && readRegistry(dir).chats["424242"].source === "workspace-file");
  check("LEGACY: Ausgangsstatus Legacy-binding", readWorkspacePairing(cwd, space)?.chatId === "424242" && legacyStatus(cwd).legacyDisabled === false);
  const st = createGroupStart(cwd); consumeGroupStart(cwd, st.token); markGroupProposed(cwd, "-700");
  const res = await confirmGroupBinding(cwd, "-700", { dir, membershipCheck: async () => ({ ok: true, member: true }) });
  check("LEGACY: Confirm ok", res.ok === true);
  const status = legacyStatus(cwd);
  check("LEGACY: Gruppen-Chat is target, Legacy disabled", status.groupChatId === "-700" && status.legacyChatId === "424242" && status.legacyDisabled === true);
  check("LEGACY: Registry-Claim the globalen Chats disabled", readRegistry(dir).chats["424242"]?.disabled === true && readRegistry(dir).chats["424242"].disabledReason === "superseded-by-group");
  check("LEGACY: binding dokumentiert disabledAt", !!readGroupBinding(cwd)?.legacyDisabled?.chatId && !!readGroupBinding(cwd).legacyDisabled.disabledAt);
  // Two workspaces with the same global chat in ONE registry → conflict ⇒ deny.
  const dir3 = mk(); const wsA = mk(); const wsB = mk();
  for (const w of [wsA, wsB]) {
    createPairing(w);
    const ps = (await import("../src/telegram/shared.ts")).readPairingState(w);
    consumePairing(w, ps.token); markPair(w, "424242");
    confirmPairing(w, "424242", computeSpaceId(w));
    syncWorkspaceClaims(w, { dir: dir3 });
  }
  check("LEGACY: the same Chat in two Workspaces → ambiguous (default-deny)",
    readRegistry(dir3).chats["424242"].ambiguous === true
    && (await import("../src/telegram/registry.ts")).resolveChat("424242", dir3).reason === "ambiguous");
}

// ─── 5. checkGroupMembership (fetch gemockt) + Health-Signal-Semantik ─────────
{
  // user decision: membership is enough — admin rights are NOT checked.
  for (const status of ["member", "administrator", "creator", "restricted"]) {
    globalThis.fetch = tgFetch(() => ({ status }));
    const r = await checkGroupMembership("TOK", "-100");
    check(`MEMBER: Status ${status} → Zugriff`, r.ok === true && r.member === true, JSON.stringify(r));
  }
  for (const status of ["left", "kicked"]) {
    globalThis.fetch = tgFetch(() => ({ status }));
    const r = await checkGroupMembership("TOK", "-100");
    check(`MEMBER: Status ${status} → no Zugriff`, r.ok === true && r.member === false);
  }
  globalThis.fetch = tgFetch(() => ({ status: "" }));
  check("MEMBER: leerer Status → fail-closed", (await checkGroupMembership("TOK", "-100")).ok === false);
  globalThis.fetch = async () => ({ ok: false, status: 400, json: async () => ({ ok: false, description: "chat not found" }) });
  const bad = await checkGroupMembership("TOK", "-100");
  check("MEMBER: API-error → ok:false + redigierte message", bad.ok === false && !String(bad.error).includes("TOK"));
  globalThis.fetch = realFetch;
  // no admin requirement in the confirm: a member is enough.
  const dir = mk(); const cwd = mk();
  const st = createGroupStart(cwd); consumeGroupStart(cwd, st.token); markGroupProposed(cwd, "-555");
  const okMember = await confirmGroupBinding(cwd, "-555", { dir, membershipCheck: async () => ({ ok: true, member: true }) });
  check("MEMBER: Confirm with member-Status → ok", okMember.ok === true, okMember.error);
  // Confirm makes NO admin check more (checkGroupAdmin existiert not).
  check("MEMBER: no checkGroupAdmin-Export more", (await import("../src/telegram/group.ts")).checkGroupAdmin === undefined);
  // Health-Signal is membership (member ⇒ healthy, left ⇒ unhealthy).
  const dirH = mk();
  noteChatHealth("-100", { memberOk: false, note: "left" }, dirH);
  check("HEALTH: Signal readable (Routing stays unchanged)", readChatHealth("-100", dirH)?.memberOk === false && readRegistry(dirH).chats["-100"] === undefined);
}

// ─── 6. groupOnboardingState (QR injiziert, no echtes qrencode needed) ───────
{
  const dir = mk(); const cwd = mk();
  const state = await groupOnboardingState(cwd, { dir, getUsername: async () => "muxbot", qr: async () => ({ ok: true, qr: "█▀█" }) });
  check("STATE: link + QR", state.kind === "link" && /startgroup=/.test(state.link) && state.qr === "█▀█");
  const cwd2 = mk();
  fs.mkdirSync(path.join(cwd2, ".mux"), { recursive: true });
  fs.writeFileSync(path.join(cwd2, ".mux", "telegram-group.json"), JSON.stringify({ space: computeSpaceId(cwd2), chatId: "-1", kind: "group", confirmedAt: "t" }));
  check("STATE: confirmed", (await groupOnboardingState(cwd2, { dir, qr: async () => ({ ok: false, error: "x" }) })).kind === "confirmed");
  const state2 = await groupOnboardingState(mk(), { dir, getUsername: async () => null });
  check("STATE: token-only without Username", state2.kind === "token-only");
}

// ─── 7. Review-Fixes: Confirm-order, Claims, Admin fail-closed ─────────
{
  // (A1) Kollision with the Confirm ⇒ NO Bindungs-Artefakt, Legacy stays aktiv.
  const dir = mk(); const cwd = mk(); const space = computeSpaceId(cwd);
  createPairing(cwd);
  const ps = readPairingStateLocal(cwd);
  consumePairing(cwd, ps.token); markPairPair(cwd, "424242");
  confirmPairing(cwd, "424242", space);
  syncWorkspaceClaims(cwd, { dir });
  const st = createGroupStart(cwd); consumeGroupStart(cwd, st.token); markGroupProposed(cwd, "-888");
  claimChat("/other", { space: "sp-other", chatId: "-888", kind: "group", source: "group-binding" }, dir);
  const coll = await confirmGroupBinding(cwd, "-888", { dir, membershipCheck: async () => ({ ok: true, member: true }) });
  check("CONFIRM-FIX: Kollision → error", coll.ok === false && /claimed by another/.test(coll.error ?? ""), coll.error);
  check("CONFIRM-FIX: Kollision → no Gruppen-binding", readGroupBinding(cwd) === null);
  check("CONFIRM-FIX: Kollision → Legacy stays aktiv (no disable)", legacyStatus(cwd).legacyDisabled === false && readRegistry(dir).chats["424242"]?.disabled !== true);
  check("CONFIRM-FIX: Kollision → Start-State stays pending", readGroupStartState(cwd).pending === true);

  // (A2) Session-Start after Confirm re-enabled the deaktivierten Chat not.
  const dir2 = mk(); const cwd2 = mk(); const space2 = computeSpaceId(cwd2);
  createPairing(cwd2);
  const ps2 = readPairingStateLocal(cwd2); consumePairing(cwd2, ps2.token); markPairPair(cwd2, "424242");
  confirmPairing(cwd2, "424242", space2);
  syncWorkspaceClaims(cwd2, { dir: dir2 });
  const st2 = createGroupStart(cwd2); consumeGroupStart(cwd2, st2.token); markGroupProposed(cwd2, "-700");
  await confirmGroupBinding(cwd2, "-700", { dir: dir2, membershipCheck: async () => ({ ok: true, member: true }) });
  check("SYNC-FIX: after Confirm disabled", resolveChatLocal("424242", dir2).reason === "disabled");
  syncWorkspaceClaims(cwd2, { dir: dir2 }); // several times, as with every session start
  syncWorkspaceClaims(cwd2, { dir: dir2 });
  check("SYNC-FIX: syncWorkspaceClaims re-enabled NOT", resolveChatLocal("424242", dir2).reason === "disabled");
  check("SYNC-FIX: Gruppen-Claim stays", resolveChatLocal("-700", dir2).ok === true && resolveChatLocal("-700", dir2).space === space2);

  // (A3) admin check without a token → fail-closed.
  const dir3 = mk(); const cwd3 = mk();
  const st3 = createGroupStart(cwd3); consumeGroupStart(cwd3, st3.token); markGroupProposed(cwd3, "-555");
  const savedTok = process.env.TELEGRAM_BOT_TOKEN; delete process.env.TELEGRAM_BOT_TOKEN;
  const noTok = await confirmGroupBinding(cwd3, "-555", { dir: dir3 });
  check("ADMIN-FIX: without Bot-Token → fail-closed, no binding", noTok.ok === false && /TELEGRAM_BOT_TOKEN/.test(noTok.error ?? "") && readGroupBinding(cwd3) === null, noTok.error);
  const brokenAdmin = await confirmGroupBinding(cwd3, "-555", { dir: dir3, token: "T", membershipCheck: async () => ({ ok: false, member: false, error: "x" }) });
  check("ADMIN-FIX: rights check failed → no binding", brokenAdmin.ok === false && readGroupBinding(cwd3) === null);
  if (savedTok === undefined) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = savedTok;

  // (A3) constant-time token comparison: gleiches Format, foreign Ende → no Treffer.
  const cwd4 = mk();
  const st4 = createGroupStart(cwd4, 60_000);
  const wrong = st4.token.slice(0, 14) + (st4.token[14] === "a" ? "b" : "a") + st4.token[15];
  check("TOKEN-FIX: peek rejects a near-identical token", peekGroupStart(cwd4, st4.token) === true && peekGroupStart(cwd4, wrong) === false);
  check("TOKEN-FIX: consume rejects a near-identical token", consumeGroupStart(cwd4, wrong) === false && consumeGroupStart(cwd4, st4.token) === true);

  // (A3) Registry-write error ⇒ no not routbarer Link.
  const dirBad = mk();
  fs.mkdirSync(path.join(dirBad, "registry.json")); // Registry-file is ein folder ⇒ rename scheitert
  const bad = await ensureGroupStart(mk(), { dir: dirBad, getUsername: async () => "muxbot" });
  check("REGISTRY-FIX: Registry not writable → status error, no Link", bad.status === "error" && !bad.link, JSON.stringify(bad));
}

function readPairingStateLocal(cwd) { return readPairingState(cwd); }
function markPairPair(cwd, chat) { markPairingProposed(cwd, chat); }
function resolveChatLocal(chat, dir) { return resolveChat(chat, dir); }

// ─── 8c. Punkt 3: Rollback sichert so the START-TOKEN-INDEX (not only
//      Claims/Start-State) and the ROHEN Bindungs-Dateiinhalt. ────────────────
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

  // (a) removeStartToken fails (and still removes) ⇒ the index stays clean.
  const d = mk(); const { cwd, token } = setup(d);
  const before = idx(d, token);
  const r = await confirmGroupBinding(cwd, "-700", { dir: d, membershipCheck: adminYes, removeStartTokenImpl: (tk, dd) => { removeStartToken(tk, dd); return false; } });
  check("TX3: token-index-error → ok:false", r.ok === false, r.error);
  check("TX3: Start-Token-Index after Rollback wiederhergestellt",
    JSON.stringify(idx(d, token)) === JSON.stringify(before) && !!idx(d, token), JSON.stringify(idx(d, token)));
  check("TX3: binding not created + Start-State pending",
    readGroupBinding(cwd) === null && readGroupStartState(cwd).pending === true);

  // (b) the RAW content of an already existing (invalid) binding file stays.
  const d2 = mk(); const s2 = setup(d2);
  const bindingPath = path.join(s2.cwd, ".mux", "telegram-group.json");
  fs.writeFileSync(bindingPath, '{ "kaputt": true }\n');
  const raw = fs.readFileSync(bindingPath, "utf8");
  const r2 = await confirmGroupBinding(s2.cwd, "-700", { dir: d2, membershipCheck: adminYes, removeStartTokenImpl: () => false });
  check("TX3: alter Bindungsinhalt is after Rollback byte-identisch restored",
    r2.ok === false && fs.existsSync(bindingPath) && fs.readFileSync(bindingPath, "utf8") === raw, r2.error);

  // (c) Scheitert the ROLLBACK selbst, may NOT "unchanged" behauptet are.
  const d3 = mk(); const s3 = setup(d3);
  const r3 = await confirmGroupBinding(s3.cwd, "-700", { dir: d3, membershipCheck: adminYes, removeStartTokenImpl: (tk, dd) => {
    fs.rmSync(path.join(dd, "registry.json")); fs.mkdirSync(path.join(dd, "registry.json")); // Registry unbeschreibbar
    return false;
  } });
  check("TX3: rollback failure → clear message, no 'unchanged' claim",
    r3.ok === false && /INCOMPLETE ROLLBACK/.test(r3.error ?? "") && !/unchanged/.test(r3.error ?? ""), r3.error);
}

// ─── 8. Review-Fixes 1/2/4: Registry-error in the Confirm-Schreibphase ───────
{
  const adminYes = async () => ({ ok: true, member: true });
  /** Workspace with Legacy-binding + offenem Gruppen-Proposal. */
  const fresh = (dir) => {
    const cwd = mk();
    createPairing(cwd);
    const ps = readPairingState(cwd); consumePairing(cwd, ps.token); markPairingProposed(cwd, "424242");
    confirmPairing(cwd, "424242", computeSpaceId(cwd));
    syncWorkspaceClaims(cwd, { dir });
    const st = createGroupStart(cwd); consumeGroupStart(cwd, st.token); markGroupProposed(cwd, "-700");
    return cwd;
  };

  // (1) Legacy-Disable-error ⇒ no ok:true, kompletter Rollback.
  const d1 = mk(); const c1 = fresh(d1);
  const r1 = await confirmGroupBinding(c1, "-700", { dir: d1, membershipCheck: adminYes, disableChatImpl: () => "failed" });
  check("TX: disable-error → ok:false", r1.ok === false && /rolled back/.test(r1.error ?? ""), r1.error);
  check("TX: disable-error → no binding, Gruppen-Claim removes", readGroupBinding(c1) === null && readRegistry(d1).chats["-700"] === undefined);
  check("TX: disable-error → Legacy-Claim wieder aktiv", resolveChat("424242", d1).ok === true && readRegistry(d1).chats["424242"].disabled !== true);
  check("TX: disable-error → Start-State stays pending", readGroupStartState(c1).pending === true && readGroupStartState(c1).confirmed !== true);

  // (1) Token-Index-error ⇒ ebenso Rollback.
  const d2 = mk(); const c2 = fresh(d2);
  const r2 = await confirmGroupBinding(c2, "-700", { dir: d2, membershipCheck: adminYes, removeStartTokenImpl: () => false });
  check("TX: token-index-error → ok:false + Rollback", r2.ok === false && readGroupBinding(c2) === null && readGroupStartState(c2).pending === true && readRegistry(d2).chats["-700"] === undefined);

  // (2) write error in the Bindungs-file ⇒ Claim + Legacy back.
  const d3 = mk(); const c3 = fresh(d3);
  const r3 = await confirmGroupBinding(c3, "-700", { dir: d3, membershipCheck: adminYes, onWrite: (f) => { if (f.endsWith("telegram-group.json")) throw new Error("ENOSPC"); } });
  check("TX: write error binding → ok:false", r3.ok === false && /ENOSPC/.test(r3.error ?? ""), r3.error);
  check("TX: write error for the binding → no group claim left behind", readRegistry(d3).chats["-700"] === undefined);
  check("TX: write error binding → Legacy stays aktiv", resolveChat("424242", d3).ok === true && readRegistry(d3).chats["424242"].disabled !== true);
  check("TX: write error binding → Start-State pending", readGroupStartState(c3).pending === true);

  // (2) write error with the Legacy-Rewrite (zweiter Write) ⇒ sauber back.
  const d4 = mk(); const c4 = fresh(d4);
  let writes = 0;
  const r4 = await confirmGroupBinding(c4, "-700", { dir: d4, membershipCheck: adminYes, onWrite: (f) => { if (f.endsWith("telegram-group.json") && ++writes === 2) throw new Error("EIO"); } });
  check("TX: error with the Legacy-Rewrite → ok:false + Rollback", r4.ok === false && readGroupBinding(c4) === null && readRegistry(d4).chats["424242"].disabled !== true);

  // (2b) Erfolgspfad with Legacy stays korrekt (no Regressionstrigger).
  const d5 = mk(); const c5 = fresh(d5);
  const okRes = await confirmGroupBinding(c5, "-700", { dir: d5, membershipCheck: adminYes });
  check("TX: Erfolg with Legacy → binding + Legacy disabled", okRes.ok === true && readGroupBinding(c5)?.chatId === "-700" && resolveChat("424242", d5).reason === "disabled");

  // (4) syncWorkspaceClaims meldet Registry-error as value (not only Exception).
  const dBad = mk();
  fs.mkdirSync(path.join(dBad, "registry.json")); // write access impossible
  const cBad = mk();
  createPairing(cBad);
  const psBad = readPairingState(cBad); consumePairing(cBad, psBad.token); markPairingProposed(cBad, "424242");
  confirmPairing(cBad, "424242", computeSpaceId(cBad));
  const badSync = syncWorkspaceClaims(cBad, { dir: dBad });
  check("SYNC-ERR: Registry-error → error as return value", !!badSync.error && /claim failed/.test(badSync.error), JSON.stringify(badSync));
}

// ─── 9. Offboarding-block: disabled-Tombstones survive Registry-Rebuilds ────
{
  const OLD = "424242"; // the old (private) Chat after a user reset
  const writeTomb = (cwd, chats) => {
    fs.mkdirSync(path.join(cwd, ".mux"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".mux", "telegram-disabled-chats.json"), JSON.stringify({ chats }));
  };

  // (1) Reader/Validator: valid, invalid entries ignored, a broken file does not throw.
  const cw = mk();
  check("TOMB: without file → empty (does not throw)", readDisabledChats(cw).length === 0);
  writeTomb(cw, [{ chatId: OLD, reason: "user-reset" }]);
  check("TOMB: valid entry read", JSON.stringify(readDisabledChats(cw)) === JSON.stringify([{ chatId: OLD, reason: "user-reset" }]));
  check("TOMB: reason missing → Default user-reset", (writeTomb(cw, [{ chatId: "-1" }]), readDisabledChats(cw)[0].reason === "user-reset"));
  fs.writeFileSync(path.join(cw, ".mux", "telegram-disabled-chats.json"), "{kaputt");
  check("TOMB: kaputte file → empty, no Throw", readDisabledChats(cw).length === 0);
  fs.writeFileSync(path.join(cw, ".mux", "telegram-disabled-chats.json"), JSON.stringify({ chats: [{ chatId: "  " }, { chatId: "a b" }, null, "x", { chatId: 7 }, { chatId: OLD }, { chatId: OLD }] }));
check("TOMB: invalid entries ignored (number normalised) + dedup",
    JSON.stringify(readDisabledChats(cw)) === JSON.stringify([{ chatId: "7", reason: "user-reset" }, { chatId: OLD, reason: "user-reset" }]), JSON.stringify(readDisabledChats(cw)));
  check("TOMB: disabledChatReason only for the gespiegelten Chat", disabledChatReason(cw, OLD) === "user-reset" && disabledChatReason(cw, "-1") === null);

  // (2) sync mirrors it as disabled — the registry starts empty, then several times.
  const d = mk(); const cwd = mk();
  writeTomb(cwd, [{ chatId: OLD, reason: "user-reset" }]);
  check("TOMB-SYNC: Registry is initially empty", Object.keys(readRegistry(d).chats).length === 0);
  const s1 = syncWorkspaceClaims(cwd, { dir: d });
  check("TOMB-SYNC: disabled-Liste gemeldet", JSON.stringify(s1.disabled) === JSON.stringify([OLD]) && !s1.error, JSON.stringify(s1));
  check("TOMB-SYNC: resolveChat → disabled with Reason",
    resolveChat(OLD, d).reason === "disabled" && readRegistry(d).chats[OLD].disabledReason === "user-reset");
  // Registry-rebuild (the file is gone) → a new sync restores the block.
  fs.rmSync(path.join(d, "registry.json"), { force: true });
  check("TOMB-SYNC: after rebuild is the Registry empty", Object.keys(readRegistry(d).chats).length === 0);
  syncWorkspaceClaims(cwd, { dir: d }); syncWorkspaceClaims(cwd, { dir: d });
  check("TOMB-SYNC: wiederholte syncs halten disabled", resolveChat(OLD, d).reason === "disabled");
  // Ein other Workspace may the Claim not still re-enablen (claimChat-Verhalten).
  claimChat("/other", { space: "sp-fremd", chatId: OLD, kind: "private", source: "workspace-file" }, d);
  check("TOMB-SYNC: fremder sync without disabled:false → stays disabled",
    readRegistry(d).chats[OLD].disabled === true && readRegistry(d).chats[OLD].disabledReason === "user-reset");
}

// ─── 9. unbindGroup: Offboarding without Legacy-Fallback ────────────────────────
{
  const dir = mk();
  // Without a binding → error.
  const empty = mk();
  check("UNBIND: without a binding → error", unbindGroup(empty, { dir }).ok === false && /no group binding/.test(unbindGroup(empty, { dir }).error ?? ""));

  // With binding: the file is gone, Claim disabled (+ Tombstone), Legacy stays from.
  const cwd = mk(); const space = computeSpaceId(cwd);
  createPairing(cwd);
  const ps = readPairingState(cwd); consumePairing(cwd, ps.token); markPairingProposed(cwd, "-424242");
  confirmPairing(cwd, "-424242", space);
  syncWorkspaceClaims(cwd, { dir });
  const st = createGroupStart(cwd); consumeGroupStart(cwd, st.token); markGroupProposed(cwd, "-700");
  await confirmGroupBinding(cwd, "-700", { dir, membershipCheck: async () => ({ ok: true, member: true }) });
  check("UNBIND: Voraussetzung (binding + disabled Legacy)", readGroupBinding(cwd)?.chatId === "-700" && legacyStatus(cwd).legacyDisabled === true);

  const wrong = unbindGroup(cwd, { dir, chatId: "-999" });
  check("UNBIND: falscher chat_id → error", wrong.ok === false && /is not the bound group/.test(wrong.error ?? ""));

  const res = unbindGroup(cwd, { dir });
  check("UNBIND: Erfolg with chatId", res.ok === true && res.chatId === "-700", JSON.stringify(res));
  check("UNBIND: Bindungs-the file is gone", readGroupBinding(cwd) === null && !fs.existsSync(path.join(cwd, ".mux", "telegram-group.json")));
  check("UNBIND: Gruppen-Claim disabled (not deleted)", (() => { const r = resolveChat("-700", dir); return r.ok === false && r.reason === "disabled" && readRegistry(dir).chats["-700"].disabledReason === "unbound"; })());
  check("UNBIND: Tombstone for the Gruppen-Chat", disabledChatReason(cwd, "-700") === "unbound");
  check("UNBIND: Legacy-Chat stays disabled (Tombstone + Claim)", disabledChatReason(cwd, "-424242") === "unbound-legacy" && resolveChat("-424242", dir).reason === "disabled");
  check("UNBIND: legacyStatus meldet disabled", legacyStatus(cwd).legacyDisabled === true && legacyStatus(cwd).groupChatId === null);

  // A session start (claim sync) reactivates NOTHING.
  syncWorkspaceClaims(cwd, { dir });
  check("UNBIND: syncWorkspaceClaims does not re-enable a chat", resolveChat("-700", dir).reason === "disabled" && resolveChat("-424242", dir).reason === "disabled");

  // Afterwards: onboarding again possible (fresh link), the binding is recoverable.
  const after = await ensureGroupStart(cwd, { dir, getUsername: async () => "muxbot" });
  check("UNBIND: onboarding available again", after.status === "link" && /startgroup=/.test(after.link ?? ""), JSON.stringify(after));
  const st2 = createGroupStart(cwd); consumeGroupStart(cwd, st2.token); markGroupProposed(cwd, "-700");
  // the claim is disabled (own workspace) → re-confirm must be able to lift it.
  const re = await confirmGroupBinding(cwd, "-700", { dir, membershipCheck: async () => ({ ok: true, member: true }) });
check("UNBIND: re-binding possible (own workspace lifts disabled)", re.ok === true && readGroupBinding(cwd)?.chatId === "-700");

  // addDisabledChat is idempotent/dedup.
  const cw = mk();
  addDisabledChat(cw, "-1", "a"); addDisabledChat(cw, "-1", "b"); addDisabledChat(cw, "  ", "x");
  check("UNBIND: addDisabledChat dedup + lehnt empty ids ab", JSON.stringify(readDisabledChats(cw)) === JSON.stringify([{ chatId: "-1", reason: "a" }]), JSON.stringify(readDisabledChats(cw)));
}


console.log(failures === 0 ? "\nALL GROUP TESTS PASSED" : `\n${failures} GROUP TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);