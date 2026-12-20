// Standalone tests for telegram workspace auto-pairing (src/telegram/autopair.ts,
// integration.ts steps, shared workspace status). No real network (getUsername/
// QR-runner injected), no pi.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  createPairing, consumePairing, markPairingProposed, confirmPairing,
  readWorkspacePairing, allowedChats, isChatAllowed, onPairingChanged,
} from "../src/telegram/shared.ts";
import { ensureWorkspacePairing, pairingWidgetState, pairingWidgetLines } from "../src/telegram/autopair.ts";
import { runTelegramSessionSteps, clearTelegramWidget } from "../src/telegram/integration.ts";
import { setQrRun } from "../src/telegram/qr.ts";
import { computeSpaceId } from "../src/message/session.ts";

const mkCwd = () => fs.mkdtempSync(path.join(os.tmpdir(), "mux-ap-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (name, cond, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? ` — ${extra}` : ""}`);
  if (!cond) failures++;
};
const fakeQr = async () => ({ ok: true, output: "█▀█ qr" });
const botUser = async () => "mybot";

// ─── A. Workspace-Status + Confirm-Bindung ────────────────────────────────────
{
  const cwd = mkCwd();
  // TELEGRAM_CHAT_ID allein gilt NICHT als Workspace-Pairing.
  const savedChat = process.env.TELEGRAM_CHAT_ID;
  process.env.TELEGRAM_CHAT_ID = "-100";
  check("WS: TELEGRAM_CHAT_ID allein → kein Workspace-Pairing", readWorkspacePairing(cwd, computeSpaceId(cwd)) === null);

  // Proposal simulieren → confirm schreibt Workspace-Status additiv.
  const { token } = createPairing(cwd);
  consumePairing(cwd, token);
  markPairingProposed(cwd, "-555");
  const spA = computeSpaceId(cwd);
  const r = confirmPairing(cwd, "-555", spA);
  const ws = readWorkspacePairing(cwd, spA);
  check("WS: confirm schreibt space/chatId/confirmedAt",
    r.ok && ws?.space === spA && ws?.chatId === "-555" && !!ws?.confirmedAt);
  // Fremde/kopierte Workspace-Datei (falsche space) gilt NICHT als bestätigt.
  fs.writeFileSync(path.join(cwd, ".mux", "telegram-workspace.json"), JSON.stringify({ space: "sp-falsch", chatId: "-555", confirmedAt: new Date().toISOString() }));
  check("WS: falsche space → nicht bestätigt (null)", readWorkspacePairing(cwd, spA) === null);
  // Manuell gepaarte Chats in der Allowlist bleiben erhalten (additiv).
  check("WS: Allowlist-Eintrag bleibt (additiv)", isChatAllowed(cwd, "-555"));
  process.env.TELEGRAM_ALLOWED_CHATS = "-777";
  check("WS: weitere allowlistete Chats unangetastet", isChatAllowed(cwd, "-777") && allowedChats(cwd).includes("-555"));
  delete process.env.TELEGRAM_ALLOWED_CHATS;
  if (savedChat === undefined) delete process.env.TELEGRAM_CHAT_ID; else process.env.TELEGRAM_CHAT_ID = savedChat;
}

// ─── B. Token-Reuse / Expiry / Pending ────────────────────────────────────────
{
  const cwd = mkCwd();
  const first = await ensureWorkspacePairing(cwd, { token: "T", getUsername: botUser });
  check("AP: erster Lauf → link mit Token", first.status === "link" && /start=[0-9a-f]{16}/.test(first.link ?? ""));
  const second = await ensureWorkspacePairing(cwd, { token: "T", getUsername: botUser });
  check("AP: gültiger offener Token wird wiederverwendet (kein Ersatz)", second.status === "link" && second.token === first.token);

  // Abgelaufen → neu erzeugen.
  const cwd2 = mkCwd();
  const stale = createPairing(cwd2, -1);
  const regen = await ensureWorkspacePairing(cwd2, { token: "T", getUsername: botUser });
  check("AP: expired → neuer Token", regen.status === "link" && regen.token !== stale.token);

  // Pending Proposal wird NICHT überschrieben.
  const cwd3 = mkCwd();
  const p = createPairing(cwd3);
  consumePairing(cwd3, p.token);
  markPairingProposed(cwd3, "-999");
  const pend = await ensureWorkspacePairing(cwd3, { token: "T", getUsername: botUser });
  check("AP: pending → Status pending, Token unverändert", pend.status === "pending" && pend.token === p.token && pend.chatId === "-999");

  // Bestätigt → confirmed, kein neuer Link.
  confirmPairing(cwd3, "-999", computeSpaceId(cwd3));
  const conf = await ensureWorkspacePairing(cwd3, { token: "T", getUsername: botUser });
  check("AP: confirmed → Status confirmed", conf.status === "confirmed" && conf.chatId === "-999");
}

// ─── C. Lock-Konkurrenz (mehrere Prozesse erzeugen keine konkurrierenden Links) ─
{
  const cwd = mkCwd();
  fs.mkdirSync(path.join(cwd, ".mux"), { recursive: true });
  // Lebender fremder Holder (eigener Pid zählt als lebend) → skip, kein Lock-Ersatz.
  const lockFile = path.join(cwd, ".mux", "telegram-autopair.lock");
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, ts: Date.now(), cwd }));
  const res = await ensureWorkspacePairing(cwd, { token: "T", getUsername: botUser, alive: () => true });
  check("AP: Lock gehalten (lebend) → skip, kein konkurrierender Link", res.status === "skip" && !res.link);
  // Stale (Pid tot) → Takeover, Erzeugung läuft.
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 999999, ts: Date.now() - 600_000 }));
  const res2 = await ensureWorkspacePairing(cwd, { token: "T", getUsername: botUser, alive: () => false });
  check("AP: stale Lock → Takeover + link", res2.status === "link" && !!res2.link);
  check("AP: Lock nach Erfolg freigegeben", !fs.existsSync(lockFile));
}

