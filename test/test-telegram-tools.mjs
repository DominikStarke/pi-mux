// Standalone tests for the telegram TOOLS (src/tools/telegram.ts): registration gate,
// send reply/chat gates, invite errors, pairing flow. All fetch-mocked — no real secrets/network.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { recordReply, resolveReply, isChatAllowed, createPairing, consumePairing, markPairingProposed } from "../src/telegram/shared.ts";
import { setQrRun, generatePairingQr, defaultQrRun } from "../src/telegram/qr.ts";
import registerTelegramTools, { sendTelegramMessage } from "../src/tools/telegram.ts";

const REPO = path.resolve(fileURLToPath(import.meta.url), "../..");
let failures = 0;
const check = (name, cond, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? ` — ${extra}` : ""}`);
  if (!cond) failures++;
};
const mkCwd = () => fs.mkdtempSync(path.join(os.tmpdir(), "mux-tg-"));

{
  const cwd = mkCwd();
  process.chdir(cwd);
  const realFetch = globalThis.fetch;
  const TypeStub = { Object: (o) => o, String: (o) => ({ type: "string", ...o }) };
  const mkPi = () => { const tools = {}; return { tools, registerTool: (t) => { tools[t.name] = t; } }; };
  const T = "TOOLTESTTOKEN";
  process.env.TELEGRAM_GROUP_MODE = "0"; // the legacy block tests legacy mode
  const saved = { tok: process.env.TELEGRAM_BOT_TOKEN, chat: process.env.TELEGRAM_CHAT_ID, all: process.env.TELEGRAM_ALLOWED_CHATS };
  process.env.TELEGRAM_BOT_TOKEN = T;
  process.env.TELEGRAM_CHAT_ID = "-100";

  // Gate (First-Chat-Fix): Token alone → all 4 Tools registriert;
  // send/invite without target-Chat melden with the CALL a configuration error.
  delete process.env.TELEGRAM_CHAT_ID;
  const pi0 = mkPi(); registerTelegramTools(pi0, TypeStub);
  check("TOOLS: only a token → all 4 tools are registered (first-chat fix)",
    ["telegram_send", "telegram_invite_link", "telegram_pairing_start", "telegram_pairing_confirm"].every((n) => !!pi0.tools[n]));
  let cfgCalls = 0;
  globalThis.fetch = async () => { cfgCalls++; return { ok: true, json: async () => ({ ok: true, result: { message_id: 1 } }) }; };
  let cfgR = await pi0.tools.telegram_send.execute("cfg1", { text: "hi" });
  check("TOOLS: send without a target chat → a configuration error (no fetch)", /no target chat configured/.test(cfgR.content[0].text) && cfgCalls === 0);
  cfgR = await pi0.tools.telegram_invite_link.execute("cfg2", {});
  check("TOOLS: invite without a target chat → a configuration error (no fetch)", /no target chat configured/.test(cfgR.content[0].text) && cfgCalls === 0);
  process.env.TELEGRAM_CHAT_ID = "-100";
  const pi = mkPi(); registerTelegramTools(pi, TypeStub);
  check("TOOLS: with a token + chat id registered (4 tools)",
    ["telegram_send", "telegram_invite_link", "telegram_pairing_start", "telegram_pairing_confirm"].every((n) => !!pi.tools[n]));

  let calls = 0; let lastBody = ""; let lastUrl = "";
  globalThis.fetch = async (url, init) => {
    calls++; lastUrl = String(url); lastBody = String(init?.body ?? "");
    if (lastUrl.includes("/getMe")) return { ok: true, json: async () => ({ ok: true, result: { username: "mybot" } }) };
    if (lastUrl.includes("/createChatInviteLink")) return { ok: true, json: async () => ({ ok: true, result: { invite_link: "https://t.me/+abc" } }) };
    return { ok: true, json: async () => ({ ok: true, result: { message_id: 77 } }) };
  };

  // Default-Chat without Parameter.
  calls = 0;
  let r = await pi.tools.telegram_send.execute("t1", { text: "hi" });
  check("TOOLS: send to the default chat", r.details?.ok === true && JSON.parse(lastBody).chat_id === "-100" && calls === 1);

  // chat_id outside the allowlist → error, NO fetch.
  calls = 0;
  r = await pi.tools.telegram_send.execute("t2", { text: "hi", chat_id: "-777" });
  check("TOOLS: a chat_id that is not allowlisted → an error without a send", /not allowlisted/.test(r.content[0].text) && calls === 0);

  // reply_to without a chat_id → error (ids are unique per chat only).
  calls = 0;
  r = await pi.tools.telegram_send.execute("t3", { text: "hi", reply_to_message_id: "10" });
  check("TOOLS: reply_to without chat_id → error without Send", /requires an explicit allowlisted chat_id/.test(r.content[0].text) && calls === 0);

  // reply_to with chat_id without Mapping → error.
  calls = 0;
  r = await pi.tools.telegram_send.execute("t4", { text: "hi", chat_id: "-100", reply_to_message_id: "10" });
  check("TOOLS: reply_to without Mapping → error", /unknown reply_to_message_id/.test(r.content[0].text) && calls === 0);

  // Mapping present (the poller would have written it) → Send with reply_to_message_id.
  recordReply(cwd, "-100", "10");
  calls = 0;
  r = await pi.tools.telegram_send.execute("t5", { text: "hi", chat_id: "-100", reply_to_message_id: "10" });
  check("TOOLS: reply_to with a mapping → a send (a JSON number)", r.details?.ok === true && typeof JSON.parse(lastBody).reply_to_message_id === "number" && JSON.parse(lastBody).reply_to_message_id === 10 && calls === 1);
  // reply_to as Not-Integer → error before the Send.
  calls = 0;
  r = await pi.tools.telegram_send.execute("t5b", { text: "hi", chat_id: "-100", reply_to_message_id: "abc" });
  check("TOOLS: a non-integer reply_to → an error without a send", /safe integer/.test(r.content[0].text) && calls === 0);
  check("TOOLS: the outgoing message_id in the mapping", resolveReply(cwd, "-100", "77") === "-100");

  // sendTelegramMessage-Call-Form without opts unchanged ({chat_id, text}).
  lastBody = "";
  await sendTelegramMessage(T, "-100", "x");
  check("TOOLS: Call-Form stays {chat_id, text}", JSON.stringify(Object.keys(JSON.parse(lastBody)).sort()) === '["chat_id","text"]');

  // Invite-Link: Erfolg + Fehlerpfad (not member), no Token-Leak.
  r = await pi.tools.telegram_invite_link.execute("t6", {});
  check("TOOLS: a successful invite → the link in the content", /https:\/\/t\.me\/\+abc/.test(r.content[0].text));
  globalThis.fetch = async () => ({ ok: false, status: 400, json: async () => ({ ok: false, description: "bot is not a member" }) });
  r = await pi.tools.telegram_invite_link.execute("t7", {});
  check("TOOLS: an invite error → a message + an admin hint, no token", /bot is not a member/.test(r.content[0].text) && /admin/.test(r.content[0].text) && !r.content[0].text.includes(T));
  globalThis.fetch = async (url) => {
    if (String(url).includes("/getMe")) return { ok: true, json: async () => ({ ok: true, result: { username: "mybot" } }) };
    return { ok: true, json: async () => ({ ok: true }) };
  };

// Pairing flow (hardened): start → proposal simulation → confirm.
  const startRes = await pi.tools.telegram_pairing_start.execute("t8", {});
  check("TOOLS: pairing_start → a deep link with a token", /https:\/\/t\.me\/mybot\?start=([0-9a-f]+)/.test(startRes.content[0].text));
  // Confirm without a pending proposal → refused (no arbitrary ids).
  r = await pi.tools.telegram_pairing_confirm.execute("t9", { chat_id: "-555" });
  check("TOOLS: pairing_confirm without a pending proposal → refused", /no pending/.test(r.content[0].text) && !isChatAllowed(cwd, "-555"));
  // Proposal simulieren (Poller: Token consumiert + pending markiert) → Confirm wirkt.
  const ptok = /start=([0-9a-f]+)/.exec(startRes.content[0].text)?.[1];
  consumePairing(cwd, ptok ?? "");
  markPairingProposed(cwd, "-555");
  r = await pi.tools.telegram_pairing_confirm.execute("t10", { chat_id: "-555" });
  check("TOOLS: pairing_confirm with a pending proposal → allowlisted", r.details?.ok === true && isChatAllowed(cwd, "-555"));
  // A repeated confirm → refused (exactly once).
  r = await pi.tools.telegram_pairing_confirm.execute("t11", { chat_id: "-555" });
  check("TOOLS: a second pairing_confirm → refused", /already confirmed/.test(r.content[0].text));
  // A foreign chat (no pending entry) → refused.
  r = await pi.tools.telegram_pairing_confirm.execute("t12", { chat_id: "-666" });
  check("TOOLS: pairing_confirm for a foreign chat → refused", /no pending/.test(r.content[0].text) && !isChatAllowed(cwd, "-666"));


  // ── QR output for pairing_start (local qrencode, an injectable runner) ──
  const qrCalls = [];
  setQrRun(async (cmd, args, opts) => { qrCalls.push({ cmd, args, input: opts?.input }); return { ok: true, output: "█▀█ qr" }; });
  r = await pi.tools.telegram_pairing_start.execute("t13", {});
  check("QR: content carries the QR block + link + expiry",
    /QR \(same link/.test(r.content[0].text) && r.content[0].text.includes("█▀█ qr") && /valid until/.test(r.content[0].text) && r.details?.qr_available === true);
  const qc = qrCalls[qrCalls.length - 1];
  check("QR: qrencode without a shell; the token ONLY via stdin (not in argv); quiet zone -m 4",
    qc?.cmd === "qrencode" && qc.args.includes("-t") && qc.args.includes("utf8")
    && qc.args[qc.args.indexOf("-m") + 1] === "4"
    && !qc.args.some((a) => /start=|[0-9a-f]{16}/.test(a)) && /\?start=[0-9a-f]{16}/.test(qc?.input ?? ""));
  setQrRun(async () => ({ ok: false, error: "ENOENT" }));
  r = await pi.tools.telegram_pairing_start.execute("t14", {});
  check("QR fallback: binary missing → text link + clear notice, no QR",
    /QR unavailable \(ENOENT\)/.test(r.content[0].text) && /https:\/\/t\.me\/mybot\?start=/.test(r.content[0].text) && !/█/.test(r.content[0].text) && r.details?.qr_available === false);
  setQrRun(async () => ({ ok: false, error: "timeout after 5000ms" }));
  r = await pi.tools.telegram_pairing_start.execute("t15", {});
  check("QR fallback: timeout → notice with reason", /QR unavailable \(timeout after 5000ms\)/.test(r.content[0].text) && r.details?.qr_available === false);
  // getMe-error → manueller Link/Token as before, NO invalid QR.
  setQrRun(async () => ({ ok: true, output: "█▀█" }));
  globalThis.fetch = async () => ({ ok: false, status: 401, json: async () => ({ ok: false, description: "Unauthorized" }) });
  r = await pi.tools.telegram_pairing_start.execute("t16", {});
  check("QR: a getMe error → a manual link/token, no QR block",
    /Pairing token:/.test(r.content[0].text) && /build the link manually/.test(r.content[0].text) && !/QR \(same link/.test(r.content[0].text) && r.details?.qr_available === false);
  globalThis.fetch = async (url) => {
    if (String(url).includes("/getMe")) return { ok: true, json: async () => ({ ok: true, result: { username: "mybot" } }) };
    return { ok: true, json: async () => ({ ok: true }) };
  };
  // Echter qrencode-Smoke (only if installiert), otherwise deliberately skipped.
  setQrRun();
  if (fs.existsSync("/usr/bin/qrencode") || fs.existsSync("/usr/local/bin/qrencode")) {
    const real = await generatePairingQr("https://t.me/mybot?start=deadbeefdeadbeef");
    check("QR smoke (a real qrencode): multi-line output", real.ok === true && real.qr.split("\n").length > 3);
  } else {
    check("QR smoke: qrencode not installed → skipped", true);
  }
  // Regression: close-handler wertet Exitcode/Signal from — exit 1 WITH output is an error.
  const exitFail = await defaultQrRun(process.execPath, ["-e", 'process.stdout.write("partial"); process.exit(1)'], { input: "", timeoutMs: 5000, maxBytes: 1024 });
  check("QR regression: exit 1 with Output → ok:false", exitFail.ok === false && /exit code 1/.test(exitFail.error ?? ""));
  const exitOk = await defaultQrRun(process.execPath, ["-e", 'process.stdout.write("ok")'], { input: "", timeoutMs: 5000, maxBytes: 1024 });
  check("QR regression: exit 0 → ok:true", exitOk.ok === true && exitOk.output === "ok");
  // Decoding only if a local decoder is present (zbarimg) — no external service.
  if (fs.existsSync("/usr/bin/zbarimg") || fs.existsSync("/usr/local/bin/zbarimg")) {
    const tmpPng = path.join(os.tmpdir(), `qr-smoke-${Date.now()}.png`);
    const gen = spawnSync("qrencode", ["-s", "4", "-o", tmpPng], { input: "https://t.me/mybot?start=deadbeef" });
    const dec = spawnSync("zbarimg", ["--raw", "-q", tmpPng]);
    check("QR decode smoke (a local decoder): the link is decoded back",
      gen.status === 0 && dec.stdout.toString().trim() === "https://t.me/mybot?start=deadbeef");
    fs.rmSync(tmpPng, { force: true });
  } else {
    check("QR decode smoke: no local decoder → skipped", true);
  }
  // Redaction: a network error with the token in the message → redacted.
  globalThis.fetch = async () => { throw new Error(`connect ECONNREFUSED https://api.telegram.org/bot${T}/x`); };
  const redacted = await sendTelegramMessage(T, "-100", "x");
  check("TOOLS: sendTelegramMessage redacts the token", redacted?.ok === false && !String(redacted.error).includes(T) && /\[redacted\]/.test(redacted.error));

  globalThis.fetch = realFetch;
  process.chdir(REPO);
  if (saved.tok === undefined) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = saved.tok;
  if (saved.chat === undefined) delete process.env.TELEGRAM_CHAT_ID; else process.env.TELEGRAM_CHAT_ID = saved.chat;
  if (saved.all === undefined) delete process.env.TELEGRAM_ALLOWED_CHATS; else process.env.TELEGRAM_ALLOWED_CHATS = saved.all;
}


