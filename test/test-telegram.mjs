// Standalone tests for src/telegram/** + telegram tools (runs with
// `node test/test-telegram.mjs`, Node >= 23.6 — type stripping, no pi/typebox).
// Covers: shared IO (allowlist/replies/pairing), poller (offset/dedup over two
// runs, channel posts, pairing exception + failure retry), locks (two competing
// starters, ownership loss), ingress (routing/offline/errors/family block/
// unique target) against a REAL spawned server, tool gates (send reply/chat,
// invite errors, pairing flow). All fetch-mocked — no real secrets/network.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  allowedChats, isChatAllowed, addChatToAllowlist,
  recordReply, resolveReply,
  createPairing, peekPairing, consumePairing, confirmPairing, readPairingState,
  inboundFrameText, redactSecret, tokenHash,
} from "../src/telegram/shared.ts";
import { pollTelegramUpdates } from "../src/telegram/poller.ts";
import { ensurePoller, assumeOwnership, routerStartupDecision, globalLockFile } from "../src/telegram/runtime.ts";
import { routerDirForToken, readCentralOffset, writeCentralOffset, readMigration, claimChat, resolveChat } from "../src/telegram/registry.ts";
import { acquireLock, refreshLockIfOwner, readLock } from "../src/telegram/lock.ts";