// ─── D. Bedingungen: Opt-out / falscher Agent / parent / confirmed ────────────
{
  const mk = () => {
    const cwd = mkCwd();
    return { cwd, calls: [] };
  };
  const baseOpts = (cwd, extra = {}) => ({
    agentName: "orchestrator",
    token: "T",
    ensureServerImpl: async () => { extra.calls?.push("server"); return true; },
    pollerImpl: () => { extra.calls?.push("poller"); return { ok: true }; },
    widgetStateImpl: async () => { extra.calls?.push("widget"); return { kind: "hidden" }; },
    setPairingWidget: () => extra.calls?.push("widget-set"),
    ...extra,
  });

  // Reihenfolge Server → Poller → Auto/Widget.
  const a = mk();
  const resA = await runTelegramSessionSteps(a.cwd, baseOpts(a.cwd, { calls: a.calls }));
  check("ORDER: Server → Poller → Widget-Reihenfolge", JSON.stringify(a.calls.slice(0, 3)) === '["server","poller","widget"]' && resA.autoPair?.ran === true);

  // Server-Fehler → kein Poller, kein Auto.
  const b = mk();
  await runTelegramSessionSteps(b.cwd, baseOpts(b.cwd, { calls: b.calls, ensureServerImpl: async () => { b.calls.push("server"); return false; } }));
  check("ORDER: server nicht ok → kein Poller/Auto", JSON.stringify(b.calls) === '["server"]');

  // Poller-Opt-out → Auto skipped.
  const c = mk();
  const resC = await runTelegramSessionSteps(c.cwd, baseOpts(c.cwd, { calls: c.calls, pollerImpl: () => ({ ok: false, skipped: true }) }));
  check("COND: poller nicht aktiv → auto skipped", resC.autoPair?.skipped === "poller-nicht-aktiv");

  // Opt-out TELEGRAM_AUTO_PAIR=0.
  const d = mk();
  const resD = await runTelegramSessionSteps(d.cwd, baseOpts(d.cwd, { calls: d.calls, autoPair: "0" }));
  check("COND: TELEGRAM_AUTO_PAIR=0 → opt-out", resD.autoPair?.skipped === "opt-out");

  // Falscher Agent.
  const e = mk();
  const resE = await runTelegramSessionSteps(e.cwd, baseOpts(e.cwd, { calls: e.calls, agentName: "worker" }));
  check("COND: falscher Agent → skipped", resE.autoPair?.skipped === "falscher-agent");

  // Parent-deklariert.
  const f = mk();
  const resF = await runTelegramSessionSteps(f.cwd, baseOpts(f.cwd, { calls: f.calls, hasParent: true }));
  check("COND: parent-deklariert → skipped", resF.autoPair?.skipped === "parent-deklariert");

  // Bereits bestätigter Workspace-Chat → Widget clear (undefined).
  const g = mkCwd();
  const pg = createPairing(g); consumePairing(g, pg.token); markPairingProposed(g, "-555");
  confirmPairing(g, "-555", computeSpaceId(g));
  let gWidget = "unset";
  await runTelegramSessionSteps(g, {
    agentName: "orchestrator", token: "T",
    ensureServerImpl: async () => true,
    pollerImpl: () => ({ ok: true }),
    setPairingWidget: (lines) => { gWidget = lines; },
  });
  check("COND: confirmed → Widget clear (undefined)", gWidget === undefined);
}