// ─── workspace group: outbound strictly to the group, no global fallback ─────────
{
  const cwd = mkCwd();
  const prevCwd = process.cwd();
  process.chdir(cwd);
  const realFetch = globalThis.fetch;
  const TypeStub = { Object: (o) => o, String: (o) => ({ type: "string", ...o }) };
  const mkPi = () => { const tools = {}; return { tools, registerTool: (t) => { tools[t.name] = t; } }; };
  const T = "GROUPTOOLTOKEN";
  process.env.TELEGRAM_GROUP_MODE = "0"; // outbound resolution, not group mode
  // Isolate the registry/lock directories (never touch the real ~/.mux/telegram).
  const saved = { tok: process.env.TELEGRAM_BOT_TOKEN, chat: process.env.TELEGRAM_CHAT_ID, all: process.env.TELEGRAM_ALLOWED_CHATS, gdir: process.env.MUX_TELEGRAM_LOCK_DIR };
  process.env.MUX_TELEGRAM_LOCK_DIR = mkCwd();
  process.env.TELEGRAM_BOT_TOKEN = T;
  process.env.TELEGRAM_CHAT_ID = "424242"; // the global legacy chat
  const pi = mkPi(); registerTelegramTools(pi, TypeStub);
  const sends = [];
  const sendFetch = (ok = true) => async (url, init) => {
    if (String(url).includes("/sendMessage")) sends.push(JSON.parse(String(init?.body ?? "{}")));
    return ok ? { ok: true, json: async () => ({ ok: true, result: { message_id: 3 } }) }
              : { ok: false, status: 400, json: async () => ({ ok: false, description: "bot was kicked" }) };
  };

  // Legacy case without a group: the default chat stays (regression).
  globalThis.fetch = sendFetch();
  let r = await pi.tools.telegram_send.execute("g1", { text: "hallo" });
  check("GROUP: without a binding → the default chat (legacy unchanged)", r.details?.ok === true && sends[0]?.chat_id === "424242", JSON.stringify(sends));

  // Create the legacy binding + prepare the group proposal.
  const shared = await import("../src/telegram/shared.ts");
  const grp = await import("../src/telegram/group.ts");
  const { computeSpaceId } = await import("../src/message/session.ts");
  shared.createPairing(cwd);
  const ps = shared.readPairingState(cwd);
  shared.consumePairing(cwd, ps.token); shared.markPairingProposed(cwd, "424242");
  shared.confirmPairing(cwd, "424242", computeSpaceId(cwd));
  const gs = grp.createGroupStart(cwd); grp.consumeGroupStart(cwd, gs.token); grp.markGroupProposed(cwd, "-700");

  globalThis.fetch = async (url) => ({
    ok: true,
    json: async () => (String(url).includes("/getMe")
      ? { ok: true, result: { id: 5, username: "muxbot" } }
      : String(url).includes("/getChatMember") ? { ok: true, result: { status: tgStatus } } : { ok: true, result: { message_id: 2 } }),
  });
  let tgStatus = "member"; // user decision: membership is enough, no Admin needed
  check("GROUP: telegram_group_confirm is registered", !!pi.tools.telegram_group_confirm);
  const conf = await pi.tools.telegram_group_confirm.execute("g2", { chat_id: "-700" });
  check("GROUP: confirm binds the group", conf.details?.ok === true && conf.details.chat_id === "-700", conf.content[0].text);
  const bad = await pi.tools.telegram_group_confirm.execute("g3", { chat_id: "-999" });
  check("GROUP: confirm without a proposal → an error message", bad.details?.ok !== true && /Group confirm failed/.test(bad.content[0].text));
  // No member (left/kicked) → the Confirm lehnt ab, although the Proposal passt.
  {
    const c2 = mkCwd(); const prev2 = process.cwd(); process.chdir(c2);
    const g = await import("../src/telegram/group.ts");
    const gs2 = g.createGroupStart(c2); g.consumeGroupStart(c2, gs2.token); g.markGroupProposed(c2, "-711");
    tgStatus = "left";
    const left = await pi.tools.telegram_group_confirm.execute("g3b", { chat_id: "-711" });
    check("GROUP: confirm with left/kicked → an error (membership)", left.details?.ok !== true && /not a member/.test(left.content[0].text), left.content[0].text);
    tgStatus = "administrator";
    const adm = await pi.tools.telegram_group_confirm.execute("g3c", { chat_id: "-711" });
    check("GROUP: confirm with administrator/creator → ok (no admin needed)", adm.details?.ok === true, adm.content[0].text);
    process.chdir(prev2);
  }

  // Outbound without a chat_id → the group, never the global chat.
  sends.length = 0;
  globalThis.fetch = sendFetch();
  r = await pi.tools.telegram_send.execute("g4", { text: "in the group" });
check("GROUP: default outbound goes to the group (no global chat)", r.details?.ok === true && sends.length === 1 && sends[0].chat_id === "-700", JSON.stringify(r));
  // Expliziter Legacy-Chat → harter error, no Send.
  sends.length = 0;
  r = await pi.tools.telegram_send.execute("g5", { text: "legacy", chat_id: "424242" });
  check("GROUP: the legacy chat after confirm → an error without a send (strict group)", r.details?.ok !== true && /only that group is used/.test(r.content[0].text) && sends.length === 0, r.content[0].text);
  // A failed group send → NO retry against the global chat.
  sends.length = 0;
  globalThis.fetch = sendFetch(false);
  r = await pi.tools.telegram_send.execute("g6", { text: "kaputt" });
  check("GROUP: a failed group send → no retry on the global chat", r.details?.ok !== true && sends.length === 1 && sends[0].chat_id === "-700", JSON.stringify(sends));
  // The invite-link default follows the group.
  const inviteCalls = [];
  globalThis.fetch = async (url, init) => { inviteCalls.push(String(url) + " " + String(init?.body ?? "")); return { ok: true, json: async () => ({ ok: true, result: { invite_link: "https://t.me/x" } }) }; };
  const inv = await pi.tools.telegram_invite_link.execute("g7", {});
  check("GROUP: the invite-link default = the group", /t\.me/.test(inv.content[0].text) && inviteCalls.some((c) => c.includes("createChatInviteLink")) && inviteCalls.some((c) => c.includes("-700")), JSON.stringify(inviteCalls));

  // Review finding: reply_to_message_id is allowed with a group binding (an unambiguous target).
  sends.length = 0;
  const sharedR = await import("../src/telegram/shared.ts");
  sharedR.recordReply(cwd, "-700", 4242);
  globalThis.fetch = sendFetch();
  const rep = await pi.tools.telegram_send.execute("g8", { text: "antwort", reply_to_message_id: "4242" });
  check("GROUP: reply_to with a binding → send to the group", rep.details?.ok === true && sends[0]?.chat_id === "-700" && sends[0]?.reply_to_message_id === 4242, JSON.stringify(sends));
  const repBad = await pi.tools.telegram_send.execute("g9", { text: "x", reply_to_message_id: "999999" });
  check("GROUP: reply_to unknown → error (chat-scope)", repBad.details?.ok !== true && /unknown reply_to_message_id/.test(repBad.content[0].text));

  // Review-Punkt 3: Group-Mode (Default) ⇒ Legacy-Default without Claim is deny.
  // The own workspace without a group binding and without claims.
  const fcCwd = mkCwd(); const prevFcCwd = process.cwd(); process.chdir(fcCwd);
  const gdirX = (await import("../src/telegram/registry.ts")).routerDirForToken("GROUPTOOLTOKEN", mkCwd());
  process.env.MUX_TELEGRAM_LOCK_DIR = path.dirname(gdirX);
  process.env.TELEGRAM_GROUP_MODE = "1";
  const fc = await pi.tools.telegram_send.execute("g10", { text: "legacy without Claim" });
  check("CLAIM-OUT: group mode + an unclaimed legacy default → fail-closed deny", fc.details?.ok !== true && /not claimed by any workspace/.test(fc.content[0].text), fc.content[0].text);
  const fcInv = await pi.tools.telegram_invite_link.execute("g11", {});
  check("CLAIM-OUT: an invite against an unclaimed legacy default → deny", fcInv.details?.ok !== true && /not claimed by any workspace/.test(fcInv.content[0].text));
  process.env.TELEGRAM_GROUP_MODE = "0";
  process.chdir(prevFcCwd);

  // Review finding: the group chat itself must match the claim.
  {
    const { routerDirForToken, claimChat } = await import("../src/telegram/registry.ts");
    const fcCwd2 = mkCwd(); const back = process.cwd(); process.chdir(fcCwd2);
    const gdirY = routerDirForToken("GROUPTOOLTOKEN", mkCwd());
    process.env.MUX_TELEGRAM_LOCK_DIR = path.dirname(gdirY);
    process.env.TELEGRAM_GROUP_MODE = "1";
    // a binding in the workspace + a claim from ANOTHER workspace for the same group.
    const { writeFileSync, mkdirSync } = await import("node:fs");
    mkdirSync(path.join(fcCwd2, ".mux"), { recursive: true });
    writeFileSync(path.join(fcCwd2, ".mux", "telegram-group.json"), JSON.stringify({ space: (await import("../src/message/session.ts")).computeSpaceId(fcCwd2), chatId: "-700", kind: "group", confirmedAt: new Date().toISOString() }));
    claimChat("/other", { space: "sp-fremd", chatId: "-700", kind: "group", source: "group-binding" }, gdirY);
    sends.length = 0;
    globalThis.fetch = sendFetch();
    const rr = await pi.tools.telegram_send.execute("g12", { text: "group" });
    check("GROUP: the group chat is claimed by another workspace → deny", rr.details?.ok !== true && /belongs to another workspace/.test(rr.content[0].text), rr.content[0].text);
// No claim ⇒ the binding stays authoritative (the send goes).
    const { restoreChatClaim } = await import("../src/telegram/registry.ts");
    restoreChatClaim("-700", null, gdirY);
    sends.length = 0;
    const rr2 = await pi.tools.telegram_send.execute("g13", { text: "group" });
    check("GROUP: without a claim the binding stays authoritative", rr2.details?.ok === true && sends[0]?.chat_id === "-700");
    process.chdir(back);
  }

  globalThis.fetch = realFetch;
  process.chdir(prevCwd);
  if (saved.tok === undefined) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = saved.tok;
  if (saved.chat === undefined) delete process.env.TELEGRAM_CHAT_ID; else process.env.TELEGRAM_CHAT_ID = saved.chat;
  if (saved.all === undefined) delete process.env.TELEGRAM_ALLOWED_CHATS; else process.env.TELEGRAM_ALLOWED_CHATS = saved.all;
  if (saved.gdir === undefined) delete process.env.MUX_TELEGRAM_LOCK_DIR; else process.env.MUX_TELEGRAM_LOCK_DIR = saved.gdir;
}