const REPO = path.resolve(fileURLToPath(import.meta.url), "../..");
const PORT = 9629 + Math.floor(Math.random() * 500); // its own port — no collisions
let failures = 0;
const check = (name, cond, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? ` — ${extra}` : ""}`);
  if (!cond) failures++;
};
const mkCwd = () => fs.mkdtempSync(path.join(os.tmpdir(), "mux-tg-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── A. shared: allowlist (only explizit konfiguriert, never „last aktiv") ────
{
  const cwd = mkCwd();
  const saved = { a: process.env.TELEGRAM_ALLOWED_CHATS, c: process.env.TELEGRAM_CHAT_ID };
  process.env.TELEGRAM_CHAT_ID = "-100";
  delete process.env.TELEGRAM_ALLOWED_CHATS;
  check("ALLOW: the default target (TELEGRAM_CHAT_ID) is allowed", isChatAllowed(cwd, "-100"));
  check("ALLOW: unknown chat not allowed", !isChatAllowed(cwd, "-200"));
  check("ALLOW: no auto-join into another chat", !isChatAllowed(cwd, String(Date.now())));
  process.env.TELEGRAM_ALLOWED_CHATS = "-100,-200";
  check("ALLOW: TELEGRAM_ALLOWED_CHATS extends the allowlist", isChatAllowed(cwd, "-200"));
  const r = addChatToAllowlist(cwd, "-300");
  check("ALLOW: confirm writes the allowlist file", r.ok && isChatAllowed(cwd, "-300"));
  check("ALLOW: the allowlist file content", JSON.parse(fs.readFileSync(path.join(cwd, ".mux/telegram-allowlist.json"), "utf8")).chats.includes("-300"));
  check("ALLOW: invalid chat_id rejected", addChatToAllowlist(cwd, "  ").ok === false && addChatToAllowlist(cwd, "a b").ok === false);
  check("ALLOW: allowedChats is deduplicated", allowedChats(cwd).filter((x) => x === "-100").length === 1);
  if (saved.a === undefined) delete process.env.TELEGRAM_ALLOWED_CHATS; else process.env.TELEGRAM_ALLOWED_CHATS = saved.a;
  if (saved.c === undefined) delete process.env.TELEGRAM_CHAT_ID; else process.env.TELEGRAM_CHAT_ID = saved.c;
}

// ─── B. shared: replies are chat-scoped (a message_id is unique per chat only) ────────
{
  const cwd = mkCwd();
  recordReply(cwd, "111", "5");
  check("REPLIES: resolve in the right chat", resolveReply(cwd, "111", "5") === "111");
  check("REPLIES: no guessing across chats", resolveReply(cwd, "222", "5") === null);
  check("REPLIES: unknown message_id → null", resolveReply(cwd, "111", "6") === null);
  recordReply(cwd, "111", "5"); // Idempotenz
  check("REPLIES: record idempotent", resolveReply(cwd, "111", "5") === "111");
}

// ─── C. shared: pairing (expiry/consume/peek) ─────────────────────────────────
{
  const cwd = mkCwd();
  const { token } = createPairing(cwd);
  check("PAIRING: peek is true with a fresh token", peekPairing(cwd, token) === true);
  check("PAIRING: consume is true exactly once", consumePairing(cwd, token) === true);
  check("PAIRING: peek after consume false", peekPairing(cwd, token) === false);
  check("PAIRING: a second consume is false", consumePairing(cwd, token) === false);
  const { token: t2 } = createPairing(cwd, -1); // expired
  check("PAIRING: expired → peek false", peekPairing(cwd, t2) === false);
  check("PAIRING: expired → consume false", consumePairing(cwd, t2) === false);
  check("PAIRING: a wrong token → peek false", peekPairing(cwd, "nope") === false);
  check("REDACT: redactSecret replaces the token", redactSecret("S3CRET", "x S3CRET y").includes("[redacted]") && !redactSecret("S3CRET", "x S3CRET y").includes("S3CRET"));
  check("HASH: tokenHash is deterministic + short", tokenHash("T") === tokenHash("T") && tokenHash("T").length === 16);
}

// ─── D. poller: offset/dedup over two passes + channel posts ─────────────
{
  const cwd = mkCwd();
  process.env.TELEGRAM_ALLOWED_CHATS = "111,-100ch";
  const ingressBodies  = [];
  const mkFetch = (updates ) => async (url, init) => {
    const u = String(url);
    if (u.includes("/getUpdates")) return { ok: true, json: async () => ({ ok: true, result: updates }) };
    if (u.includes("/ingress/telegram")) {
      ingressBodies.push(JSON.parse(String(init?.body ?? "{}")));
      return { ok: true, json: async () => ({ ok: true }) };
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  const updates = [
    { update_id: 5, message: { chat: { id: "111" }, from: { id: 1, username: "dom" }, message_id: 10, text: "hallo" } },
    { update_id: 6, channel_post: { chat: { id: "-100ch" }, message_id: 3, text: "channel info" } },
  ];
  const run1 = await pollTelegramUpdates({ cwd, token: "T", fetchImpl: mkFetch(updates), serverUrl: "http://x" });
  check("POLLER: run1 delivered 2", run1.ok && run1.delivered === 2, JSON.stringify(run1));
  check("POLLER: nextOffset = uid+1 is persisted (7)", run1.nextOffset === 7 && JSON.parse(fs.readFileSync(path.join(cwd, ".mux/telegram-offset.json"), "utf8")).offset === 7);
  check("POLLER: the ingress id is deterministic tg-<update_id>", ingressBodies[0]?.id === "tg-5" && ingressBodies[1]?.id === "tg-6");
  check("POLLER: the channel_flag in the frame", ingressBodies[0]?.telegram?.is_channel_post === false && ingressBodies[1]?.telegram?.is_channel_post === true);
  check("POLLER: inbound text carries context (chat/message/sender)", /\[Telegram\] chat 111 · message 10 · from dom/.test(ingressBodies[0]?.text ?? "") && /channel post/.test(ingressBodies[1]?.text ?? ""));
  check("POLLER: the replies mapping is written (chat-scoped)", resolveReply(cwd, "111", "10") === "111");

  // Run 2: dieselben Updates again geliefert → alles Dedup, no new Versand.
  ingressBodies.length = 0;
  const run2 = await pollTelegramUpdates({ cwd, token: "T", fetchImpl: mkFetch(updates), serverUrl: "http://x" });
  check("POLLER: run2 skips everything (dedup uid < nextOffset)", run2.ok && run2.delivered === 0 && run2.skipped === 2 && run2.nextOffset === 7);
  check("POLLER: run2 sends no new ingress", ingressBodies.length === 0);
  delete process.env.TELEGRAM_ALLOWED_CHATS;
}

// ─── E. poller: the pairing exception + a retry on failure (the token stays open) ─────────
{
  const cwd = mkCwd();
  const { token } = createPairing(cwd);
  const start = { update_id: 9, message: { chat: { id: "999" }, from: { id: 2 }, message_id: 40, text: `/start ${token}` } };
  const failFetch = async (url) => {
    const u = String(url);
    if (u.includes("/getUpdates")) return { ok: true, json: async () => ({ ok: true, result: [start] }) };
    return { ok: false, json: async () => ({ ok: false }) }; // ingress down
  };
  const r1 = await pollTelegramUpdates({ cwd, token: "T", fetchImpl: failFetch, serverUrl: "http://x" });
  check("PAIRING-RUN: an ingress failure → ok:false", r1.ok === false);
check("PAIRING-RUN: the token is NOT consumed (retry possible)", peekPairing(cwd, token) === true);
  check("PAIRING-RUN: no offset is written (no file)", !fs.existsSync(path.join(cwd, ".mux/telegram-offset.json")));

  let sentProposal = "";
  const okFetch = async (url, init) => {
    const u = String(url);
    if (u.includes("/getUpdates")) return { ok: true, json: async () => ({ ok: true, result: [start] }) };
    sentProposal = JSON.parse(String(init?.body ?? "{}")).text ?? "";
    return { ok: true, json: async () => ({ ok: true }) };
  };
  const r2 = await pollTelegramUpdates({ cwd, token: "T", fetchImpl: okFetch, serverUrl: "http://x" });
  check("PAIRING-RUN: a retry delivers the proposal", r2.ok && r2.delivered === 1 && /pairing/i.test(sentProposal) && sentProposal.includes("999"));
  check("PAIRING-RUN: the token is consumed after success", peekPairing(cwd, token) === false);
  const pdoc = JSON.parse(fs.readFileSync(path.join(cwd, ".mux/telegram-pairing.json"), "utf8"));
  check("PAIRING-RUN: the proposal is marked pending+chatId", pdoc.pending === true && pdoc.chatId === "999");
  check("PAIRING-RUN: confirmPairing runs exactly once + the chat is bound",
    confirmPairing(cwd, "999").ok === true && confirmPairing(cwd, "999").ok === false && confirmPairing(cwd, "998").ok === false);

  // A wrong token from an unknown chat → dropped, the pairing stays untouched.
  const { token: tk2 } = createPairing(cwd);
  const wrong = { update_id: 10, message: { chat: { id: "998" }, from: { id: 3 }, message_id: 41, text: "/start totally-wrong" } };
  const r3 = await pollTelegramUpdates({ cwd, token: "T", fetchImpl: (async (url) => {
    const u = String(url);
    if (u.includes("/getUpdates")) return { ok: true, json: async () => ({ ok: true, result: [wrong] }) };
    throw new Error("ingress should not be called");
  }), serverUrl: "http://x" });
  check("PAIRING-RUN: a wrong token → skip, no ingress", r3.ok && r3.skipped === 1 && r3.delivered === 0);
  check("PAIRING-RUN: a valid token stays open", peekPairing(cwd, tk2) === true);
}

// ─── E2. poller: pairing token BEFORE the allowlist (a valid token for any chat) ─
{
  const cwd = mkCwd();
  process.env.TELEGRAM_ALLOWED_CHATS = "-100"; // Default-Chat already allowlistet
  const harness = (updates, ingressOk = true) => {
    const bodies = [];
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.includes("/getUpdates")) return { ok: true, json: async () => ({ ok: true, result: updates }) };
      bodies.push(JSON.parse(String(init?.body ?? "{}")));
      return ingressOk ? { ok: true, json: async () => ({ ok: true }) } : { ok: false, json: async () => ({ ok: false }) };
    };
    return { bodies, fetchImpl };
  };
  const startMsg = (chatId, token, uid) =>
    ({ update_id: uid, message: { chat: { id: chatId }, from: { id: 1 }, message_id: uid, text: `/start ${token}` } });

  // 1. Allowlisteter Chat + valid Token → PROPOSAL (no normaler Frame) + pending.
  const { token } = createPairing(cwd);
  let h = harness([startMsg("-100", token, 20)], true);
  let r = await pollTelegramUpdates({ cwd, token: "T", fetchImpl: h.fetchImpl, serverUrl: "http://x" });
  check("PAIR-ORDER: an allowlisted chat + a valid token → a proposal, no normal frame",
    r.delivered === 1 && h.bodies[0]?.text?.startsWith("[Telegram pairing]") && !String(h.bodies[0]?.text ?? "").startsWith("[Telegram] chat"));
  const st = readPairingState(cwd);
  check("PAIR-ORDER: the proposal → pending + chatId, the token consumed",
    st?.pending === true && st?.chatId === "-100" && st?.consumed === true);

  // 2. Confirm stays Pflicht: confirmPairing bindet the Workspace-Chat.
  check("PAIR-ORDER: confirmPairing works after the proposal", confirmPairing(cwd, "-100", "sp-e2").ok === true);

  // 3. Unbekannter Chat + valid Token → Proposal (as before).
  const cwd2 = mkCwd();
  const { token: t2 } = createPairing(cwd2);
  h = harness([startMsg("999", t2, 21)]);
  r = await pollTelegramUpdates({ cwd: cwd2, token: "T", fetchImpl: h.fetchImpl, serverUrl: "http://x" });
  check("PAIR-ORDER: an unknown chat + a valid token → a proposal", r.delivered === 1 && h.bodies[0]?.text?.startsWith("[Telegram pairing]"));

  // 4. Allowlisted + an invalid token → a normal message (policy as before).
  const cwd3 = mkCwd();
  createPairing(cwd3); // valid entry existiert, Token matcht but not
  h = harness([{ update_id: 22, message: { chat: { id: "-100" }, from: { id: 1 }, message_id: 5, text: "/start wrong-token" } }]);
  r = await pollTelegramUpdates({ cwd: cwd3, token: "T", fetchImpl: h.fetchImpl, serverUrl: "http://x" });
  check("PAIR-ORDER: allowlisted + an invalid token → a normal message",
    r.delivered === 1 && String(h.bodies[0]?.text ?? "").startsWith("[Telegram] chat -100"));

  // 5. Unknown + invalid Token → skip (Policy as before).
  const cwd4 = mkCwd();
  createPairing(cwd4);
  h = harness([{ update_id: 23, message: { chat: { id: "998" }, from: { id: 1 }, message_id: 6, text: "/start wrong-token" } }]);
  r = await pollTelegramUpdates({ cwd: cwd4, token: "T", fetchImpl: h.fetchImpl, serverUrl: "http://x" });
  check("PAIR-ORDER: unknown + an invalid token → skip", r.delivered === 0 && r.skipped === 1);

  // 6. An ingress failure → the token stays open, the offset stands, a retry delivers the proposal.
  const cwd5 = mkCwd();
  const { token: t5 } = createPairing(cwd5);
  h = harness([startMsg("-100", t5, 24)], false);
  r = await pollTelegramUpdates({ cwd: cwd5, token: "T", fetchImpl: h.fetchImpl, serverUrl: "http://x" });
  check("PAIR-ORDER: an ingress failure → ok:false, the token open, offset 0",
    r.ok === false && peekPairing(cwd5, t5) === true && r.nextOffset === 0);
  h = harness([startMsg("-100", t5, 24)], true);
  r = await pollTelegramUpdates({ cwd: cwd5, token: "T", fetchImpl: h.fetchImpl, serverUrl: "http://x" });
  check("PAIR-ORDER: a retry after a failure → the proposal is delivered", r.delivered === 1 && peekPairing(cwd5, t5) === false);

  delete process.env.TELEGRAM_ALLOWED_CHATS;
}

// ─── F. locks: konkurrierende Starter + Ownership-Verlust ─────────────────────
{
  const cwd = mkCwd();
  const file = path.join(cwd, ".mux/test.lock");
  const a = acquireLock(file, { pid: process.pid, ts: Date.now(), cwd });
  check("LOCK: the first starter wins (O_EXCL)", a.acquired === true);
  const b = acquireLock(file, { pid: process.pid + 1, ts: Date.now(), cwd });
  check("LOCK: a second competing starter loses", b.acquired === false && b.holder?.pid === process.pid);
  check("LOCK: lost ownership → refresh false, the lock is untouched",
    refreshLockIfOwner(file, process.pid + 1) === false && readLock(file)?.pid === process.pid);
  check("LOCK: an owner refresh is true", refreshLockIfOwner(file, process.pid) === true);
  // stale takeover: Pid tot → acquire applies zu.
  const dead = path.join(cwd, ".mux/dead.lock");
  fs.writeFileSync(dead, JSON.stringify({ pid: 999999, ts: Date.now() - 10 * 60_000 }));
  const t = acquireLock(dead, { pid: process.pid, ts: Date.now() }, () => false);
  check("LOCK: stale (pid dead) → takeover", t.acquired === true);
}

// ─── G. ensurePoller: router ownership (one consumer per token) ───────────────
{
  const cwd = mkCwd();
  const lockDir = mkCwd();
  const saved = { poll: process.env.TELEGRAM_POLL, tok: process.env.TELEGRAM_BOT_TOKEN };
  process.env.TELEGRAM_BOT_TOKEN = "TESTTOKEN";
  delete process.env.TELEGRAM_POLL;
  check("ENSURE: without Opt-in → ok:false", ensurePoller(cwd, { lockDir }).ok === false);
  process.env.TELEGRAM_POLL = "1";
  const glob = (t) => path.join(lockDir, `${tokenHash(t)}.lock`);

  // 1) Lebender LEGACY-Holder (alter Workspace-Poller) → Router starts NOT.
  fs.writeFileSync(glob("TESTTOKEN"), JSON.stringify({ pid: 54321, ts: Date.now(), cwd: "/other/workspace", role: "poller" }));
  const legacyRes = ensurePoller(cwd, { lockDir, pidAlive: (p) => p === 54321 });
  check("ENSURE: live legacy poller → refusal with migration diagnosis",
    legacyRes.ok === false && /legacy workspace poller/i.test(legacyRes.error ?? "") && /restart the pi sessions/i.test(legacyRes.error ?? ""), legacyRes.error);
  check("ENSURE: a legacy refusal creates no router spawn", !fs.existsSync(path.join(cwd, ".mux", "telegram-poller.lock")));

  // 2) Alter (Pid toter) Legacy-Holder → Router starts and meldt the M1-Quelle.
  let spawnEnv = null;
  const res2 = ensurePoller(cwd, { lockDir, pidAlive: () => false, spawnImpl: (_c, _a, o) => { spawnEnv = o?.env; return { on() {}, unref() {} }; } });
  check("ENSURE: a dead legacy holder → the router is spawned", res2.ok === true && res2.spawned === true && res2.migrated === true);
  check("ENSURE: router mode + legacy cwd passed to the child", spawnEnv?.MUX_TG_MODE === "router" && spawnEnv.MUX_TG_LEGACY_CWD === "/other/workspace");
  const lockDoc = JSON.parse(fs.readFileSync(glob("TESTTOKEN"), "utf8"));
  check("ENSURE: the global lock is the starter in router mode", lockDoc.role === "starter" && lockDoc.mode === "router");
  check("ENSURE: the workspace in the registry (token dir, space + routeTo)", (() => {
    const reg = JSON.parse(fs.readFileSync(path.join(routerDirForToken("TESTTOKEN", lockDir), "registry.json"), "utf8"));
    const entry = Object.values(reg.workspaces)[0];
    return entry?.cwd === path.resolve(cwd) && !!entry.routeTo;
  })());

  // 3) A live router in ANOTHER workspace with the same token → already (no second consumer).
  const cwd2 = mkCwd();
  const res3 = ensurePoller(cwd2, { lockDir, token: "TESTTOKEN", pidAlive: () => true, spawnImpl: () => { throw new Error("must not spawn"); } });
  check("ENSURE: a router from another workspace is alive → already, no spawn", res3.ok === true && res3.already === true);
  check("ENSURE: an already registered workspace is caught up", (() => {
    const reg = JSON.parse(fs.readFileSync(path.join(routerDirForToken("TESTTOKEN", lockDir), "registry.json"), "utf8"));
    return Object.values(reg.workspaces).some((w) => w.cwd === path.resolve(cwd2));
  })());

  // 4) A spawn error → the global lock is free again.
  const cwd3 = mkCwd();
  const res4 = ensurePoller(cwd3, { lockDir, token: "TESTTOKEN3", spawnImpl: () => { throw new Error("boom"); } });
  check("ENSURE: spawn failure → ok:false", res4.ok === false);
  check("ENSURE: spawn failure → the router lock is cleaned up", !fs.existsSync(glob("TESTTOKEN3")));

  // 5) assumeOwnership: handoff ONLY with a lock explicitly marked as starter.
  const cwd4 = mkCwd();
  const sleeper = spawn("sleep", ["5"]);
  process.chdir(cwd4);
  fs.mkdirSync(path.join(cwd4, ".mux"), { recursive: true });
  const lf = path.join(cwd4, ".mux/manual.lock");
  fs.writeFileSync(lf, JSON.stringify({ pid: sleeper.pid, ts: Date.now(), cwd: path.resolve(cwd4), role: "poller" }));
  check("LOCKS: a manual starter in the same cwd (role poller) → no handoff", assumeOwnership(lf) === false);
  fs.writeFileSync(lf, JSON.stringify({ pid: sleeper.pid, ts: Date.now(), cwd: path.resolve(cwd4), role: "starter" }));
  check("LOCKS: a starter lock in the same cwd → handoff", assumeOwnership(lf) === true);
  const own = JSON.parse(fs.readFileSync(lf, "utf8"));
  check("LOCKS: the handoff writes the own pid + role poller", own.pid === process.pid && own.role === "poller");
  sleeper.kill();
  process.chdir(REPO);
  if (saved.poll === undefined) delete process.env.TELEGRAM_POLL; else process.env.TELEGRAM_POLL = saved.poll;
  if (saved.tok === undefined) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = saved.tok;
}

// ─── G3. Review B7/C8/C10: Token-Isolation, Lock-Handoff, Registry-error ─────
{
  const lockDir = mkCwd();
  // B7: registry/offset/state per token (the same base, different hashes).
  const d1 = routerDirForToken("TOKEN-ONE", lockDir);
  const d2 = routerDirForToken("TOKEN-TWO", lockDir);
  check("TOKEN-ISO: the registry dirs differ per token", d1 !== d2 && d1.startsWith(lockDir) && d2.startsWith(lockDir));
  claimChat("/w/a", { space: "sp-a", chatId: "-100", kind: "group", source: "group-binding" }, d1);
  claimChat("/w/b", { space: "sp-b", chatId: "-100", kind: "group", source: "group-binding" }, d2);
  check("TOKEN-ISO: the claims do not collide (the same chat, two tokens)",
    resolveChat("-100", d1).space === "sp-a" && resolveChat("-100", d2).space === "sp-b");
  writeCentralOffset(111, d1); writeCentralOffset(222, d2);
  check("TOKEN-ISO: the central offsets are separate", readCentralOffset(d1) === 111 && readCentralOffset(d2) === 222);

  // C8: assumeOwnership with role — handoff for the starter AND a matching role.
  const cwd = mkCwd();
  const sleeper = spawn("sleep", ["5"]);
  const lf = path.join(cwd, ".mux", "router.lock");
  fs.mkdirSync(path.join(cwd, ".mux"), { recursive: true });
  process.chdir(cwd);
  fs.writeFileSync(lf, JSON.stringify({ pid: sleeper.pid, ts: Date.now(), cwd: path.resolve(cwd), role: "starter", mode: "router" }));
  check("LOCK-ROLE: a starter(router) lock → handoff as router", assumeOwnership(lf, "router") === true);
  check("LOCK-ROLE: the handoff writes role/mode router", (() => { const d = JSON.parse(fs.readFileSync(lf, "utf8")); return d.role === "router" && d.mode === "router" && d.pid === process.pid; })());
  fs.writeFileSync(lf, JSON.stringify({ pid: sleeper.pid, ts: Date.now(), cwd: path.resolve(cwd), role: "starter", mode: "poller" }));
  check("LOCK-ROLE: a starter(poller) lock with the router handoff → false", assumeOwnership(lf, "router") === false);
  fs.writeFileSync(lf, JSON.stringify({ pid: sleeper.pid, ts: Date.now(), cwd: path.resolve(cwd), role: "poller" }));
  check("LOCK-ROLE: a manual poller lock without a starter marker → no handoff (legacy case)", assumeOwnership(lf, "poller") === false);
  fs.writeFileSync(lf, JSON.stringify({ pid: sleeper.pid, ts: Date.now(), cwd: path.resolve(cwd), role: "starter" }));
  check("LOCK-ROLE: a legacy starter without mode → handoff as poller", assumeOwnership(lf, "poller") === true);
  sleeper.kill();
  process.chdir(REPO);

  // C10: Registry-error ⇒ no Router-Start.
  const cwd2 = mkCwd();
  const res = ensurePoller(cwd2, { lockDir, token: "TOKEN-REG", pidAlive: () => false, registerImpl: () => false, spawnImpl: () => { throw new Error("spawn must not run"); } });
  check("REG-ERR: registration failure → no start, clear message", res.ok === false && /Registry registration failed/.test(res.error ?? ""), res.error);
  const res2 = ensurePoller(cwd2, { lockDir, token: "TOKEN-REG2", pidAlive: () => false, claimSyncImpl: () => { throw new Error("claims kaputt"); }, spawnImpl: () => { throw new Error("x"); } });
  check("REG-ERR: claim mirroring error (exception) → no start", res2.ok === false && /Claim mirroring failed/.test(res2.error ?? ""));
  const res3 = ensurePoller(mkCwd(), { lockDir, token: "TOKEN-REG3", pidAlive: () => false, claimSyncImpl: () => ({ error: "group claim failed for -700" }), spawnImpl: () => { throw new Error("x"); } });
  check("REG-ERR: the claim mirror returns the error as a value → no start", res3.ok === false && /group claim failed/.test(res3.error ?? ""), res3.error);

  // the child gets the token directory explicitly + the log lives there.
  const cwd3 = mkCwd();
  let env = null;
  ensurePoller(cwd3, { lockDir, token: "TOKEN-ENV", pidAlive: () => false, spawnImpl: (_c, _a, o) => { env = o?.env; return { on() {}, unref() {} }; } });
  check("TOKEN-ISO: the child receives the lock base AND the token registry dir",
    env?.MUX_TELEGRAM_LOCK_DIR === lockDir && env?.MUX_TELEGRAM_ROUTER_DIR === routerDirForToken("TOKEN-ENV", lockDir));
  check("TOKEN-ISO: the router log per token (not in the first workspace)", fs.existsSync(path.join(routerDirForToken("TOKEN-ENV", lockDir), "router.log")));
}

// ─── G4. Review C9: zentraler Offset before persistenter Migration ───────────────
{
  const dir = mkCwd();
  const legacy = mkCwd();
  fs.mkdirSync(path.join(legacy, ".mux"), { recursive: true });
  fs.writeFileSync(path.join(legacy, ".mux/telegram-offset.json"), JSON.stringify({ offset: 300 }));
  // Restart after skip-backlog: zentraler Offset gewinnt, Migration wirkt not again.
  applySkip(dir);
  writeCentralOffset(500, dir);
  const r1 = routerStartupDecision({ dir, legacyCwd: legacy, migrationMode: "skip-backlog" });
  check("OFFSET-RESTART: the central offset after a skip takes precedence (no new skip)", r1.ok === true && r1.offset === 500 && r1.source === "central");
  // Restart after replay.
  const dir2 = mkCwd();
  applyReplay(dir2);
  writeCentralOffset(42, dir2);
  const r2 = routerStartupDecision({ dir: dir2, migrationMode: "replay" });
  check("OFFSET-RESTART: the central offset after a replay takes precedence", r2.ok === true && r2.offset === 42);
  check("OFFSET-RESTART: an existing decision is not overwritten", readMigration(dir2).offset === 0);
  // Without zentralen Offset applies the Migration as before.
  const dir3 = mkCwd();
  const r3 = routerStartupDecision({ dir: dir3, legacyCwd: legacy, migrationMode: "replay" });
  check("OFFSET-INITIAL: without a central offset → a migration decision", r3.ok === true && r3.offset === 0 && r3.source === "migration");
}
// ─── G6. MUX_TG_MODE is derived from the environment and passed through
//      (dokumentierter Rollback `MUX_TG_MODE=legacy-poller`), Holder-Check is
//      mode-aware: router ⇔ poller never parallel. ───────────────────────────────
{
  const lockDir = mkCwd();
  const cwd = mkCwd();
  const TOK = "MODE-LEGACY";
  const savedMode = process.env.MUX_TG_MODE;
  const savedPoll = process.env.TELEGRAM_POLL;
  process.env.TELEGRAM_POLL = "1";
  process.env.MUX_TG_MODE = "legacy-poller";
  let env = null;
  const res = ensurePoller(cwd, { lockDir, token: TOK, pidAlive: () => false,
    spawnImpl: (_c, _a, o) => { env = o?.env; return { on() {}, unref() {} }; } });
  const globLegacy = path.join(lockDir, `${tokenHash(TOK)}.lock`);
  check("MODE: MUX_TG_MODE=legacy-poller → a spawn with the same mode (no hard-coded 'router')",
    res.ok === true && res.spawned === true && env?.MUX_TG_MODE === "legacy-poller", res.error ?? "");
  const legacyDoc = JSON.parse(fs.readFileSync(globLegacy, "utf8"));
  check("MODE: the starter lock carries mode=poller", legacyDoc.role === "starter" && legacyDoc.mode === "poller");
  check("MODE: the child gets the lock base (not the registry dir)",
    env?.MUX_TELEGRAM_LOCK_DIR === lockDir && env?.MUX_TELEGRAM_ROUTER_DIR === routerDirForToken(TOK, lockDir));

  // Child-Handoff: the Legacy-Loop takes over a starter(poller) lock with a matching cwd.
  const sleeper = spawn("sleep", ["5"]);
  fs.writeFileSync(globLegacy, JSON.stringify({ pid: sleeper.pid, ts: Date.now(), cwd: path.resolve(cwd), role: "starter", mode: "poller" }));
  process.chdir(cwd);
  check("MODE-LEGACY: a foreign router-mode handoff is rejected", assumeOwnership(globLegacy, "router") === false);
  check("MODE-LEGACY: a starter(poller) lock → handoff as poller", assumeOwnership(globLegacy, "poller") === true);
  process.chdir(REPO);
  sleeper.kill();

  // A live legacy holder (another workspace) ⇒ a second legacy poller is refused.
  fs.writeFileSync(globLegacy, JSON.stringify({ pid: 54321, ts: Date.now(), cwd: "/other/ws", role: "starter", mode: "poller" }));
  const r2 = ensurePoller(mkCwd(), { lockDir, token: TOK, pidAlive: (p) => p === 54321, spawnImpl: () => { throw new Error("spawn must not run"); } });
  check("MODE: a second legacy poller (another workspace) → refused", r2.ok === false && /refused|parallel/.test(r2.error ?? ""), r2.error ?? "");

  // A live ROUTER (another workspace) + MUX_TG_MODE=legacy-poller ⇒ refused.
  const g2 = path.join(lockDir, `${tokenHash("MODE-ROUTER")}.lock`);
  fs.writeFileSync(g2, JSON.stringify({ pid: 54322, ts: Date.now(), cwd: "/other/ws", role: "router", mode: "router" }));
  const r3 = ensurePoller(mkCwd(), { lockDir, token: "MODE-ROUTER", pidAlive: (p) => p === 54322, spawnImpl: () => { throw new Error("spawn must not run"); } });
  check("MODE: live router blocks the legacy poller (opposite direction)",
    r3.ok === false && /shared router is already running/i.test(r3.error ?? ""), r3.error ?? "");

  // The same mode (router) + the same workspace ⇒ already (no second consumer).
  fs.writeFileSync(g2, JSON.stringify({ pid: 54322, ts: Date.now(), cwd: path.resolve(cwd), role: "router", mode: "router" }));
  process.env.MUX_TG_MODE = "router";
  const r4 = ensurePoller(cwd, { lockDir, token: "MODE-ROUTER", pidAlive: () => true, spawnImpl: () => { throw new Error("spawn must not run"); } });
  check("MODE: the same workspace + the same mode → already", r4.ok === true && r4.already === true, JSON.stringify(r4));

  // Without MUX_TG_MODE ⇒ Router (dokumentierter Default), unchanged.
  delete process.env.MUX_TG_MODE;
  let env2 = null;
  const r5 = ensurePoller(mkCwd(), { lockDir, token: "MODE-DEFAULT", pidAlive: () => false,
    spawnImpl: (_c, _a, o) => { env2 = o?.env; return { on() {}, unref() {} }; } });
  check("MODE: the default without env → router", r5.ok === true && r5.spawned === true && env2?.MUX_TG_MODE === "router", r5.error ?? "");
  if (savedMode === undefined) delete process.env.MUX_TG_MODE; else process.env.MUX_TG_MODE = savedMode;
  if (savedPoll === undefined) delete process.env.TELEGRAM_POLL; else process.env.TELEGRAM_POLL = savedPoll;
}

// ─── G5. lock path parity: the starter (parent) and the router (child) must
//      guard exactly the SAME global lock. Previously the child
//      used MUX_TELEGRAM_LOCK_DIR = the registry dir and locked <base>/<hash>/<hash>.lock
//      ⇒ both could acquire it after exit and two consumers could run. ────────
{
  const lockDir = mkCwd();
  const cwd = mkCwd();
  const TOK = "LOCKPARITY";
  let env = null;
  const res = ensurePoller(cwd, { lockDir, token: TOK, pidAlive: () => false,
    spawnImpl: (_c, _a, o) => { env = o?.env; return { on() {}, unref() {} }; } });
  check("LOCK-PARITY: the starter has spawned", res.ok === true && res.spawned === true, res.error ?? "");
  const parentLock = path.join(lockDir, `${tokenHash(TOK)}.lock`);
  check("LOCK-PARITY: the parent lock is created", fs.existsSync(parentLock));
  // The child lock = EXACTLY the computation from routerLoop() (globalLockFile
  // with the lock base from the child env), no comparison of env/registry paths.
  const childLock = globalLockFile(TOK, env?.MUX_TELEGRAM_LOCK_DIR?.trim() || undefined);
  check("LOCK-PARITY: the child lock == the parent lock", childLock === parentLock, `parent=${parentLock} child=${childLock}`);
  const lockFiles = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith(".lock")) lockFiles.push(p); } };
  walk(lockDir);
  check("LOCK-PARITY: exactly one lock file under the base (no nested <hash>/<hash>.lock)",
    lockFiles.length === 1 && lockFiles[0] === parentLock, lockFiles.join(","));
  // Verhalten: as long as the parent holds it, the child must not be able to
// acquire the SAME path (otherwise a second consumer exists).
  const childAcq = acquireLock(childLock, { pid: 999999, ts: Date.now(), role: "router", mode: "router" });
  check("LOCK-PARITY: the child does NOT win the lock held by the parent", childAcq.acquired === false, childAcq.reason ?? "");
  // Registry/offset/state stay per token — separate from the lock base.
  check("LOCK-PARITY: the lock base and the router dir are separate variables",
    env?.MUX_TELEGRAM_LOCK_DIR === lockDir && env?.MUX_TELEGRAM_ROUTER_DIR === routerDirForToken(TOK, lockDir),
    `lock=${env?.MUX_TELEGRAM_LOCK_DIR} reg=${env?.MUX_TELEGRAM_ROUTER_DIR}`);
}

function applySkip(dir) { const { applyOffsetMigration } = registryMod; applyOffsetMigration("skip-backlog", { dir }); }
function applyReplay(dir) { const { applyOffsetMigration } = registryMod; applyOffsetMigration("replay", { dir }); }
import * as registryMod from "../src/telegram/registry.ts";

// ─── G2. routerStartupDecision: M1 takeover, M2 fail-closed ────────────────
{
  const lockDir = mkCwd();
  const legacyWs = mkCwd();
  fs.mkdirSync(path.join(legacyWs, ".mux"), { recursive: true });
  fs.writeFileSync(path.join(legacyWs, ".mux/telegram-offset.json"), JSON.stringify({ offset: 555 }));
  const m1 = routerStartupDecision({ dir: lockDir, legacyCwd: legacyWs });
  check("ROUTER-START: M1 takes over the legacy holder offset exactly", m1.ok === true && m1.offset === 555 && m1.source === "legacy-holder");
  const m2 = routerStartupDecision({ dir: mkCwd(), legacyCwd: null });
  check("ROUTER-START: M2 without a holder/decision → fail-closed", m2.ok === false && m2.reason === "migration-required");
  const m3 = routerStartupDecision({ dir: lockDir, legacyCwd: legacyWs, migrationMode: "replay" });
  check("ROUTER-START: an explicit decision takes precedence (replay → 0)", m3.ok === true && m3.offset === 0);
  const bad = routerStartupDecision({ dir: mkCwd(), migrationMode: "unsinn" });
  check("ROUTER-START: an unknown mode → stays fail-closed", bad.ok === false);
}

// ─── I. ingress: the real server.ts — routing/offline/error/family/ambiguity ───
{
  const server = spawn(process.execPath, [path.join(REPO, "src/server.ts")], {
    env: { ...process.env, MUX_PORT: String(PORT) }, cwd: REPO, stdio: ["ignore", "pipe", "pipe"],
  });
  const url = `http://127.0.0.1:${PORT}`;
  try {
    // Warten until healthy.
    let up = false;
    for (let i = 0; i < 40 && !up; i++) { try { up = (await fetch(`${url}/healthz`)).ok; } catch { await sleep(150); } }
    check("INGRESS: the server is healthy", up);

    const sse = (name, uuid, parent) => {
      const frames  = [];
      const ac = new AbortController();
      fetch(`${url}/events?uuid=${uuid}&name=${name}${parent ? `&parent=${parent}` : ""}`, { signal: ac.signal })
        .then(async (res) => {
          const reader = (res).body.getReader(); const dec = new TextDecoder(); let buf = "";
          for (;;) {
            const { done, value } = await reader.read(); if (done) break;
            buf += dec.decode(value, { stream: true });
            let i;
            while ((i = buf.indexOf("\n\n")) !== -1) {
              const raw = buf.slice(0, i); buf = buf.slice(i + 2);
              for (const line of raw.split("\n")) if (line.startsWith("data: ")) frames.push(JSON.parse(line.slice(6)));
            }
          }
        }).catch(() => {});
      return { frames, close: () => ac.abort() };
    };
    const post = async (body) => {
      const r = await fetch(`${url}/ingress/telegram`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return { status: r.status, data: await r.json().catch(() => null) };
    };
    const base = { id: "tg-1", to: "alpha", text: "[Telegram] chat 1 · message 1 · from dom\n\nhello", telegram: { chat_id: "1", message_id: "1" } };

    const a = sse("alpha", "aaaaaaaa-0000-0000-0000-000000000001");
    for (let i = 0; i < 20; i++) { const s = await (await fetch(`${url}/sessions`)).json(); if (s.sessions.some((x) => x.name === "alpha")) break; await sleep(100); }

    // 1) unambiguous target resolution → frame with telegram metadata.
    let resp = await post(base);
    check("INGRESS: an unambiguous target → 200 delivered", resp.status === 200 && resp.data?.delivered?.length === 1);
    await sleep(200);
    check("INGRESS: the frame carries telegram metadata", a.frames.some((f) => f.id === "tg-1" && f.telegram?.chat_id === "1" && f.from === "telegram"));

    // 2) Family-Block: target with parent → 403, never still.
    const w = sse("worker", "bbbbbbbb-0000-0000-0000-000000000002", "orchestrator");
    for (let i = 0; i < 20; i++) { const s = await (await fetch(`${url}/sessions`)).json(); if (s.sessions.some((x) => x.name === "worker")) break; await sleep(100); }
    resp = await post({ ...base, id: "tg-2", to: "worker" });
    check("INGRESS: family filter blocks a target with parent → 403", resp.status === 403 && /Family filter blocks/.test(resp.data?.error ?? ""));

    // 3) Ambiguity: the prefix hits two targets → 409.
    const x1 = sse("xa", "cccccccc-0000-0000-0000-000000000003");
    const x2 = sse("xb", "dddddddd-0000-0000-0000-000000000004");
    for (let i = 0; i < 20; i++) { const s = await (await fetch(`${url}/sessions`)).json(); if (s.sessions.filter((x) => ["xa", "xb"].includes(x.name)).length === 2) break; await sleep(100); }
    resp = await post({ ...base, id: "tg-3", to: "x" });
    check("INGRESS: ambiguous → 409 with candidates", resp.status === 409 && Array.isArray(resp.data?.candidates));

    // 4) Payload validation → 400 with a clear message.
    resp = await post({ id: "tg-4", to: "alpha", text: "x" });
    check("INGRESS: a missing chat_id → 400", resp.status === 400 && /chat_id/.test(resp.data?.error ?? ""));
    resp = await post({ id: "", to: "alpha", text: "x", telegram: { chat_id: "1" } });
    check("INGRESS: a missing id → 400", resp.status === 400 && /id/.test(resp.data?.error ?? ""));

    // 5) Offline → Outbox (knownPeers) → Redelivery with SELBER id with the Reconnect.
    a.close(); w.close(); x1.close(); x2.close();
    await sleep(300);
    resp = await post({ ...base, id: "tg-5" });
    check("INGRESS: offline known Peer → queued", resp.status === 200 && resp.data?.queued === true && resp.data?.delivered?.length === 0);
    const a2 = sse("alpha", "aaaaaaaa-0000-0000-0000-000000000001");
    await sleep(400);
    check("INGRESS: an outbox redelivery with the same id", a2.frames.some((f) => f.id === "tg-5" && f.queued === true));
    a2.close();

    // 5b) Offline family block: peers with a parent are not reachable while offline (no enqueue).
    resp = await post({ ...base, id: "tg-5b", to: "worker" });
    check("INGRESS: an offline family block → 404 instead of an enqueue", resp.status === 404);

    // 6) Unknown target → 404.
    resp = await post({ ...base, id: "tg-6", to: "ghost" });
    check("INGRESS: an unknown target → 404", resp.status === 404);
  } finally {
    server.kill();
  }
}

console.log(failures === 0 ? "\nALL TELEGRAM TESTS PASSED" : `\n${failures} TELEGRAM TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