// ─── E. Widget: pending/link/confirmed-Zustände, Clear bei Bestätigung ────────
{
  const cwd = mkCwd();
  setQrRun(fakeQr);
  // pending-Zustand: Proposal vorhanden, noch nicht bestätigt.
  const p = createPairing(cwd);
  consumePairing(cwd, p.token);
  markPairingProposed(cwd, "-999");
  let widget = "unset";
  let disposed = null;
  const res = await runTelegramSessionSteps(cwd, {
    agentName: "orchestrator", token: "T",
    ensureServerImpl: async () => true,
    pollerImpl: () => ({ ok: true }),
    setPairingWidget: (lines) => { widget = lines; },
  });
  disposed = res.dispose;
  check("WIDGET: pending-Zustand zeigt Warten + confirm-Hinweis",
    Array.isArray(widget) && widget.some((l) => /Warte auf Bestätigung/.test(l)) && widget.some((l) => l.includes("-999")));
  // Bestätigung im selben Prozess → Listener rendert neu → confirmed → clear.
  confirmPairing(cwd, "-999", computeSpaceId(cwd));
  await sleep(50); // async Listener
  check("WIDGET: bei Bestätigung clear (confirmed → undefined)", widget === undefined);
  disposed?.();

  // link-Zustand mit QR-Zeilen.
  const cwd2 = mkCwd();
  let w2 = "unset";
  await runTelegramSessionSteps(cwd2, {
    agentName: "orchestrator", token: "T",
    ensureServerImpl: async () => true,
    pollerImpl: () => ({ ok: true }),
    setPairingWidget: (lines) => { w2 = lines; },
    getUsername: botUser,
  });
  check("WIDGET: link-Zustand enthält Link + QR + Ablauf",
    Array.isArray(w2) && w2.some((l) => /https:\/\/t\.me\/mybot\?start=/.test(l)) && w2.some((l) => l.includes("█▀█ qr")) && w2.some((l) => /gültig bis/.test(l)));

  // QR-Fehler → Fallback-Notice im Widget.
  setQrRun(async () => ({ ok: false, error: "ENOENT" }));
  const cwd3 = mkCwd();
  let w3 = "unset";
  await runTelegramSessionSteps(cwd3, {
    agentName: "orchestrator", token: "T",
    ensureServerImpl: async () => true,
    pollerImpl: () => ({ ok: true }),
    setPairingWidget: (lines) => { w3 = lines; },
    getUsername: botUser,
  });
  check("WIDGET: QR-Fehler → Fallback-Notice, Textlink bleibt",
    Array.isArray(w3) && w3.some((l) => /QR nicht verfügbar/.test(l)) && w3.some((l) => /https:\/\/t\.me\/mybot/.test(l)));

  // getMe-Fehler → token-only-Zustand (manueller Link), kein ungültiger QR/Link.
  const cwd4 = mkCwd();
  let w4 = "unset";
  await runTelegramSessionSteps(cwd4, {
    agentName: "orchestrator", token: "T",
    ensureServerImpl: async () => true,
    pollerImpl: () => ({ ok: true }),
    setPairingWidget: (lines) => { w4 = lines; },
    getUsername: async () => null,
  });
  check("WIDGET: getMe-Fehler → token-only mit manuellem Link-Hinweis",
    Array.isArray(w4) && w4.some((l) => /Token:/.test(l)) && w4.some((l) => /manuell bauen/.test(l)) && !w4.some((l) => /t\.me\/mybot/.test(l)));
  setQrRun();
}