// ─── Review D13: Outbound against Owner/ambiguous/disabled Claims ───────────────
{
  const cwd = mkCwd();
  const prevCwd = process.cwd();
  process.chdir(cwd);
  const realFetch = globalThis.fetch;
  const TypeStub = { Object: (o) => o, String: (o) => ({ type: "string", ...o }) };
  const mkPi = () => { const tools = {}; return { tools, registerTool: (t) => { tools[t.name] = t; } }; };
  const saved = { tok: process.env.TELEGRAM_BOT_TOKEN, chat: process.env.TELEGRAM_CHAT_ID, all: process.env.TELEGRAM_ALLOWED_CHATS, gdir: process.env.MUX_TELEGRAM_LOCK_DIR };
  const { routerDirForToken } = await import("../src/telegram/registry.ts");
  const gdir = routerDirForToken("CLAIMTOKEN", mkCwd()); // Claims liegen PRO TOKEN
  process.env.MUX_TELEGRAM_LOCK_DIR = path.dirname(gdir);
  process.env.TELEGRAM_BOT_TOKEN = "CLAIMTOKEN";
  process.env.TELEGRAM_CHAT_ID = "424242";
  process.env.TELEGRAM_ALLOWED_CHATS = "424242";
  const pi = mkPi(); registerTelegramTools(pi, TypeStub);
  const sends = [];
  globalThis.fetch = async (url, init) => { if (String(url).includes("/sendMessage")) sends.push(JSON.parse(String(init?.body ?? "{}"))); return { ok: true, json: async () => ({ ok: true, result: { message_id: 9 } }) }; };

  const { claimChat } = await import("../src/telegram/registry.ts");
  const { computeSpaceId } = await import("../src/message/session.ts");
  // Shared env: ANOTHER workspace owns the global chat.
  claimChat("/other/ws", { space: "sp-fremd", chatId: "424242", kind: "private", source: "workspace-file" }, gdir);
  let r = await pi.tools.telegram_send.execute("d1", { text: "aus_env" });
  check("CLAIM-OUT: the default target belongs to another workspace → deny, no send", r.details?.ok !== true && /belongs to another workspace/.test(r.content[0].text) && sends.length === 0, r.content[0].text);
  r = await pi.tools.telegram_send.execute("d2", { text: "aus_env", chat_id: "424242" });
  check("CLAIM-OUT: an explicit target with a foreign owner → deny", r.details?.ok !== true && /belongs to another workspace/.test(r.content[0].text));

  // Ambivalenter Chat (two Workspaces) → deny.
  const gdir2 = routerDirForToken("CLAIMTOKEN", mkCwd());
  process.env.MUX_TELEGRAM_LOCK_DIR = path.dirname(gdir2);
  const pi2 = mkPi(); registerTelegramTools(pi2, TypeStub);
  claimChat("/a", { space: "sp-a", chatId: "-555", kind: "private", source: "workspace-file" }, gdir2);
  claimChat("/b", { space: "sp-b", chatId: "-555", kind: "private", source: "workspace-file" }, gdir2);
  process.env.TELEGRAM_ALLOWED_CHATS = "-555";
  const r2 = await pi2.tools.telegram_send.execute("d3", { text: "x", chat_id: "-555" });
  check("CLAIM-OUT: an ambiguous chat → deny", r2.details?.ok !== true && /several workspaces/.test(r2.content[0].text), r2.content[0].text);

  // The own owner → allowed (legacy case).
  const gdir3 = routerDirForToken("CLAIMTOKEN", mkCwd());
  process.env.MUX_TELEGRAM_LOCK_DIR = path.dirname(gdir3);
  const pi3 = mkPi(); registerTelegramTools(pi3, TypeStub);
  claimChat(cwd, { space: computeSpaceId(cwd), chatId: "424242", kind: "private", source: "workspace-file" }, gdir3);
  sends.length = 0;
  const r3 = await pi3.tools.telegram_send.execute("d4", { text: "own chat" });
  check("CLAIM-OUT: the own owner → send as before", r3.details?.ok === true && sends[0]?.chat_id === "424242");

  // Invite after Legacy-Disable: disabled Claim ⇒ deny.
  const gdir4 = routerDirForToken("CLAIMTOKEN", mkCwd());
  process.env.MUX_TELEGRAM_LOCK_DIR = path.dirname(gdir4);
  const pi4 = mkPi(); registerTelegramTools(pi4, TypeStub);
  claimChat(cwd, { space: computeSpaceId(cwd), chatId: "424242", kind: "private", source: "workspace-file", disabled: true, disabledReason: "superseded-by-group" }, gdir4);
  const r4 = await pi4.tools.telegram_invite_link.execute("d5", {});
  check("CLAIM-OUT: an invite against a disabled legacy chat → deny", r4.details?.ok !== true && /disabled/.test(r4.content[0].text), r4.content[0].text);

  globalThis.fetch = realFetch;
  process.chdir(prevCwd);
  for (const [k, v] of Object.entries(saved)) {
    const envKey = { tok: "TELEGRAM_BOT_TOKEN", chat: "TELEGRAM_CHAT_ID", all: "TELEGRAM_ALLOWED_CHATS", gdir: "MUX_TELEGRAM_LOCK_DIR" }[k];
    if (v === undefined) delete process.env[envKey]; else process.env[envKey] = v;
  }
}

