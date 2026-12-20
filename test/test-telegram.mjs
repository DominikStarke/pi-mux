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
import { ensurePoller, assumeOwnership } from "../src/telegram/runtime.ts";
import { acquireLock, refreshLockIfOwner, readLock } from "../src/telegram/lock.ts";


const REPO = path.resolve(fileURLToPath(import.meta.url), "../..");
const PORT = 9629 + Math.floor(Math.random() * 500); // eigener Port — keine Kollisionen
let failures = 0;
const check = (name, cond, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? ` — ${extra}` : ""}`);
  if (!cond) failures++;
};
const mkCwd = () => fs.mkdtempSync(path.join(os.tmpdir(), "mux-tg-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── A. shared: allowlist (nur explizit konfiguriert, nie „zuletzt aktiv") ────
{
  const cwd = mkCwd();
  const saved = { a: process.env.TELEGRAM_ALLOWED_CHATS, c: process.env.TELEGRAM_CHAT_ID };
  process.env.TELEGRAM_CHAT_ID = "-100";
  delete process.env.TELEGRAM_ALLOWED_CHATS;
  check("ALLOW: Default-Ziel (TELEGRAM_CHAT_ID) erlaubt", isChatAllowed(cwd, "-100"));
  check("ALLOW: unbekannter Chat nicht erlaubt", !isChatAllowed(cwd, "-200"));
  check("ALLOW: kein Auto-Join über sonstigen Chat", !isChatAllowed(cwd, String(Date.now())));
  process.env.TELEGRAM_ALLOWED_CHATS = "-100,-200";
  check("ALLOW: TELEGRAM_ALLOWED_CHATS ergänzt", isChatAllowed(cwd, "-200"));
  const r = addChatToAllowlist(cwd, "-300");
  check("ALLOW: confirm schreibt allowlist-File", r.ok && isChatAllowed(cwd, "-300"));
  check("ALLOW: allowlist-File-Inhalt", JSON.parse(fs.readFileSync(path.join(cwd, ".mux/telegram-allowlist.json"), "utf8")).chats.includes("-300"));
  check("ALLOW: invalid chat_id abgelehnt", addChatToAllowlist(cwd, "  ").ok === false && addChatToAllowlist(cwd, "a b").ok === false);
  check("ALLOW: allowedChats dedupliziert", allowedChats(cwd).filter((x) => x === "-100").length === 1);
  if (saved.a === undefined) delete process.env.TELEGRAM_ALLOWED_CHATS; else process.env.TELEGRAM_ALLOWED_CHATS = saved.a;
  if (saved.c === undefined) delete process.env.TELEGRAM_CHAT_ID; else process.env.TELEGRAM_CHAT_ID = saved.c;
}

// ─── B. shared: replies chat-scope (message_id nur pro Chat eindeutig) ────────
{
  const cwd = mkCwd();
  recordReply(cwd, "111", "5");
  check("REPLIES: resolve im richtigen Chat", resolveReply(cwd, "111", "5") === "111");
  check("REPLIES: kein Raten über Chat-Grenze", resolveReply(cwd, "222", "5") === null);
  check("REPLIES: unbekannte message_id → null", resolveReply(cwd, "111", "6") === null);
  recordReply(cwd, "111", "5"); // Idempotenz
  check("REPLIES: record idempotent", resolveReply(cwd, "111", "5") === "111");
}

// ─── C. shared: pairing (expiry/consume/peek) ─────────────────────────────────
{
  const cwd = mkCwd();
  const { token } = createPairing(cwd);
  check("PAIRING: peek true bei frischem Token", peekPairing(cwd, token) === true);
  check("PAIRING: consume einmalig true", consumePairing(cwd, token) === true);
  check("PAIRING: peek nach consume false", peekPairing(cwd, token) === false);
  check("PAIRING: consume doppelt false", consumePairing(cwd, token) === false);
  const { token: t2 } = createPairing(cwd, -1); // abgelaufen
  check("PAIRING: abgelaufen → peek false", peekPairing(cwd, t2) === false);
  check("PAIRING: abgelaufen → consume false", consumePairing(cwd, t2) === false);
  check("PAIRING: falsches Token → peek false", peekPairing(cwd, "nope") === false);
  check("REDACT: redactSecret ersetzt Token", redactSecret("S3CRET", "x S3CRET y").includes("[redacted]") && !redactSecret("S3CRET", "x S3CRET y").includes("S3CRET"));
  check("HASH: tokenHash deterministisch + kurz", tokenHash("T") === tokenHash("T") && tokenHash("T").length === 16);
}

// ─── D. poller: offset/dedup über zwei Durchläufe + channel posts ─────────────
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
  check("POLLER: nextOffset = uid+1 persistiert (7)", run1.nextOffset === 7 && JSON.parse(fs.readFileSync(path.join(cwd, ".mux/telegram-offset.json"), "utf8")).offset === 7);
  check("POLLER: ingress-id deterministisch tg-<update_id>", ingressBodies[0]?.id === "tg-5" && ingressBodies[1]?.id === "tg-6");
  check("POLLER: channel_flag im Frame", ingressBodies[0]?.telegram?.is_channel_post === false && ingressBodies[1]?.telegram?.is_channel_post === true);
  check("POLLER: inbound-text trägt Kontext (chat/message/sender)", /\[Telegram\] chat 111 · message 10 · von dom/.test(ingressBodies[0]?.text ?? "") && /Channel-Post/.test(ingressBodies[1]?.text ?? ""));
  check("POLLER: replies-Mapping geschrieben (chat-scope)", resolveReply(cwd, "111", "10") === "111");

  // Run 2: dieselben Updates erneut geliefert → alles Dedup, kein erneuter Versand.
  ingressBodies.length = 0;
  const run2 = await pollTelegramUpdates({ cwd, token: "T", fetchImpl: mkFetch(updates), serverUrl: "http://x" });
  check("POLLER: run2 alles skipped (Dedup uid < nextOffset)", run2.ok && run2.delivered === 0 && run2.skipped === 2 && run2.nextOffset === 7);
  check("POLLER: run2 kein erneuter Ingress-Versand", ingressBodies.length === 0);
  delete process.env.TELEGRAM_ALLOWED_CHATS;
}

// ─── E. poller: pairing-Ausnahme + Failure-Retry (Token bleibt offen) ─────────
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
  check("PAIRING-RUN: ingress-Failure → ok:false", r1.ok === false);
  check("PAIRING-RUN: Token NICHT consumiert (Retry möglich)", peekPairing(cwd, token) === true);
  check("PAIRING-RUN: offset nicht vorgeschrieben (kein File)", !fs.existsSync(path.join(cwd, ".mux/telegram-offset.json")));

  let sentProposal = "";
  const okFetch = async (url, init) => {
    const u = String(url);
    if (u.includes("/getUpdates")) return { ok: true, json: async () => ({ ok: true, result: [start] }) };
    sentProposal = JSON.parse(String(init?.body ?? "{}")).text ?? "";
    return { ok: true, json: async () => ({ ok: true }) };
  };
  const r2 = await pollTelegramUpdates({ cwd, token: "T", fetchImpl: okFetch, serverUrl: "http://x" });
  check("PAIRING-RUN: Retry liefert Proposal", r2.ok && r2.delivered === 1 && /pairing/i.test(sentProposal) && sentProposal.includes("999"));
  check("PAIRING-RUN: Token nach Erfolg consumiert", peekPairing(cwd, token) === false);
  const pdoc = JSON.parse(fs.readFileSync(path.join(cwd, ".mux/telegram-pairing.json"), "utf8"));
  check("PAIRING-RUN: Proposal markiert pending+chatId", pdoc.pending === true && pdoc.chatId === "999");
  check("PAIRING-RUN: confirmPairing genau einmal + chat-gebunden",
    confirmPairing(cwd, "999").ok === true && confirmPairing(cwd, "999").ok === false && confirmPairing(cwd, "998").ok === false);

  // Falsches Token aus unbekanntem Chat → verworfen, Pairing unangetastet.
  const { token: tk2 } = createPairing(cwd);
  const wrong = { update_id: 10, message: { chat: { id: "998" }, from: { id: 3 }, message_id: 41, text: "/start totally-wrong" } };
  const r3 = await pollTelegramUpdates({ cwd, token: "T", fetchImpl: (async (url) => {
    const u = String(url);
    if (u.includes("/getUpdates")) return { ok: true, json: async () => ({ ok: true, result: [wrong] }) };
    throw new Error("ingress should not be called");
  }), serverUrl: "http://x" });
  check("PAIRING-RUN: falsches Token → skip, kein Ingress", r3.ok && r3.skipped === 1 && r3.delivered === 0);
  check("PAIRING-RUN: gültiges Token bleibt offen", peekPairing(cwd, tk2) === true);
}

// ─── E2. poller: Pairing-Token VOR der Allowlist (gültiger Token für jeden Chat) ───
{
  const cwd = mkCwd();
  process.env.TELEGRAM_ALLOWED_CHATS = "-100"; // Default-Chat bereits allowlistet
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

  // 1. Allowlisteter Chat + gültiger Token → PROPOSAL (kein normaler Frame) + pending.
  const { token } = createPairing(cwd);
  let h = harness([startMsg("-100", token, 20)], true);
  let r = await pollTelegramUpdates({ cwd, token: "T", fetchImpl: h.fetchImpl, serverUrl: "http://x" });
  check("PAIR-ORDER: allowlisteter Chat + gültiger Token → Proposal, kein normaler Frame",
    r.delivered === 1 && h.bodies[0]?.text?.startsWith("[Telegram pairing]") && !String(h.bodies[0]?.text ?? "").startsWith("[Telegram] chat"));
  const st = readPairingState(cwd);
  check("PAIR-ORDER: Proposal → pending + chatId, Token consumiert",
    st?.pending === true && st?.chatId === "-100" && st?.consumed === true);

  // 2. Confirm bleibt Pflicht: confirmPairing bindet den Workspace-Chat.
  check("PAIR-ORDER: confirmPairing nach Proposal wirkt", confirmPairing(cwd, "-100", "sp-e2").ok === true);

  // 3. Unbekannter Chat + gültiger Token → Proposal (wie bisher).
  const cwd2 = mkCwd();
  const { token: t2 } = createPairing(cwd2);
  h = harness([startMsg("999", t2, 21)]);
  r = await pollTelegramUpdates({ cwd: cwd2, token: "T", fetchImpl: h.fetchImpl, serverUrl: "http://x" });
  check("PAIR-ORDER: unbekannter Chat + gültiger Token → Proposal", r.delivered === 1 && h.bodies[0]?.text?.startsWith("[Telegram pairing]"));

  // 4. Allowlistet + ungültiger Token → normale Nachricht (Policy wie bisher).
  const cwd3 = mkCwd();
  createPairing(cwd3); // gültiger Eintrag existiert, Token matcht aber nicht
  h = harness([{ update_id: 22, message: { chat: { id: "-100" }, from: { id: 1 }, message_id: 5, text: "/start wrong-token" } }]);
  r = await pollTelegramUpdates({ cwd: cwd3, token: "T", fetchImpl: h.fetchImpl, serverUrl: "http://x" });
  check("PAIR-ORDER: allowlistet + ungültiger Token → normale Nachricht",
    r.delivered === 1 && String(h.bodies[0]?.text ?? "").startsWith("[Telegram] chat -100"));

  // 5. Unbekannt + ungültiger Token → skip (Policy wie bisher).
  const cwd4 = mkCwd();
  createPairing(cwd4);
  h = harness([{ update_id: 23, message: { chat: { id: "998" }, from: { id: 1 }, message_id: 6, text: "/start wrong-token" } }]);
  r = await pollTelegramUpdates({ cwd: cwd4, token: "T", fetchImpl: h.fetchImpl, serverUrl: "http://x" });
  check("PAIR-ORDER: unbekannt + ungültiger Token → skip", r.delivered === 0 && r.skipped === 1);

  // 6. Ingress-Failure → Token bleibt offen, Offset steht, Retry liefert Proposal.
  const cwd5 = mkCwd();
  const { token: t5 } = createPairing(cwd5);
  h = harness([startMsg("-100", t5, 24)], false);
  r = await pollTelegramUpdates({ cwd: cwd5, token: "T", fetchImpl: h.fetchImpl, serverUrl: "http://x" });
  check("PAIR-ORDER: ingress failure → ok:false, Token offen, Offset 0",
    r.ok === false && peekPairing(cwd5, t5) === true && r.nextOffset === 0);
  h = harness([startMsg("-100", t5, 24)], true);
  r = await pollTelegramUpdates({ cwd: cwd5, token: "T", fetchImpl: h.fetchImpl, serverUrl: "http://x" });
  check("PAIR-ORDER: Retry nach Failure → Proposal delivered", r.delivered === 1 && peekPairing(cwd5, t5) === false);

  delete process.env.TELEGRAM_ALLOWED_CHATS;
}

// ─── F. locks: konkurrierende Starter + Ownership-Verlust ─────────────────────
{
  const cwd = mkCwd();
  const file = path.join(cwd, ".mux/test.lock");
  const a = acquireLock(file, { pid: process.pid, ts: Date.now(), cwd });
  check("LOCK: erster Starter gewinnt (O_EXCL)", a.acquired === true);
  const b = acquireLock(file, { pid: process.pid + 1, ts: Date.now(), cwd });
  check("LOCK: zweiter konkurrierender Starter verliert", b.acquired === false && b.holder?.pid === process.pid);
  check("LOCK: Ownership-Verlust → refresh false, Lock unangetastet",
    refreshLockIfOwner(file, process.pid + 1) === false && readLock(file)?.pid === process.pid);
  check("LOCK: Owner-Refresh true", refreshLockIfOwner(file, process.pid) === true);
  // stale takeover: Pid tot → acquire greift zu.
  const dead = path.join(cwd, ".mux/dead.lock");
  fs.writeFileSync(dead, JSON.stringify({ pid: 999999, ts: Date.now() - 10 * 60_000 }));
  const t = acquireLock(dead, { pid: process.pid, ts: Date.now() }, () => false);
  check("LOCK: stale (Pid tot) → Takeover", t.acquired === true);
}

// ─── G. ensurePoller: Opt-in-Gate, already, globale Token-Lock-Diagnose ───────
{
  const cwd = mkCwd();
  const lockDir = mkCwd();
  const saved = { poll: process.env.TELEGRAM_POLL, tok: process.env.TELEGRAM_BOT_TOKEN };
  process.env.TELEGRAM_BOT_TOKEN = "TESTTOKEN";
  delete process.env.TELEGRAM_POLL;
  check("ENSURE: ohne Opt-in → ok:false", ensurePoller(cwd, { lockDir }).ok === false);
  process.env.TELEGRAM_POLL = "1";
  // Lokaler Lock von „lebendem" fremdem Poller gehalten → already (kein Spawn).
  fs.mkdirSync(path.join(cwd, ".mux"), { recursive: true });
  fs.writeFileSync(path.join(cwd, ".mux/telegram-poller.lock"), JSON.stringify({ pid: 12345, ts: Date.now(), cwd }));
  check("ENSURE: lebender fremder Holder → already", ensurePoller(cwd, { lockDir, pidAlive: () => true }).already === true);
  fs.rmSync(path.join(cwd, ".mux/telegram-poller.lock"));
  // Globaler Lock: fremder lebender Holder ANDERER cwd → klare Diagnose.
  const glob = path.join(lockDir, `${tokenHash("TESTTOKEN")}.lock`);
  fs.writeFileSync(glob, JSON.stringify({ pid: 54321, ts: Date.now(), cwd: "/other/workspace" }));
  const res = ensurePoller(cwd, { lockDir, pidAlive: (p) => p === 54321 });
  check("ENSURE: fremder Workspace hält Token → Fehlerdiagnose", res.ok === false && /Workspace/.test(res.error ?? ""));
  check("ENSURE: eigener lokaler Lock bei Diagnose freigegeben", !fs.existsSync(path.join(cwd, ".mux/telegram-poller.lock")));
  // same-cwd: global von fremdem lebendem Holder gehalten + local missing →
  // already UND eigenen lokalen Lock wieder freigeben (Child behält Ownership).
  const cwd2 = mkCwd();
  fs.mkdirSync(path.join(cwd2, ".mux"), { recursive: true });
  process.env.TELEGRAM_BOT_TOKEN = "TESTTOKEN2";
  fs.writeFileSync(path.join(lockDir, `${tokenHash("TESTTOKEN2")}.lock`), JSON.stringify({ pid: 424242, ts: Date.now(), cwd: path.resolve(cwd2), role: "starter" }));
  const res2 = ensurePoller(cwd2, { lockDir, pidAlive: () => true });
  check("ENSURE: same-cwd global held + local missing → already", res2.ok === true && res2.already === true);
  check("ENSURE: same-cwd → eigener lokaler Lock freigegeben", !fs.existsSync(path.join(cwd2, ".mux/telegram-poller.lock")));
  // Spawn-Fehler → BEIDE Locks aufgeräumt.
  const cwd3 = mkCwd();
  process.env.TELEGRAM_BOT_TOKEN = "TESTTOKEN3";
  const res3 = ensurePoller(cwd3, { lockDir, spawnImpl: () => { throw new Error("boom"); } });
  check("ENSURE: spawn failure → ok:false", res3.ok === false);
  check("ENSURE: spawn failure → beide Locks aufgeräumt",
    !fs.existsSync(path.join(cwd3, ".mux/telegram-poller.lock")) && !fs.existsSync(path.join(lockDir, `${tokenHash("TESTTOKEN3")}.lock`)));
  // assumeOwnership: Handoff NUR bei ausdrücklich als starter markiertem Lock.
  const cwd4 = mkCwd();
  const sleeper = spawn("sleep", ["5"]);
  process.chdir(cwd4);
  fs.mkdirSync(path.join(cwd4, ".mux"), { recursive: true });
  const lf = path.join(cwd4, ".mux/manual.lock");
  fs.writeFileSync(lf, JSON.stringify({ pid: sleeper.pid, ts: Date.now(), cwd: path.resolve(cwd4), role: "poller" }));
  check("LOCKS: same-cwd manual starter (role poller) → kein Handoff", assumeOwnership(lf) === false);
  fs.writeFileSync(lf, JSON.stringify({ pid: sleeper.pid, ts: Date.now(), cwd: path.resolve(cwd4), role: "starter" }));
  check("LOCKS: same-cwd starter lock → Handoff", assumeOwnership(lf) === true);
  const own = JSON.parse(fs.readFileSync(lf, "utf8"));
  check("LOCKS: Handoff schreibt eigenen Pid + role poller", own.pid === process.pid && own.role === "poller");
  sleeper.kill();
  process.chdir(REPO);
  if (saved.poll === undefined) delete process.env.TELEGRAM_POLL; else process.env.TELEGRAM_POLL = saved.poll;
  if (saved.tok === undefined) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = saved.tok;
}

// ─── I. ingress: echtes server.ts — Routing/Offline/Fehler/Family/Ambiguity ───
{
  const server = spawn(process.execPath, [path.join(REPO, "src/server.ts")], {
    env: { ...process.env, MUX_PORT: String(PORT) }, cwd: REPO, stdio: ["ignore", "pipe", "pipe"],
  });
  const url = `http://127.0.0.1:${PORT}`;
  try {
    // Warten bis healthy.
    let up = false;
    for (let i = 0; i < 40 && !up; i++) { try { up = (await fetch(`${url}/healthz`)).ok; } catch { await sleep(150); } }
    check("INGRESS: Server healthy", up);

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
    const base = { id: "tg-1", to: "alpha", text: "[Telegram] chat 1 · message 1 · von dom\n\nhallo", telegram: { chat_id: "1", message_id: "1" } };

    const a = sse("alpha", "aaaaaaaa-0000-0000-0000-000000000001");
    for (let i = 0; i < 20; i++) { const s = await (await fetch(`${url}/sessions`)).json(); if (s.sessions.some((x) => x.name === "alpha")) break; await sleep(100); }

    // 1) eindeutige Zielauflösung → Frame mit telegram-Metadaten.
    let resp = await post(base);
    check("INGRESS: eindeutiges Ziel → 200 delivered", resp.status === 200 && resp.data?.delivered?.length === 1);
    await sleep(200);
    check("INGRESS: Frame trägt telegram-Metadaten", a.frames.some((f) => f.id === "tg-1" && f.telegram?.chat_id === "1" && f.from === "telegram"));

    // 2) Family-Block: Ziel mit parent → 403, nie still.
    const w = sse("worker", "bbbbbbbb-0000-0000-0000-000000000002", "orchestrator");
    for (let i = 0; i < 20; i++) { const s = await (await fetch(`${url}/sessions`)).json(); if (s.sessions.some((x) => x.name === "worker")) break; await sleep(100); }
    resp = await post({ ...base, id: "tg-2", to: "worker" });
    check("INGRESS: Family-Filter blockt Ziel mit parent → 403", resp.status === 403 && /Family-Filter/.test(resp.data?.error ?? ""));

    // 3) Ambiguity: Präfix trifft zwei Ziele → 409.
    const x1 = sse("xa", "cccccccc-0000-0000-0000-000000000003");
    const x2 = sse("xb", "dddddddd-0000-0000-0000-000000000004");
    for (let i = 0; i < 20; i++) { const s = await (await fetch(`${url}/sessions`)).json(); if (s.sessions.filter((x) => ["xa", "xb"].includes(x.name)).length === 2) break; await sleep(100); }
    resp = await post({ ...base, id: "tg-3", to: "x" });
    check("INGRESS: ambiguous → 409 mit candidates", resp.status === 409 && Array.isArray(resp.data?.candidates));

    // 4) Payload-Validierung → 400 mit klarer Meldung.
    resp = await post({ id: "tg-4", to: "alpha", text: "x" });
    check("INGRESS: fehlende chat_id → 400", resp.status === 400 && /chat_id/.test(resp.data?.error ?? ""));
    resp = await post({ id: "", to: "alpha", text: "x", telegram: { chat_id: "1" } });
    check("INGRESS: fehlende id → 400", resp.status === 400 && /id/.test(resp.data?.error ?? ""));

    // 5) Offline → Outbox (knownPeers) → Redelivery mit SELBER id beim Reconnect.
    a.close(); w.close(); x1.close(); x2.close();
    await sleep(300);
    resp = await post({ ...base, id: "tg-5" });
    check("INGRESS: offline bekannter Peer → queued", resp.status === 200 && resp.data?.queued === true && resp.data?.delivered?.length === 0);
    const a2 = sse("alpha", "aaaaaaaa-0000-0000-0000-000000000001");
    await sleep(400);
    check("INGRESS: Outbox-Redelivery mit derselben id", a2.frames.some((f) => f.id === "tg-5" && f.queued === true));
    a2.close();

    // 5b) Offline-Family-Block: peers mit parent sind offline NICHT erreichbar (kein Enqueue).
    resp = await post({ ...base, id: "tg-5b", to: "worker" });
    check("INGRESS: Offline-Family-Block → 404 statt Enqueue", resp.status === 404);

    // 6) Unknown target → 404.
    resp = await post({ ...base, id: "tg-6", to: "ghost" });
    check("INGRESS: unbekanntes Ziel → 404", resp.status === 404);
  } finally {
    server.kill();
  }
}

console.log(failures === 0 ? "\nALL TELEGRAM TESTS PASSED" : `\n${failures} TELEGRAM TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
