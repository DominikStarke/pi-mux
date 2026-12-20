// Standalone tests for the telegram TOOLS (src/tools/telegram.ts): registration gate,
// send reply/chat gates, invite errors, pairing flow. All fetch-mocked — no real secrets/network.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { recordReply, resolveReply, isChatAllowed, createPairing, consumePairing, markPairingProposed } from "../src/telegram/shared.ts";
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
  const saved = { tok: process.env.TELEGRAM_BOT_TOKEN, chat: process.env.TELEGRAM_CHAT_ID, all: process.env.TELEGRAM_ALLOWED_CHATS };
  process.env.TELEGRAM_BOT_TOKEN = T;
  process.env.TELEGRAM_CHAT_ID = "-100";

  // Gate unverändert: ohne Chat-ID kein telegram_send.
  delete process.env.TELEGRAM_CHAT_ID;
  const pi0 = mkPi(); registerTelegramTools(pi0, TypeStub);
  check("TOOLS: Gate ohne Chat-ID erhalten", !pi0.tools.telegram_send);
  process.env.TELEGRAM_CHAT_ID = "-100";
  const pi = mkPi(); registerTelegramTools(pi, TypeStub);
  check("TOOLS: mit Token+Chat-ID registriert (4 Tools)",
    ["telegram_send", "telegram_invite_link", "telegram_pairing_start", "telegram_pairing_confirm"].every((n) => !!pi.tools[n]));

  let calls = 0; let lastBody = ""; let lastUrl = "";
  globalThis.fetch = async (url, init) => {
    calls++; lastUrl = String(url); lastBody = String(init?.body ?? "");
    if (lastUrl.includes("/getMe")) return { ok: true, json: async () => ({ ok: true, result: { username: "mybot" } }) };
    if (lastUrl.includes("/createChatInviteLink")) return { ok: true, json: async () => ({ ok: true, result: { invite_link: "https://t.me/+abc" } }) };
    return { ok: true, json: async () => ({ ok: true, result: { message_id: 77 } }) };
  };

  // Default-Chat ohne Parameter.
  calls = 0;
  let r = await pi.tools.telegram_send.execute("t1", { text: "hi" });
  check("TOOLS: send Default-Chat", r.details?.ok === true && JSON.parse(lastBody).chat_id === "-100" && calls === 1);

  // chat_id außerhalb Allowlist → Fehler, KEIN fetch.
  calls = 0;
  r = await pi.tools.telegram_send.execute("t2", { text: "hi", chat_id: "-777" });
  check("TOOLS: nicht allowlistete chat_id → Fehler ohne Send", /not allowlisted/.test(r.content[0].text) && calls === 0);

  // reply_to ohne chat_id → Fehler (ids nur pro Chat eindeutig).
  calls = 0;
  r = await pi.tools.telegram_send.execute("t3", { text: "hi", reply_to_message_id: "10" });
  check("TOOLS: reply_to ohne chat_id → Fehler ohne Send", /requires an explicit allowlisted chat_id/.test(r.content[0].text) && calls === 0);

  // reply_to mit chat_id ohne Mapping → Fehler.
  calls = 0;
  r = await pi.tools.telegram_send.execute("t4", { text: "hi", chat_id: "-100", reply_to_message_id: "10" });
  check("TOOLS: reply_to ohne Mapping → Fehler", /unknown reply_to_message_id/.test(r.content[0].text) && calls === 0);

  // Mapping vorhanden (Poller hätte es geschrieben) → Send mit reply_to_message_id.
  recordReply(cwd, "-100", "10");
  calls = 0;
  r = await pi.tools.telegram_send.execute("t5", { text: "hi", chat_id: "-100", reply_to_message_id: "10" });
  check("TOOLS: reply_to mit Mapping → Send (JSON number)", r.details?.ok === true && typeof JSON.parse(lastBody).reply_to_message_id === "number" && JSON.parse(lastBody).reply_to_message_id === 10 && calls === 1);
  // reply_to als Nicht-Integer → Fehler vor dem Send.
  calls = 0;
  r = await pi.tools.telegram_send.execute("t5b", { text: "hi", chat_id: "-100", reply_to_message_id: "abc" });
  check("TOOLS: reply_to Nicht-Integer → Fehler ohne Send", /safe integer/.test(r.content[0].text) && calls === 0);
  check("TOOLS: ausgehende message_id im Mapping", resolveReply(cwd, "-100", "77") === "-100");

  // sendTelegramMessage-Call-Form ohne opts unverändert ({chat_id, text}).
  lastBody = "";
  await sendTelegramMessage(T, "-100", "x");
  check("TOOLS: Call-Form bleibt {chat_id, text}", JSON.stringify(Object.keys(JSON.parse(lastBody)).sort()) === '["chat_id","text"]');

  // Invite-Link: Erfolg + Fehlerpfad (not member), kein Token-Leak.
  r = await pi.tools.telegram_invite_link.execute("t6", {});
  check("TOOLS: invite Erfolg → Link im Content", /https:\/\/t\.me\/\+abc/.test(r.content[0].text));
  globalThis.fetch = async () => ({ ok: false, status: 400, json: async () => ({ ok: false, description: "bot is not a member" }) });
  r = await pi.tools.telegram_invite_link.execute("t7", {});
  check("TOOLS: invite Fehler → Meldung + admin-Hinweis, kein Token", /bot is not a member/.test(r.content[0].text) && /admin/.test(r.content[0].text) && !r.content[0].text.includes(T));
  globalThis.fetch = async (url) => {
    if (String(url).includes("/getMe")) return { ok: true, json: async () => ({ ok: true, result: { username: "mybot" } }) };
    return { ok: true, json: async () => ({ ok: true }) };
  };

  // Pairing-Flow (gehärtet): start → Proposal- Simulation → Confirm.
  const startRes = await pi.tools.telegram_pairing_start.execute("t8", {});
  check("TOOLS: pairing_start → Deep-Link mit Token", /https:\/\/t\.me\/mybot\?start=([0-9a-f]+)/.test(startRes.content[0].text));
  // Confirm OHNE pending Proposal → Ablehnung (keine beliebigen IDs).
  r = await pi.tools.telegram_pairing_confirm.execute("t9", { chat_id: "-555" });
  check("TOOLS: pairing_confirm ohne pending → ablehnen", /no pending/.test(r.content[0].text) && !isChatAllowed(cwd, "-555"));
  // Proposal simulieren (Poller: Token consumiert + pending markiert) → Confirm wirkt.
  const ptok = /start=([0-9a-f]+)/.exec(startRes.content[0].text)?.[1];
  consumePairing(cwd, ptok ?? "");
  markPairingProposed(cwd, "-555");
  r = await pi.tools.telegram_pairing_confirm.execute("t10", { chat_id: "-555" });
  check("TOOLS: pairing_confirm mit pending → allowlisted", r.details?.ok === true && isChatAllowed(cwd, "-555"));
  // Wiederholter Confirm → Ablehnung (genau einmal).
  r = await pi.tools.telegram_pairing_confirm.execute("t11", { chat_id: "-555" });
  check("TOOLS: pairing_confirm doppelt → ablehnen", /already confirmed/.test(r.content[0].text));
  // Fremder Chat (kein pending-Eintrag) → Ablehnung.
  r = await pi.tools.telegram_pairing_confirm.execute("t12", { chat_id: "-666" });
  check("TOOLS: pairing_confirm fremder Chat → ablehnen", /no pending/.test(r.content[0].text) && !isChatAllowed(cwd, "-666"));

  // Redaction: Netzwerk-Fehler mit Token in der Message → redigiert.
  globalThis.fetch = async () => { throw new Error(`connect ECONNREFUSED https://api.telegram.org/bot${T}/x`); };
  const redacted = await sendTelegramMessage(T, "-100", "x");
  check("TOOLS: sendTelegramMessage redigiert Token", redacted?.ok === false && !String(redacted.error).includes(T) && /\[redacted\]/.test(redacted.error));

  globalThis.fetch = realFetch;
  process.chdir(REPO);
  if (saved.tok === undefined) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = saved.tok;
  if (saved.chat === undefined) delete process.env.TELEGRAM_CHAT_ID; else process.env.TELEGRAM_CHAT_ID = saved.chat;
  if (saved.all === undefined) delete process.env.TELEGRAM_ALLOWED_CHATS; else process.env.TELEGRAM_ALLOWED_CHATS = saved.all;
}


console.log(failures === 0 ? "\nALL TELEGRAM TOOLS TESTS PASSED" : `\n${failures} TELEGRAM TOOLS TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