// ─── Offboarding-Tombstone: an old env value must not re-enable a deleted chat
//      wieder erlauben (Registry initially empty, only the Workspace-Tombstone). ───
{
  const cwd = mkCwd();
  const prevCwd = process.cwd();
  process.chdir(cwd);
  const realFetch = globalThis.fetch;
  const TypeStub = { Object: (o) => o, String: (o) => ({ type: "string", ...o }) };
  const mkPi = () => { const tools = {}; return { tools, registerTool: (t) => { tools[t.name] = t; } }; };
  const reg = await import("../src/telegram/registry.ts");
  const grp = await import("../src/telegram/group.ts");
  const OLD = "424242";  // a synthetic fixture chat (the old private chat after a reset)
  const NEW = "-5001";   // a synthetic fixture chat (newly allowlisted)
  const saved = { tok: process.env.TELEGRAM_BOT_TOKEN, chat: process.env.TELEGRAM_CHAT_ID, all: process.env.TELEGRAM_ALLOWED_CHATS, gdir: process.env.MUX_TELEGRAM_LOCK_DIR, gm: process.env.TELEGRAM_GROUP_MODE };
  process.env.TELEGRAM_BOT_TOKEN = "TOMBSTONETOKEN";
  process.env.MUX_TELEGRAM_LOCK_DIR = mkCwd(); // Registry is empty
  process.env.TELEGRAM_GROUP_MODE = "0";        // legacy mode: without the block the chat would be allowed
  process.env.TELEGRAM_CHAT_ID = OLD;
  process.env.TELEGRAM_ALLOWED_CHATS = `${OLD},${NEW}`;
  const pi = mkPi(); registerTelegramTools(pi, TypeStub);
  const dir = reg.routerDirForToken("TOMBSTONETOKEN", process.env.MUX_TELEGRAM_LOCK_DIR);
  const hits = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    hits.push(u.includes("/sendMessage") ? `send:${JSON.parse(String(init?.body ?? "{}")).chat_id}` : `invite:${JSON.parse(String(init?.body ?? "{}")).chat_id}`);
    return { ok: true, json: async () => ({ ok: true, result: { message_id: 9, invite_link: "https://t.me/x" } }) };
  };
  check("TOMB-OUT: the registry is initially empty", Object.keys(reg.readRegistry(dir).chats).length === 0);

  // Basis: without the tombstone the old env value would be allowed (the actual finding).
  hits.length = 0;
  let r = await pi.tools.telegram_send.execute("o1", { text: "old" });
  check("TOMB-OUT: without the block the old default value would be allowed (the regression trigger)", r.details?.ok === true && hits[0] === `send:${OLD}`, JSON.stringify(hits));
  hits.length = 0;
  r = await pi.tools.telegram_send.execute("o2", { text: "old explizit", chat_id: OLD });
  check("TOMB-OUT: without the block the explicit old chat_id would be allowed", r.details?.ok === true && hits[0] === `send:${OLD}`);

  // create the block (as with the user reset) + mirror it on session start.
  fs.mkdirSync(path.join(cwd, ".mux"), { recursive: true });
  fs.writeFileSync(grp.disabledChatsFile(cwd), JSON.stringify({ chats: [{ chatId: OLD, reason: "user-reset" }] }));
  const sync = grp.syncWorkspaceClaims(cwd, { dir });
  check("TOMB-OUT: the sync mirrors the block as a disabled claim",
    JSON.stringify(sync.disabled) === JSON.stringify([OLD]) && reg.resolveChat(OLD, dir).reason === "disabled", JSON.stringify(sync));

  hits.length = 0;
  r = await pi.tools.telegram_send.execute("o3", { text: "old" });
  check("TOMB-OUT: the old default chat → deny (no send)", r.details?.ok !== true && /disabled/.test(r.content[0].text) && hits.length === 0, r.content[0].text);
  hits.length = 0;
  r = await pi.tools.telegram_send.execute("o4", { text: "old explizit", chat_id: OLD });
  check("TOMB-OUT: an explicit old chat_id → deny (the allowlist env does not help)",
    r.details?.ok !== true && /disabled/.test(r.content[0].text) && hits.length === 0, r.content[0].text);
  hits.length = 0;
  const inv = await pi.tools.telegram_invite_link.execute("o5", {});
  check("TOMB-OUT: an invite against the blocked chat → deny", inv.details?.ok !== true && /disabled/.test(inv.content[0].text) && hits.length === 0, inv.content[0].text);

  // Neu allowlistete Chats stay allowed.
  hits.length = 0;
  r = await pi.tools.telegram_send.execute("o6", { text: "new", chat_id: NEW });
  check("TOMB-OUT: a newly allowlisted chat stays allowed", r.details?.ok === true && hits[0] === `send:${NEW}`, JSON.stringify(hits));

  // an invalid tombstone file does not throw — the registry block still holds.
  fs.writeFileSync(grp.disabledChatsFile(cwd), "{kaputt");
  let threw = false;
  try { check("TOMB-OUT: an invalid file → the reader returns empty", grp.readDisabledChats(cwd).length === 0); } catch { threw = true; }
  check("TOMB-OUT: invalid file does not throw", !threw);
  hits.length = 0;
  r = await pi.tools.telegram_send.execute("o7", { text: "old", chat_id: OLD });
  check("TOMB-OUT: the registry block holds even with an invalid file", r.details?.ok !== true && hits.length === 0, r.content[0].text);

  // approval is explizit: entry removes ⇒ block gone (Registry-Claim stays
  // still the second level — a sync without disabled:false does not re-enable).
  fs.writeFileSync(grp.disabledChatsFile(cwd), JSON.stringify({ chats: [] }));
  check("TOMB-OUT: an empty tombstone list → no deny from the file", grp.disabledChatReason(cwd, OLD) === null);
  check("TOMB-OUT: the registry claim stays disabled (a sync does not re-enable it)",
    grp.syncWorkspaceClaims(cwd, { dir }).error === undefined && reg.resolveChat(OLD, dir).reason === "disabled");

  globalThis.fetch = realFetch;
  process.chdir(prevCwd);
  for (const [k, v] of Object.entries(saved)) {
    const envKey = { tok: "TELEGRAM_BOT_TOKEN", chat: "TELEGRAM_CHAT_ID", all: "TELEGRAM_ALLOWED_CHATS", gdir: "MUX_TELEGRAM_LOCK_DIR", gm: "TELEGRAM_GROUP_MODE" }[k];
    if (v === undefined) delete process.env[envKey]; else process.env[envKey] = v;
  }
}