// ─── F. Widget-State-Helfer direkt (pairingWidgetLines) ───────────────────────
{
  check("LINES: confirmed → undefined (clear)", pairingWidgetLines({ kind: "confirmed" }) === undefined);
  check("LINES: hidden → undefined", pairingWidgetLines({ kind: "hidden" }) === undefined);
  const st = await pairingWidgetState(mkCwd(), { token: "T", getUsername: botUser });
  check("STATE: frischer Workspace → link", st.kind === "link" && /mybot/.test(st.link ?? ""));
}

// ─── G. Manuelle Zusatz-Chats neben Workspace-Pairing ─────────────────────────
{
  const cwd = mkCwd();
  // Workspace-Chat A pairen.
  const pa = createPairing(cwd); consumePairing(cwd, pa.token); markPairingProposed(cwd, "-111");
  confirmPairing(cwd, "-111", computeSpaceId(cwd));
  // Zusätzlicher Chat B per manuellem Flow (neuer Token, eigene Proposal, Confirm).
  const pb = createPairing(cwd); consumePairing(cwd, pb.token); markPairingProposed(cwd, "-222");
  const rb = confirmPairing(cwd, "-222", computeSpaceId(cwd));
  check("MANUAL: zweiter Chat bestätigbar", rb.ok && isChatAllowed(cwd, "-222"));
  check("MANUAL: beide Chats in Allowlist", isChatAllowed(cwd, "-111") && isChatAllowed(cwd, "-222"));
  check("MANUAL: Workspace-Status zeigt letzten Confirm (B)", readWorkspacePairing(cwd, computeSpaceId(cwd))?.chatId === "-222");
}

// ─── H. Lifecycle: Cleanup bei wiederholtem Start (kein Listener-Leak/stale Widget) ───
{
  // Erster Start → Widget gesetzt (link-Zustand).
  const cwd = mkCwd();
  let w = "unset";
  const res1 = await runTelegramSessionSteps(cwd, {
    agentName: "orchestrator", token: "T",
    ensureServerImpl: async () => true,
    pollerImpl: () => ({ ok: true }),
    setPairingWidget: (l) => { w = l; },
    getUsername: botUser,
  });
  check("LIFE: erster Start → Widget gesetzt", Array.isArray(w));
  // Cleanup vor zweitem Start: dispose + clear über den (neuen) Setter.
  clearTelegramWidget(res1.dispose ?? null, (l) => { w = l; });
  check("LIFE: Cleanup → Widget cleared", w === undefined);
  // Zweiter Start mit Opt-out → kein neuer Listener, Zustand bleibt cleared.
  const res2 = await runTelegramSessionSteps(cwd, {
    agentName: "orchestrator", token: "T", autoPair: "0",
    ensureServerImpl: async () => true,
    pollerImpl: () => ({ ok: true }),
    setPairingWidget: (l) => { w = l; },
  });
  check("LIFE: zweiter Start opt-out → Widget bleibt cleared, kein Listener",
    res2.autoPair?.skipped === "opt-out" && w === undefined && !res2.dispose);
  // Helper wirft auch bei defektem Dispose/Setter nicht.
  clearTelegramWidget(() => { throw new Error("x"); }, () => { throw new Error("y"); });
  check("LIFE: clearTelegramWidget wirft nie", true);
}

console.log(failures === 0 ? "\nALL AUTO-PAIRING TESTS PASSED" : `\n${failures} AUTO-PAIRING TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
