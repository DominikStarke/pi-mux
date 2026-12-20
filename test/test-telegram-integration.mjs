// Standalone-Test für die Telegram-Poller-Integration (src/telegram/integration.ts)
// + Reihenfolge/Verdrahtung in src/index.ts. Kein pi, kein echtes Telegram, keine
// Locks/Children (der Starter ist injiziert). Start: `node test/test-telegram-integration.mjs`.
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

// ─── 1. Opt-out ist komplett still (umgebungsisoliert: TELEGRAM_POLL ist in
//      der echten Env nicht gesetzt — sonst fällt `poll: undefined` über ?? auf
//      den Env-Wert zurück und der erste Fall wäre Opt-in statt Opt-out.) ─────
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
      check(`OPT-OUT: TELEGRAM_POLL=${JSON.stringify(poll)} → kein Aufruf, keine Meldung`,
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
  check("OK: spawned → ok, keine warning", r.ok === true && r.warning === undefined);
  check("OK: cwd durchgereicht", seenCwd === cwd);
}
{
  const r = startTelegramPoller(cwd, { poll: "1", token: TOKEN, ensureImpl: () => ({ ok: true, already: true }) });
  check("OK: bereits laufender Poller ist kein Fehler", r.ok === true && r.warning === undefined);
}

// ─── 3. Opt-in ohne Token → Warning, kein Starteraufruf ─────────────────────
{
  let called = false;
  // token: "" (leer) ⇒ kein Env-Fallback, damit der Test unabhängig von der Shell ist.
  const r = startTelegramPoller(cwd, { poll: "1", token: "", ensureImpl: () => { called = true; return { ok: true }; } });
  check("TOKEN FEHLT: Warning, Starter nicht aufgerufen", !called && r.ok === false && !!r.warning && /TELEGRAM_BOT_TOKEN/.test(r.warning));
}

// ─── 4. Fehlerpfad: Starter meldet ok:false ─────────────────────────────────
{
  const r = startTelegramPoller(cwd, {
    poll: "1", token: TOKEN,
    ensureImpl: () => ({ ok: false, error: `spawn failed: Bot-Token wird bereits von Workspace /other gepollt (${TOKEN})` }),
  });
  check("ERROR: ok:false → warning mit Meldung", r.ok === false && /already|pollt|Workspace/.test(r.warning ?? ""));
  check("REDACTION: Token nicht in der warning", !(r.warning ?? "").includes(TOKEN) && (r.warning ?? "").includes("[redacted]"));
}
{
  const r = startTelegramPoller(cwd, { poll: "1", token: TOKEN, ensureImpl: () => ({ ok: false }) });
  check("ERROR: ok:false ohne error → generische warning", r.ok === false && !!r.warning);
}
// Regression: ein Starter, der undefined/null/false zurückgibt, ist kein Erfolg
// (vorher wurde `!res` fälschlich als ok gewertet).
for (const bad of [undefined, null, false, "ok", 0]) {
  const r = startTelegramPoller(cwd, { poll: "1", token: TOKEN, ensureImpl: () => bad });
  check(`INVALID: Starter liefert ${JSON.stringify(bad)} → ok:false + warning`,
    r.ok === false && !!r.warning && !(r.warning ?? "").includes(TOKEN));
}

// ─── 5. Exception aus dem Starter wird abgefangen (Start kippt nicht) ───────
{
  const r = startTelegramPoller(cwd, {
    poll: "1", token: TOKEN,
    ensureImpl: () => { throw new Error(`boom mit ${TOKEN} im Text`); },
  });
  check("THROW: werfender Starter → warning statt Exception", r.ok === false && /boom/.test(r.warning ?? ""));
  check("THROW: Token redigiert", !(r.warning ?? "").includes(TOKEN));
}

// ─── 6. Default-Umgebung wird respektiert (ohne Injection-Overrides) ────────
{
  const saved = { poll: process.env.TELEGRAM_POLL, token: process.env.TELEGRAM_BOT_TOKEN };
  let called = false;
  const spy = { ensureImpl: () => { called = true; return { ok: true }; } };
  try {
    delete process.env.TELEGRAM_POLL; delete process.env.TELEGRAM_BOT_TOKEN;
    const off = startTelegramPoller(cwd, spy);
    check("ENV: ohne TELEGRAM_POLL → still", !called && off.skipped === true);

    process.env.TELEGRAM_POLL = "1"; // Token fehlt weiter
    const noToken = startTelegramPoller(cwd, spy);
    check("ENV: POLL=1 ohne Token → warning", !called && noToken.ok === false && !!noToken.warning);

    process.env.TELEGRAM_BOT_TOKEN = TOKEN;
    const on = startTelegramPoller(cwd, spy);
    check("ENV: POLL=1 + Token → Starter aufgerufen", called && on.ok === true);
  } finally {
    if (saved.poll === undefined) delete process.env.TELEGRAM_POLL; else process.env.TELEGRAM_POLL = saved.poll;
    if (saved.token === undefined) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = saved.token;
  }
}

// ─── 7. Verdrahtung in src/index.ts (Quelltext-Reihenfolge) ─────────────────
{
  const src = fs.readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  const iImport = src.indexOf('from "./telegram/integration.ts"');
  const iServer = src.indexOf("await ensureServer(cwd)");
  const iSteps = src.indexOf("runTelegramSessionSteps(cwd");
  check("INDEX: Helper importiert", iImport > 0);
  check("INDEX: Telegram-Schritte NACH ensureServer", iServer > 0 && iSteps > iServer);
  const iClear = src.indexOf("clearTelegramWidget(telegramWidgetDispose");
  check("INDEX: Lifecycle-Cleanup VOR den Schritten", iClear > 0 && iClear < iSteps);
  check("INDEX: Schritte verdrahten notify", /runTelegramSessionSteps\(cwd[\s\S]{0,400}ctx\.ui\.notify/.test(src));
  check("INDEX: Auto-Pairing als Chat-Nachricht (triggerTurn false + Renderer)",
    src.includes("pi.sendMessage(apMsg, { triggerTurn: false })") && src.includes("registerMessageRenderer(PAIRING_CHAT_TYPE"));
  check("INDEX: keine Dedup-Bedingung (reload/new zeigen bewusst erneut)",
    !src.includes("pairingAlreadyShown"));
  check("INDEX: kein Widget für die neue Anzeige (nur altes Cleanup)",
    !src.includes("setPairingWidget") && src.includes("clearTelegramWidget(telegramWidgetDispose"));
  check("INDEX: kein Poller-Stopp bei session_shutdown",
    !/session_shutdown[\s\S]{0,400}(stopTelegram|killPoller|stopPoller)/.test(src));
  const shutdown = src.slice(src.indexOf('pi.on("session_shutdown"'));
  check("INDEX: session_shutdown räumt Widget-Listener ab", shutdown.includes("telegramWidgetDispose"));
}

console.log(failures === 0 ? "\nALL TESTS PASSED" : `\n${failures} TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);