// ─── Review: telegram_group_unbind (Tool-level) ────────────────────────────────
{
  const cwd = mkCwd(); const prevCwd = process.cwd(); process.chdir(cwd);
  const realFetch = globalThis.fetch;
  const TypeStub = { Object: (o) => o, String: (o) => ({ type: "string", ...o }) };
  const mkPi = () => { const tools = {}; return { tools, registerTool: (t) => { tools[t.name] = t; } }; };
  const saved = { tok: process.env.TELEGRAM_BOT_TOKEN, chat: process.env.TELEGRAM_CHAT_ID, gdir: process.env.MUX_TELEGRAM_LOCK_DIR, gm: process.env.TELEGRAM_GROUP_MODE };
  const { routerDirForToken } = await import("../src/telegram/registry.ts");
  const gdir = routerDirForToken("UNBINDTOKEN", mkCwd());
  process.env.MUX_TELEGRAM_LOCK_DIR = path.dirname(gdir);
  process.env.TELEGRAM_BOT_TOKEN = "UNBINDTOKEN";
  process.env.TELEGRAM_CHAT_ID = "-424242"; // Legacy-Default — may after Unbind not more wirken
  process.env.TELEGRAM_GROUP_MODE = "1";
  const pi = mkPi(); registerTelegramTools(pi, TypeStub);
  check("UNBIND-TOOL: registered", !!pi.tools.telegram_group_unbind);
  // the type stub this suite knows has no Type.Optional — what matters is that the
  // Parameter existiert and the Aufruf WITHOUT chat_id funktioniert (siehe u1).
  check("UNBIND-TOOL: the chat_id parameter is present (optional in the real schema)", !!pi.tools.telegram_group_unbind.parameters?.chat_id);

  // Without a binding → error.
  const none = await pi.tools.telegram_group_unbind.execute("u1", {});
  check("UNBIND-TOOL: without a binding → an error message", none.details?.ok !== true && /Group unbind failed/.test(none.content[0].text), none.content[0].text);

  // binding herstellen (membership is enough) and then unbinden.
  const g = await import("../src/telegram/group.ts");
  const shared = await import("../src/telegram/shared.ts");
  shared.createPairing(cwd);
  const ps = shared.readPairingState(cwd); shared.consumePairing(cwd, ps.token); shared.markPairingProposed(cwd, "-424242");
  shared.confirmPairing(cwd, "-424242", (await import("../src/message/session.ts")).computeSpaceId(cwd));
  const st = g.createGroupStart(cwd); g.consumeGroupStart(cwd, st.token); g.markGroupProposed(cwd, "-800");
  globalThis.fetch = async (url) => ({ ok: true, json: async () => (String(url).includes("/getMe") ? { ok: true, result: { id: 5, username: "muxbot" } } : String(url).includes("/getChatMember") ? { ok: true, result: { status: "member" } } : { ok: true, result: { message_id: 1 } }) });
  const conf = await pi.tools.telegram_group_confirm.execute("u2", { chat_id: "-800" });
  check("UNBIND-TOOL: prerequisite: confirm ok", conf.details?.ok === true, conf.content[0].text);
  const un = await pi.tools.telegram_group_unbind.execute("u3", {});
  check("UNBIND-TOOL: unbind → success + the chat in the text", un.details?.ok === true && un.details.chat_id === "-800" && /-800/.test(un.content[0].text) && /no fallback|stays disabled/i.test(un.content[0].text), un.content[0].text);
  check("UNBIND-TOOL: binding gone", g.readGroupBinding(cwd) === null);
  check("UNBIND-TOOL: legacy stays disabled (no fallback)", g.legacyStatus(cwd).legacyDisabled === true);
  const after = await pi.tools.telegram_send.execute("u4", { text: "x" });
  check("UNBIND-TOOL: a send after unbind → deny (no legacy fallback)", after.details?.ok !== true && /(disabled|not claimed)/.test(after.content[0].text), after.content[0].text);
  const again = await pi.tools.telegram_group_unbind.execute("u5", {});
  check("UNBIND-TOOL: a second unbind → an error", again.details?.ok !== true && /no group binding/.test(again.content[0].text));
  // Onboarding is available again afterwards.
  const onb = await g.groupOnboardingState(cwd, { dir: gdir, getUsername: async () => "muxbot", qr: async () => ({ ok: false, error: "x" }) });
  check("UNBIND-TOOL: onboarding available again", onb.kind === "link", JSON.stringify(onb));

  globalThis.fetch = realFetch;
  process.chdir(prevCwd);
  for (const [k, envKey] of Object.entries({ tok: "TELEGRAM_BOT_TOKEN", chat: "TELEGRAM_CHAT_ID", gdir: "MUX_TELEGRAM_LOCK_DIR", gm: "TELEGRAM_GROUP_MODE" })) {
    if (saved[k] === undefined) delete process.env[envKey]; else process.env[envKey] = saved[k];
  }
}

console.log(failures === 0 ? "\nALL TELEGRAM TOOLS TESTS PASSED" : `\n${failures} TELEGRAM TOOLS TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
