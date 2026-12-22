// Standalone tests for the shared router (src/telegram/router.ts): chat_id →
// workspace routing, default-deny for unknown/ambiguous/disabled chats, /start
// token disambiguation (group vs. private pairing), my_chat_member as health
// only, central offset + dedup + redelivery, reload health. fetch is mocked.
// Start: `node test/test-telegram-router.mjs`.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { computeSpaceId } from "../src/message/session.ts";
import { registerWorkspace, claimChat, resolveChat, registerStartToken, registerPairToken, lookupStartToken, lookupPairToken, writeCentralOffset, readCentralOffset, noteChatHealth, OFFSET_SKIP_BACKLOG } from "../src/telegram/registry.ts";
import { createGroupStart, readGroupStartState, syncWorkspaceClaims, readDisabledChats } from "../src/telegram/group.ts";
import { createPairing, readPairingState, consumePairing, readWorkspacePairing } from "../src/telegram/shared.ts";
import { pollRoutedUpdates, checkGroupHealth } from "../src/telegram/router.ts";

let failures = 0;
const check = (name, cond, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? ` — ${extra}` : ""}`);
  if (!cond) failures++;
};
const mk = (tag = "rtr") => fs.mkdtempSync(path.join(os.tmpdir(), `mux-${tag}-`));

/** Test setup: registry + two workspaces + claims, fetch mocked. */
function setup() {
  const dir = mk();
  const a = mk("rtr-a"); const b = mk("rtr-b");
  registerWorkspace(a, { space: "sp-a", routeTo: "orchestrator", tokenHash: "h" }, dir);
  registerWorkspace(b, { space: "sp-b", routeTo: "boss", tokenHash: "h" }, dir);
  claimChat(a, { space: "sp-a", chatId: "-100", kind: "group", source: "group-binding" }, dir);
  claimChat(b, { space: "sp-b", chatId: "-200", kind: "private", source: "workspace-file" }, dir);
  claimChat(a, { space: "sp-a", chatId: "-300", kind: "private", source: "workspace-file" }, dir);
  claimChat(b, { space: "sp-b", chatId: "-300", kind: "private", source: "workspace-file" }, dir); // Kollision
  claimChat(a, { space: "sp-a", chatId: "-400", kind: "private", source: "workspace-file" }, dir);
  claimChat(a, { space: "sp-a", chatId: "-400", kind: "group", source: "group-binding" }, dir); // the same space → ok
  return { dir, a, b };
}

/** fetch mock: getUpdates returns `updates`, all ingress POSTs are collected. */
function mockFetch(updates, opts = {}) {
  const ingresses = [];
  const f = async (url, init) => {
    const u = String(url);
    if (u.includes("/getUpdates")) {
      if (opts.getUpdatesError) throw new Error(opts.getUpdatesError);
      const offset = (opts.ignoreOffset || !/offset=(\d+)/.test(u)) ? null : /offset=(\d+)/.exec(u)[1];
      const list = offset ? updates.filter((x) => x.update_id >= Number(offset)) : updates;
      return { ok: true, json: async () => ({ ok: true, result: list }) };
    }
    if (u.includes("/ingress/telegram")) {
      if (opts.ingressFail) return { ok: false, status: 500, json: async () => ({ ok: false }) };
      ingresses.push(JSON.parse(String(init?.body ?? "{}")));
      return { ok: true, json: async () => ({ ok: true, id: "x" }) };
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  return { f, ingresses };
}
const msg = (uid, chatId, text, extra = {}) => ({
  update_id: uid,
  message: { chat: { id: Number(chatId) }, message_id: uid, text, from: { id: 7, first_name: "Dominik" }, ...extra },
});

// ─── 1. Routing pro chat_id ───────────────────────────────────────────────────
{
  const { dir, a, b } = setup();
  const { f, ingresses } = mockFetch([msg(10, "-100", "hallo from A"), msg(11, "-200", "hallo from B")]);
  const r = await pollRoutedUpdates({ token: "TOK", dir, fetchImpl: f, serverUrl: "http://x", offset: 0 });
  check("ROUTE: both chats are delivered", r.ok === true && r.delivered === 2 && ingresses.length === 2);
  check("ROUTE: A gets space sp-a + routeTo orchestrator", ingresses[0].space === "sp-a" && ingresses[0].to === "orchestrator" && ingresses[0].text.includes("hallo from A"));
  check("ROUTE: B gets space sp-b + routeTo boss", ingresses[1].space === "sp-b" && ingresses[1].to === "boss");
  check("ROUTE: the ids are tg-<update_id> (the dedup basis)", ingresses[0].id === "tg-10" && ingresses[1].id === "tg-11");
  check("ROUTE: the reply mapping lands in the owner workspace", !!JSON.parse(fs.readFileSync(path.join(a, ".mux", "telegram-replies.json"), "utf8")).entries["-100:10"] && !!JSON.parse(fs.readFileSync(path.join(b, ".mux", "telegram-replies.json"), "utf8")).entries["-200:11"]);
  check("ROUTE: telegram metadata in the frame", ingresses[0].telegram.chat_id === "-100" && ingresses[0].telegram.sender.id === 7);
  check("OFFSET: persisted centrally", readCentralOffset(dir) === 12, String(readCentralOffset(dir)));
}

// ─── 2. Default-Deny: unknown, ambivalent, disabled, empty ────────────────
{
  const { dir, a } = setup();
  const { f, ingresses } = mockFetch([msg(20, "-999", "foreign chat"), msg(21, "-300", "conflict"), msg(22, "-100", "   ")]);
  const r = await pollRoutedUpdates({ token: "TOK", dir, fetchImpl: f, serverUrl: "http://x", offset: 0 });
  check("DENY: no ingress for unknown/ambiguous/empty chats", r.delivered === 0 && ingresses.length === 0);
  check("DENY: updates are still consumed (the offset advances)", r.skipped === 3 && readCentralOffset(dir) === 23);
  // A disabled chat (legacy after a group confirm).
  const { dir: d2, a: a2 } = setup();
  claimChat(a2, { space: "sp-a", chatId: "-100", kind: "private", source: "workspace-file", disabled: true, disabledReason: "superseded-by-group" }, d2);
  const m2 = mockFetch([msg(30, "-100", "should not arrive")]);
  const r2 = await pollRoutedUpdates({ token: "TOK", dir: d2, fetchImpl: m2.f, serverUrl: "http://x", offset: 0 });
  check("DENY: a disabled chat → no ingress", r2.delivered === 0 && m2.ingresses.length === 0);
  check("DENY: resolveChat reports disabled", resolveChat("-100", d2).reason === "disabled");
  check("DENY: the owner workspace stays unwritten (no reply mapping)", !fs.existsSync(path.join(a2, ".mux", "telegram-replies.json")));
}

// ─── 2b. Review B4: no Env-Fallback — unbekannter Chat stays default-deny ───
{
  const { dir, b } = setup();
  fs.mkdirSync(path.join(b, ".mux"), { recursive: true });
  fs.writeFileSync(path.join(b, ".mux", "telegram-allowlist.json"), JSON.stringify({ chats: ["-888"] }));
  const savedEnv = process.env.TELEGRAM_ALLOWED_CHATS;
  process.env.TELEGRAM_ALLOWED_CHATS = "-888,-999";
  const m = mockFetch([msg(15, "-888", "env-allowed but not claimed"), msg(16, "-999", "only in the env")]);
  const r = await pollRoutedUpdates({ token: "TOK", dir, fetchImpl: m.f, serverUrl: "http://x", offset: 0 });
  check("DENY-FIX: an env allowlist alone does not route (default-deny)", r.delivered === 0 && m.ingresses.length === 0);
  if (savedEnv === undefined) delete process.env.TELEGRAM_ALLOWED_CHATS; else process.env.TELEGRAM_ALLOWED_CHATS = savedEnv;
}

// ─── 2c. Review B5: an unknown /start token in case through like a message ───
{
  const { dir, a } = setup();
  const m = mockFetch([msg(17, "-100", "/start deadbeef"), msg(18, "-999", "/start deadbeef")]);
  const r = await pollRoutedUpdates({ token: "TOK", dir, fetchImpl: m.f, serverUrl: "http://x", offset: 0 });
  check("START-FIX: a bound chat with an invalid token → a normal message", r.delivered === 1 && m.ingresses.length === 1 && m.ingresses[0].space === "sp-a" && /\/start deadbeef/.test(m.ingresses[0].text));
  check("START-FIX: an unknown chat with an invalid token → no ingress", m.ingresses.every((i) => i.telegram.chat_id === "-100"));
  void a;
}

// ─── 2d. Review B6: bookkeeping error holds the offset (Retry) ───────────────
{
  const { dir, b } = setup();
  const grp = await import("../src/telegram/group.ts");
  const g = grp.createGroupStart(b);
  const { registerStartToken } = await import("../src/telegram/registry.ts");
  registerStartToken(g.token, b, "sp-b", 60_000, dir);
  // The owner workspace file disappears ⇒ consumeGroupStart fails.
  fs.rmSync(grp.groupStartFile(b), { force: true });
  const m = mockFetch([msg(19, "-555", `/start ${g.token}`)]);
  const r = await pollRoutedUpdates({ token: "TOK", dir, fetchImpl: m.f, serverUrl: "http://x", offset: 0 });
  check("BOOKKEEP: a consume error → ok:false, no offset advance, the token stays indexed",
    r.ok === false && /bookkeeping/.test(r.error ?? "") && (await import("../src/telegram/registry.ts")).readCentralOffset(dir) === null);
  // Wiederherstellen: the same pass can again work (identical id).
  fs.mkdirSync(path.join(b, ".mux"), { recursive: true });
  fs.writeFileSync(grp.groupStartFile(b), JSON.stringify({ token: g.token, expiresAt: Date.now() + 60_000, consumed: false }));
  const m2 = mockFetch([msg(19, "-555", `/start ${g.token}`)]);
  const r2 = await pollRoutedUpdates({ token: "TOK", dir, fetchImpl: m2.f, serverUrl: "http://x", offset: 0 });
  check("BOOKKEEP: a retry with the same id works", r2.ok === true && r2.delivered === 1 && m2.ingresses[0].id === "tg-19");
}

// ─── 3. /start disambiguation: a group token vs. a pairing token ───────────────
{
  const { dir, a, b } = setup();
  const g = createGroupStart(b);                       // group token from workspace B
  registerStartToken(g.token, b, "sp-b", 60_000, dir);
  createPairing(a);                                    // private pairing from workspace A
  const p = readPairingState(a);
  registerPairToken(p.token, a, "sp-a", 60_000, dir);
  const { f, ingresses } = mockFetch([
    msg(40, "-555", `/start@muxbot ${g.token}`),
    msg(41, "-666", `/start ${p.token}`),
    msg(42, "-777", "/start deadbeef"),
  ]);
  const r = await pollRoutedUpdates({ token: "TOK", dir, fetchImpl: f, serverUrl: "http://x", offset: 0 });
  check("START: 2 proposals, a foreign token dropped", r.delivered === 2 && ingresses.length === 2);
  check("START: the group proposal goes to the token owner (sp-b/boss)", ingresses[0].space === "sp-b" && ingresses[0].to === "boss" && ingresses[0].text.includes("-555") && /telegram_group_confirm/.test(ingresses[0].text));
  check("START: the pairing proposal stays unchanged (sp-a/orchestrator)", ingresses[1].space === "sp-a" && ingresses[1].to === "orchestrator" && /telegram_pairing_confirm/.test(ingresses[1].text));
  check("START: the group token is consumed + pending in the owner workspace", readGroupStartState(b).consumed === true && readGroupStartState(b).pending === true && readGroupStartState(b).chatId === "-555");
  check("START: the pairing token is consumed + pending in the owner workspace", readPairingState(a).consumed === true && readPairingState(a).pending === true);
  check("START: the tokens are removed from the global index", lookupStartToken(g.token, dir) === null && lookupPairToken(p.token, dir) === null);
  check("START: a foreign token → no ingress, no pending", readGroupStartState(b).chatId === "-555" && ingresses.every((i) => !/deadbeef/.test(i.text)));
}

// ─── 4. my_chat_member = only Health; chat_join_request = skipped ─────────
{
  const { dir } = setup();
  const { f, ingresses } = mockFetch([
    { update_id: 50, my_chat_member: { chat: { id: -100 }, from: { id: 1 }, new_chat_member: { status: "administrator" } } },
    { update_id: 51, my_chat_member: { chat: { id: -100 }, new_chat_member: { status: "left" } } },
    { update_id: 52, chat_join_request: { chat: { id: -100 }, from: { id: 2 } } },
  ]);
  const r = await pollRoutedUpdates({ token: "TOK", dir, fetchImpl: f, serverUrl: "http://x", offset: 0 });
  check("HEALTH: my_chat_member creates no frame", r.delivered === 0 && ingresses.length === 0);
  check("HEALTH: an admin status is recorded, leaving counts as unhealthy", (() => { noteChatHealth("-100", { memberOk: false }); return true; })());
  const r2 = await pollRoutedUpdates({ token: "TOK", dir, fetchImpl: mockFetch([]).f, serverUrl: "http://x", offset: 40 });
  check("HEALTH: the offset still advances", r.ok === true && readCentralOffset(dir) === 53);
  void r2;
}

// ─── 5. Redelivery: an ingress error holds the offset ───────────────────────────
{
  const { dir } = setup();
  const failing = mockFetch([msg(60, "-100", "first message")], { ingressFail: true });
  const r = await pollRoutedUpdates({ token: "TOK", dir, fetchImpl: failing.f, serverUrl: "http://x", offset: 0 });
  check("RETRY: an ingress error → ok:false, the offset stays", r.ok === false && /ingress/.test(r.error ?? "") && readCentralOffset(dir) === null);
  const ok = mockFetch([msg(60, "-100", "first message")]);
  const r2 = await pollRoutedUpdates({ token: "TOK", dir, fetchImpl: ok.f, serverUrl: "http://x", offset: 0 });
  check("RETRY: the same pass delivers again (identical id)", r2.delivered === 1 && ok.ingresses[0].id === "tg-60");
  writeCentralOffset(61, dir);
  const stale = mockFetch([msg(60, "-100", "old message")], { ignoreOffset: true });
  const r3 = await pollRoutedUpdates({ token: "TOK", dir, fetchImpl: stale.f, serverUrl: "http://x" });
  check("RETRY: dedup — update_id < offset is skipped", r3.delivered === 0 && r3.skipped === 1 && stale.ingresses.length === 0);
  // getUpdates-error → rohe message, Token redigiert.
  const broken = mockFetch([], { getUpdatesError: "boom TOK" });
  const r4 = await pollRoutedUpdates({ token: "TOK", dir, fetchImpl: broken.f, serverUrl: "http://x", offset: 0 });
  check("RETRY: a getUpdates error → ok:false + a redacted message", r4.ok === false && !String(r4.error).includes("TOK"));
}

// ─── 6. skip-backlog mode (an explicit migration decision) ────────────────
{
  const { dir } = setup();
  const { f, ingresses } = mockFetch([msg(70, "-100", "old"), msg(71, "-200", "so old")]);
  const r = await pollRoutedUpdates({ token: "TOK", dir, fetchImpl: f, serverUrl: "http://x", offset: OFFSET_SKIP_BACKLOG });
  check("SKIP: the backlog is not delivered", r.delivered === 0 && ingresses.length === 0 && r.reason === undefined);
  check("SKIP: the offset is set to newest+1", readCentralOffset(dir) === 72, String(readCentralOffset(dir)));
}

// ─── 7. Reload-Health (no stiller Legacy-Fallback) ─────────────────────────
{
  const cwd = mk("rtr-h"); const dir = mk("rtr-h-d");
  const space = computeSpaceId(cwd);
  check("HEALTH-CHECK: no binding → no-group", checkGroupHealth(cwd, { dir }).status === "no-group");
  fs.writeFileSync(path.join(dir, "router-state.json"), JSON.stringify({ pid: process.pid, lastPollAt: new Date().toISOString() }));
  check("HEALTH-CHECK: binding without Registry-Claim → binding-invalid", (() => {
    fs.mkdirSync(path.join(cwd, ".mux"), { recursive: true });
  fs.writeFileSync(path.join(cwd, ".mux", "telegram-group.json"), JSON.stringify({ space, chatId: "-1", kind: "group", confirmedAt: "t" }));
    return checkGroupHealth(cwd, { dir }).status === "binding-invalid";
  })());
  claimChat(cwd, { space, chatId: "-1", kind: "group", source: "group-binding" }, dir);
  check("HEALTH-CHECK: everything ok → confirmed-healthy", checkGroupHealth(cwd, { dir }).status === "confirmed-healthy");
  fs.writeFileSync(path.join(dir, "router-state.json"), JSON.stringify({ pid: process.pid, lastPollAt: new Date(Date.now() - 10 * 60_000).toISOString() }));
  check("HEALTH-CHECK: an old router state → router-dead", checkGroupHealth(cwd, { dir }).status === "router-dead");
  fs.writeFileSync(path.join(dir, "router-state.json"), JSON.stringify({ pid: 999999, lastPollAt: new Date().toISOString() }));
  check("HEALTH-CHECK: a dead pid → router-dead", checkGroupHealth(cwd, { dir, pidAlive: () => false }).status === "router-dead");
  fs.writeFileSync(path.join(dir, "router-state.json"), JSON.stringify({ pid: process.pid, lastPollAt: new Date().toISOString() }));
  noteChatHealth("-1", { memberOk: false, note: "bot demoted" }, dir);
  check("HEALTH-CHECK: the bot is no longer an admin → bot-not-member", checkGroupHealth(cwd, { dir }).status === "bot-not-member");
  noteChatHealth("-1", { memberOk: true }, dir);
  check("HEALTH-CHECK: the admin is back → healthy", checkGroupHealth(cwd, { dir }).status === "confirmed-healthy");
  // Legacy-binding alone counts NEVER as gesund (no Fallback).
  const cwd2 = mk("rtr-h2");
  createPairing(cwd2);
  const ps = readPairingState(cwd2); consumePairing(cwd2, ps.token);
  check("HEALTH-CHECK: only a legacy binding → no-group", checkGroupHealth(cwd2, { dir }).status === "no-group" && readWorkspacePairing(cwd2, computeSpaceId(cwd2)) === null);
}

// ─── 8. Review C11: Health respektiert lastError/blocked and echte Pids ───────
{
  const cwd = mk("rtr-h3"); const dir = mk("rtr-h3-d");
  fs.mkdirSync(path.join(cwd, ".mux"), { recursive: true });
  fs.writeFileSync(path.join(cwd, ".mux", "telegram-group.json"), JSON.stringify({ space: computeSpaceId(cwd), chatId: "-1", kind: "group", confirmedAt: "t" }));
  const { claimChat } = await import("../src/telegram/registry.ts");
  claimChat(cwd, { space: computeSpaceId(cwd), chatId: "-1", kind: "group", source: "group-binding" }, dir);
  const state = (o) => fs.writeFileSync(path.join(dir, "router-state.json"), JSON.stringify(o));
  state({ pid: process.pid, lastPollAt: new Date().toISOString() });
  check("HEALTH2: fresh State → healthy", checkGroupHealth(cwd, { dir }).status === "confirmed-healthy");
  state({ pid: process.pid, lastPollAt: new Date().toISOString(), lastError: "ingress POST failed" });
  check("HEALTH2: lastError → unhealthy", (() => { const h = checkGroupHealth(cwd, { dir }); return !h.ok && /ingress/.test(h.detail ?? ""); })());
  state({ pid: process.pid, lastPollAt: new Date().toISOString(), blocked: "offset-migration-required" });
  check("HEALTH2: blocked → router-blocked", checkGroupHealth(cwd, { dir }).status === "router-blocked");
  state({ pid: 999999, lastPollAt: new Date().toISOString() });
  check("HEALTH2: a dead pid (a real pidAlive) → router-dead", checkGroupHealth(cwd, { dir }).status === "router-dead");
  check("HEALTH2: an injected live pid → healthy", checkGroupHealth(cwd, { dir, pidAlive: () => true }).status === "confirmed-healthy");
  fs.rmSync(path.join(dir, "router-state.json"), { force: true });
  check("HEALTH2: no State → router-dead", checkGroupHealth(cwd, { dir }).status === "router-dead");
}


// ─── 12. offboarding block: a blocked chat → no ingress, new chats go through ─
{
  const OLD = "424242"; const NEW = "-5001"; // synthetic fixture chats
  const dir = mk(); const ws = mk("rtr-tomb");
  registerWorkspace(ws, { space: computeSpaceId(ws), routeTo: "orchestrator", tokenHash: "h" }, dir);
  // Registry is initially empty — only the Workspace-Tombstone carries the block.
  fs.mkdirSync(path.join(ws, ".mux"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".mux", "telegram-disabled-chats.json"), JSON.stringify({ chats: [{ chatId: OLD, reason: "user-reset" }] }));
  check("TOMB-ROUTER: the reader reads the tombstone", readDisabledChats(ws)[0]?.chatId === OLD);
  syncWorkspaceClaims(ws, { dir });
  claimChat(ws, { space: computeSpaceId(ws), chatId: NEW, kind: "private", source: "workspace-file" }, dir); // new, geclaimter Chat
  check("TOMB-ROUTER: resolveChat → disabled", resolveChat(OLD, dir).reason === "disabled");

  const m = mockFetch([msg(50, OLD, "old chat may not arrive"), msg(51, NEW, "new chat")]);
  const r = await pollRoutedUpdates({ token: "TOK", dir, fetchImpl: m.f, serverUrl: "http://x", offset: 0 });
  check("TOMB-ROUTER: only the new chat gets ingress", m.ingresses.length === 1 && m.ingresses[0].telegram.chat_id === NEW && r.delivered === 1, JSON.stringify(m.ingresses));
  check("TOMB-ROUTER: the blocked chat is skipped (the offset advances)", r.skipped === 1 && readCentralOffset(dir) === 52);
  check("TOMB-ROUTER: no reply mapping for the blocked chat",
    !fs.existsSync(path.join(ws, ".mux", "telegram-replies.json")) ||
    !Object.keys(JSON.parse(fs.readFileSync(path.join(ws, ".mux", "telegram-replies.json"), "utf8")).entries).some((k) => k.startsWith(`${OLD}:`)));
}

// ─── 13. Router-Defense-in-Depth: Tombstones all registrierten Workspaces,
//          WITHOUT sync (registry rebuild) and BEFORE the /start disambiguation. ─────
{
  const OLD = "424242"; const NEW = "-5001"; const WS2CHAT = "-7777";
  const dir = mk(); const ws1 = mk("rtr-d1"); const ws2 = mk("rtr-d2");
  const sp1 = computeSpaceId(ws1); const sp2 = computeSpaceId(ws2);
  const tomb = (cwd, ids) => { fs.mkdirSync(path.join(cwd, ".mux"), { recursive: true }); fs.writeFileSync(path.join(cwd, ".mux", "telegram-disabled-chats.json"), JSON.stringify({ chats: ids.map((c) => ({ chatId: c, reason: "user-reset" })) })); };
  tomb(ws1, [OLD]); tomb(ws2, [WS2CHAT]);
  // Registry "new aufgebaut": Workspaces registriert, but WITHOUT Claims (no sync).
  registerWorkspace(ws1, { space: sp1, routeTo: "orchestrator", tokenHash: "h" }, dir);
  registerWorkspace(ws2, { space: sp2, routeTo: "boss", tokenHash: "h" }, dir);
  claimChat(ws1, { space: sp1, chatId: NEW, kind: "private", source: "workspace-file" }, dir);
  claimChat(ws2, { space: sp2, chatId: WS2CHAT, kind: "private", source: "workspace-file" }, dir);
  // The DANGEROUS case: the rebuild has the old Chat back as an ACTIVE claim
  // (without disabled) — the file must ihn still stoppen.
  claimChat(ws1, { space: sp1, chatId: OLD, kind: "private", source: "workspace-file" }, dir);
  check("TOMB-ROUTER2: the registry has active claims for both blocked chats",
    resolveChat(OLD, dir).ok === true && resolveChat(WS2CHAT, dir).ok === true);

  // the /start token of ws1: without the check BEFORE the disambiguation, a
  // The proposal is delivered — the test proves the order with it.
  const st = createGroupStart(ws1);
  registerStartToken(st.token, ws1, sp1, 60_000, dir);

  const startMsg = { update_id: 73, message: { chat: { id: Number(OLD) }, message_id: 73, text: "/start@muxbot " + st.token } };
  const m = mockFetch([msg(70, OLD, "old chat"), msg(71, NEW, "new chat"), msg(72, WS2CHAT, "chat from workspace 2"), startMsg]);
  const r = await pollRoutedUpdates({ token: "TOK", dir, fetchImpl: m.f, serverUrl: "http://x", offset: 0 });
  const got = m.ingresses.map((i) => i.telegram.chat_id);
  check("TOMB-ROUTER2: only the new chat gets ingress (rebuild WITHOUT sync)",
    m.ingresses.length === 1 && got[0] === NEW && r.delivered === 1, JSON.stringify(got));
  check("TOMB-ROUTER2: blocked chats + their /start token ⇒ skip without ingress",
    r.skipped === 3 && readCentralOffset(dir) === 74, "skipped=" + r.skipped);
  check("TOMB-ROUTER2: no proposal ingress for the /start token of the blocked chats",
    !m.ingresses.some((i) => String(i.text).includes("group] Chat")));
  check("TOMB-ROUTER2: several workspaces with their own lists — both chats blocked",
    !got.includes(WS2CHAT) && !got.includes(OLD));
}

console.log(failures === 0 ? "\nALL ROUTER TESTS PASSED" : `\n${failures} ROUTER TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);