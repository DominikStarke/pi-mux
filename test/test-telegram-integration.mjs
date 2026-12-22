// Standalone-Test for the Telegram-Poller-Integration (src/telegram/integration.ts)
// + the order/wiring in src/index.ts. No pi, no real Telegram, no
// Locks/Children (the Starter is injiziert). Start: `node test/test-telegram-integration.mjs`.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { startTelegramPoller } from "../src/telegram/integration.ts";

let failures = 0;
const check = (name, cond, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? ` — ${extra}` : ""}`);
  if (!cond) failures++;
};
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "mux-tg-int-"));
const TOKEN = "123456789:AAHsecretTokenValue";

// ─── 1. Opt-out is komplett still (umgebungsisoliert: TELEGRAM_POLL is in
//      the real env must not be set — otherwise in case through with `poll: undefined` ?? onto
//      the Env-value back and the first case would be opt-in instead of opt-out.) ─────
{
  const savedPoll = process.env.TELEGRAM_POLL;
  delete process.env.TELEGRAM_POLL;
  try {
    for (const poll of [undefined, "", "0", "true", "yes"]) {
      let called = false;
      const r = startTelegramPoller(cwd, {
        poll, token: TOKEN,
        ensureImpl: () => { called = true; return { ok: true, spawned: true }; },
      });
      check(`OPT-OUT: TELEGRAM_POLL=${JSON.stringify(poll)} → no call, no message`,
        !called && r.ok === false && r.skipped === true && r.warning === undefined);
    }
  } finally {
    if (savedPoll === undefined) delete process.env.TELEGRAM_POLL; else process.env.TELEGRAM_POLL = savedPoll;
  }
}

// ─── 2. Opt-in, Erfolg ───────────────────────────────────────────────────────
{
  let seenCwd = "";
  const r = startTelegramPoller(cwd, { poll: "1", token: TOKEN, ensureImpl: (c) => { seenCwd = c; return { ok: true, spawned: true }; } });
  check("OK: spawned → ok, no warning", r.ok === true && r.warning === undefined);
  check("OK: the cwd is passed through", seenCwd === cwd);
}
{
  const r = startTelegramPoller(cwd, { poll: "1", token: TOKEN, ensureImpl: () => ({ ok: true, already: true }) });
  check("OK: an already running poller is not an error", r.ok === true && r.warning === undefined);
}

// ─── 3. Opt-in without Token → Warning, no Starteraufruf ─────────────────────
{
  let called = false;
  // token: "" (empty) ⇒ no Env-Fallback, with it the Test independent of the shell is.
  const r = startTelegramPoller(cwd, { poll: "1", token: "", ensureImpl: () => { called = true; return { ok: true }; } });
  check("TOKEN MISSING: a warning, the starter is not called", !called && r.ok === false && !!r.warning && /TELEGRAM_BOT_TOKEN/.test(r.warning));
}

// ─── 4. error path: the starter reports ok:false ─────────────────────────────────
{
  const r = startTelegramPoller(cwd, {
    poll: "1", token: TOKEN,
    ensureImpl: () => ({ ok: false, error: `spawn failed: the bot token is already polled by workspace /other (${TOKEN})` }),
  });
  check("ERROR: ok:false → warning with message", r.ok === false && /already|polled|workspace/i.test(r.warning ?? ""));
  check("REDACTION: the token is not in the warning", !(r.warning ?? "").includes(TOKEN) && (r.warning ?? "").includes("[redacted]"));
}
{
  const r = startTelegramPoller(cwd, { poll: "1", token: TOKEN, ensureImpl: () => ({ ok: false }) });
  check("ERROR: ok:false without an error → a generic warning", r.ok === false && !!r.warning);
}
// Regression: a starter that returns undefined/null/false is no success
// (previously `!res` wrongly counted it as ok).
for (const bad of [undefined, null, false, "ok", 0]) {
  const r = startTelegramPoller(cwd, { poll: "1", token: TOKEN, ensureImpl: () => bad });
  check(`INVALID: the starter returns ${JSON.stringify(bad)} → ok:false + warning`,
    r.ok === false && !!r.warning && !(r.warning ?? "").includes(TOKEN));
}

// ─── 5. Exception from the Starter is abgefangen (Start kippt not) ───────
{
  const r = startTelegramPoller(cwd, {
    poll: "1", token: TOKEN,
    ensureImpl: () => { throw new Error(`boom with ${TOKEN} im Text`); },
  });
  check("THROW: a throwing starter → a warning instead of an exception", r.ok === false && /boom/.test(r.warning ?? ""));
  check("THROW: the token is redacted", !(r.warning ?? "").includes(TOKEN));
}

// ─── 6. the default environment is respected (without injection overrides) ────────
{
  const saved = { poll: process.env.TELEGRAM_POLL, token: process.env.TELEGRAM_BOT_TOKEN };
  let called = false;
  const spy = { ensureImpl: () => { called = true; return { ok: true }; } };
  try {
    delete process.env.TELEGRAM_POLL; delete process.env.TELEGRAM_BOT_TOKEN;
    const off = startTelegramPoller(cwd, spy);
    check("ENV: without TELEGRAM_POLL → nothing happens", !called && off.skipped === true);

    process.env.TELEGRAM_POLL = "1"; // the token is still missing
    const noToken = startTelegramPoller(cwd, spy);
    check("ENV: POLL=1 without Token → warning", !called && noToken.ok === false && !!noToken.warning);

    process.env.TELEGRAM_BOT_TOKEN = TOKEN;
    const on = startTelegramPoller(cwd, spy);
    check("ENV: POLL=1 + a token → the starter is called", called && on.ok === true);
  } finally {
    if (saved.poll === undefined) delete process.env.TELEGRAM_POLL; else process.env.TELEGRAM_POLL = saved.poll;
    if (saved.token === undefined) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = saved.token;
  }
}

// ─── 7. wiring in src/index.ts (source order) ─────────────────
{
  const src = fs.readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  const iImport = src.indexOf('from "./telegram/integration.ts"');
  const iServer = src.indexOf("await ensureServer(cwd)");
  const iSteps = src.indexOf("runTelegramSessionSteps(cwd");
  check("INDEX: the helper is imported", iImport > 0);
  check("INDEX: telegram steps AFTER ensureServer", iServer > 0 && iSteps > iServer);
  const iClear = src.indexOf("clearTelegramWidget(telegramWidgetDispose");
  check("INDEX: lifecycle cleanup BEFORE the steps", iClear > 0 && iClear < iSteps);
  check("INDEX: the steps are wired to notify", /runTelegramSessionSteps\(cwd[\s\S]{0,400}ctx\.ui\.notify/.test(src));
  check("INDEX: auto pairing as a chat message (triggerTurn false + renderer)",
    src.includes("pi.sendMessage(apMsg, { triggerTurn: false })") && src.includes("registerMessageRenderer(PAIRING_CHAT_TYPE"));
  check("INDEX: no dedup condition (reload/new show it again on purpose)",
    !src.includes("pairingAlreadyShown"));
  check("INDEX: no widget for the new display (only the old cleanup)",
    !src.includes("setPairingWidget") && src.includes("clearTelegramWidget(telegramWidgetDispose"));
  check("INDEX: no poller stop on session_shutdown",
    !/session_shutdown[\s\S]{0,400}(stopTelegram|killPoller|stopPoller)/.test(src));
  const shutdown = src.slice(src.indexOf('pi.on("session_shutdown"'));
  check("INDEX: session_shutdown cleans up the widget listener", shutdown.includes("telegramWidgetDispose"));
}

console.log(failures === 0 ? "\nALL TESTS PASSED" : `\n${failures} TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);