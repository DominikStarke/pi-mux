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
import { PAIRING_CHAT_TYPE, buildPairingChatMessage, pairingChatRenderData, GROUP_CHAT_TYPE, buildGroupChatMessage, groupChatRenderData } from "../src/telegram/chat.ts";
import { runTelegramSessionSteps, clearTelegramWidget } from "../src/telegram/integration.ts";
import { setQrRun } from "../src/telegram/qr.ts";
import { computeSpaceId } from "../src/message/session.ts";

const mkCwd = () => fs.mkdtempSync(path.join(os.tmpdir(), "mux-ap-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Umgebungsisolation: die echten Env-Werte dürfen die Default-Pfade der Tests
// nicht beeinflussen (Auto-Pairing default an, ROUTE_TO default orchestrator).
const savedEnv = {
  autoPair: process.env.TELEGRAM_AUTO_PAIR,
  routeTo: process.env.TELEGRAM_ROUTE_TO,
  poll: process.env.TELEGRAM_POLL,
};
delete process.env.TELEGRAM_AUTO_PAIR;
delete process.env.TELEGRAM_ROUTE_TO;
delete process.env.TELEGRAM_POLL;
const restoreEnv = () => {
  if (savedEnv.autoPair === undefined) delete process.env.TELEGRAM_AUTO_PAIR; else process.env.TELEGRAM_AUTO_PAIR = savedEnv.autoPair;
  if (savedEnv.routeTo === undefined) delete process.env.TELEGRAM_ROUTE_TO; else process.env.TELEGRAM_ROUTE_TO = savedEnv.routeTo;
  if (savedEnv.poll === undefined) delete process.env.TELEGRAM_POLL; else process.env.TELEGRAM_POLL = savedEnv.poll;
};
// Diese Suite prüft den PRIVATEN Pairing-Flow = Legacy-Modus: Group-Mode ist
// seit dem Gruppen-MVP default an, hier bewusst aus (TELEGRAM_GROUP_MODE=0).
process.env.TELEGRAM_GROUP_MODE = "0";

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
  // Diese Suite testet den PRIVATEN Flow = Legacy-Modus (Group-Mode aus).
  const baseOpts = (cwd, extra = {}) => ({
    agentName: "orchestrator",
    token: "T",
    groupMode: "0",
    ensureServerImpl: async () => { extra.calls?.push("server"); return true; },
    pollerImpl: () => { extra.calls?.push("poller"); return { ok: true }; },
    widgetStateImpl: async () => { extra.calls?.push("widget"); return { kind: "hidden" }; },
    ...extra,
  });

  // Reihenfolge Server → Poller → Auto-Pairing (State zurückgegeben, kein Widget).
  const a = mk();
  const resA = await runTelegramSessionSteps(a.cwd, baseOpts(a.cwd, { calls: a.calls }));
  check("ORDER: Server → Poller → Auto-Pairing-Reihenfolge", JSON.stringify(a.calls.slice(0, 3)) === '["server","poller","widget"]' && resA.autoPair?.ran === true && resA.autoPair?.state?.kind === "hidden" && !resA.dispose);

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

  // Bereits bestätigter Workspace-Chat → State confirmed, KEINE Chat-Nachricht.
  const g = mkCwd();
  const pg = createPairing(g); consumePairing(g, pg.token); markPairingProposed(g, "-555");
  confirmPairing(g, "-555", computeSpaceId(g));
  const resG = await runTelegramSessionSteps(g, {
    agentName: "orchestrator", token: "T", groupMode: "0",
    ensureServerImpl: async () => true,
    pollerImpl: () => ({ ok: true }),
  });
  check("COND: confirmed → State confirmed + keine Chat-Nachricht",
    resG.autoPair?.state?.kind === "confirmed" && buildPairingChatMessage(resG.autoPair.state) === null);
}

// ─── D2. Workspace-Gruppe: Session-Schritte (Health/Onboarding) + Chat-Daten ──
{
  const gdir = mkCwd();
  process.env.MUX_TELEGRAM_LOCK_DIR = gdir;
  const base = (cwd, extra = {}) => ({
    agentName: "orchestrator", token: "T", ensureServerImpl: async () => true, pollerImpl: () => ({ ok: true }),
    globalDir: gdir, groupMode: "1", ...extra,
  });

  // Ohne Bindung: Onboarding-State (Link), privates Auto-Pairing läuft weiter.
  const a = mkCwd();
  const resA = await runTelegramSessionSteps(a, base(a, { groupStateImpl: async () => ({ kind: "link", link: "https://t.me/muxbot?startgroup=aabb&admin=invite_users+delete_messages", expiresAt: Date.now() + 60_000 }) }));
  check("GRP: ohne Bindung → Onboarding-State link", resA.group?.ran === true && resA.group?.state?.kind === "link");
  const msgA = buildGroupChatMessage(resA.group.state);
  check("GRP: Chat-Nachricht mit Link/QR in details, Modell-Content tokenfrei",
    msgA?.customType === GROUP_CHAT_TYPE && /startgroup=aabb/.test(msgA.details.link ?? "") && !/aabb/.test(msgA.content));
  check("GRP: kein duales Onboarding — privates Pairing ist im Group-Mode suppressed", resA.autoPair?.ran === false && resA.autoPair?.skipped === "group-mode");
  const legacyMode = await runTelegramSessionSteps(mkCwd(), base(mkCwd(), { groupMode: "0", autoPair: "1" }));
  check("GRP: TELEGRAM_GROUP_MODE=0 → privates Auto-Pairing wie bisher (Rollback)", legacyMode.autoPair?.ran === true && legacyMode.group?.skipped === "group-mode-off");

  // Bestehende Bindung → Health wird geprüft, privates Auto-Pairing unterdrückt.
  const b = mkCwd();
  fs.mkdirSync(path.join(b, ".mux"), { recursive: true });
  fs.writeFileSync(path.join(b, ".mux", "telegram-group.json"), JSON.stringify({ space: computeSpaceId(b), chatId: "-700", kind: "group", confirmedAt: new Date().toISOString() }));
  const resB = await runTelegramSessionSteps(b, base(b, { healthImpl: () => ({ ok: false, status: "bot-not-admin", detail: "bot demoted" }) }));
  check("GRP: Bindung → Health zurückgegeben (kein Legacy-Fallback)", resB.group?.ran === true && resB.group?.health?.status === "bot-not-admin" && resB.group?.chatId === "-700");
  check("GRP: Bindung → privates Auto-Pairing unterdrückt (group-mode)", resB.autoPair?.skipped === "group-mode");
  const notes = [];
  await runTelegramSessionSteps(b, base(b, { healthImpl: () => ({ ok: false, status: "router-dead", detail: "kein frischer Router-State" }), notify: (m) => notes.push(m) }));
  check("GRP: unhealthy Health → Warnung an die Session", notes.some((m) => /router-dead/.test(m)), JSON.stringify(notes));

  // Gates gelten auch für die Gruppe.
  const c = mkCwd();
  check("GRP: poller inaktiv → group skipped", (await runTelegramSessionSteps(c, base(c, { pollerImpl: () => ({ ok: false, skipped: true }) }))).group?.skipped === "poller-nicht-aktiv");
  check("GRP: falscher Agent → group skipped", (await runTelegramSessionSteps(mkCwd(), base(mkCwd(), { agentName: "worker" }))).group?.skipped === "falscher-agent");

  // Renderer-Daten: collapsed ohne QR, expanded mit Schritthinweis.
  const collapsed = groupChatRenderData(msgA, false, "F2 to show QR/link");
  check("GRP-RENDER: collapsed = Link + Expand-Hinweis (kein QR)", collapsed.lines.length === 2 && /startgroup=/.test(collapsed.lines[0]) && collapsed.lines[1] === "F2 to show QR/link" && !collapsed.lines.some((l) => l.includes("█")));
  const expanded = groupChatRenderData(msgA, true);
  check("GRP-RENDER: expanded nennt Admin-Invite + Confirm-Schritt", expanded.lines.some((l) => /Admin/.test(l)) && expanded.lines.some((l) => /telegram_group_confirm/.test(l)));
  const pendingMsg = buildGroupChatMessage({ kind: "pending", chatId: "-700" });
  check("GRP: pending → eigener Hinweis (nicht 'ready for link/QR')", pendingMsg?.details.pending === true && pendingMsg.details.link === undefined && /proposal received/.test(pendingMsg.content) && !/onboarding ready/.test(pendingMsg.content));
  const order = groupChatRenderData(msgA, true).lines.join(" | ");
  check("GRP: expanded nennt die Reihenfolge (Link/QR → Gruppe wählen → Bot als Mitglied → confirm)",
    /Link öffnen/.test(order) && order.indexOf("auswählen") < order.indexOf("als Mitglied hinzufügen") && order.indexOf("als Mitglied hinzufügen") < order.indexOf("telegram_group_confirm"), order);
  check("GRP: confirmed/hidden → keine Nachricht", buildGroupChatMessage({ kind: "confirmed", chatId: "-1" }) === null && buildGroupChatMessage({ kind: "hidden" }) === null);
  const tokenOnly = buildGroupChatMessage({ kind: "token-only", token: "abcd", expiresAt: 1 });
  check("GRP: token-only → Token in details", tokenOnly?.details.isTokenOnly === true && !/abcd/.test(tokenOnly.content));
  delete process.env.MUX_TELEGRAM_LOCK_DIR;
}

// ─── E. Auto-Pairing als Chat-Nachricht (Inhalt/Details/Dedup/Renderer-Daten) ───
{
  const cwd = mkCwd();
  setQrRun(fakeQr);
  // pending → KEINE Nachricht (kein doppeltes QR bei Proposal/Confirm-Fluss).
  const p = createPairing(cwd);
  consumePairing(cwd, p.token);
  markPairingProposed(cwd, "-999");
  check("CHAT: pending → keine Nachricht", buildPairingChatMessage({ kind: "pending", chatId: "-999" }) === null);
  check("CHAT: confirmed/hidden → keine Nachricht",
    buildPairingChatMessage({ kind: "confirmed" }) === null && buildPairingChatMessage({ kind: "hidden" }) === null);

  // link-Zustand mit echtem QR: Nachricht + Render-Daten.
  setQrRun(); // echter qrencode
  const cwd2 = mkCwd();
  const res2 = await runTelegramSessionSteps(cwd2, {
    agentName: "orchestrator", token: "T",
    ensureServerImpl: async () => true,
    pollerImpl: () => ({ ok: true }),
    getUsername: botUser,
  });
  const msg = buildPairingChatMessage(res2.autoPair.state);
  check("CHAT: link → Nachricht mit customType + display", msg?.customType === PAIRING_CHAT_TYPE && msg?.display === true);
  check("CHAT: Modell-Content ohne Token/QR", !/[0-9a-f]{16}/.test(msg?.content ?? "") && !/█/.test(msg?.content ?? "") && /pairing ready/.test(msg?.content ?? ""));
  check("CHAT: details tragen Link/Token/QR (UI-only)", /\?start=[0-9a-f]{16}$/.test(msg?.details?.link ?? "") && !!msg?.details?.token && !!msg?.details?.qr);
  const qrLines = (msg?.details?.qr ?? "").split("\n").filter(Boolean);
  check("CHAT: QR hat >10 Zeilen (Widget-Limit entfällt im Chat)", qrLines.length > 10, `lines=${qrLines.length}`);
  const collapsed = pairingChatRenderData(msg, false);
  check("CHAT: collapsed zeigt echten Link + Hint (kein QR)",
    collapsed.lines.some((l) => /Link: https:\/\/t\.me\/mybot/.test(l))
    && collapsed.lines.some((l) => /Ctrl\+O to show QR\/link/.test(l))
    && !collapsed.lines.some((l) => /█/.test(l)));
  // Custom keyHint (User-Keybindings) wird respektiert.
  const collapsedCustom = pairingChatRenderData(msg, false, "F2 to show QR/link");
  check("CHAT: collapsed custom keyHint", collapsedCustom.lines.some((l) => /F2 to show QR\/link/.test(l)) && !collapsedCustom.lines.some((l) => /Ctrl\+O/.test(l)));
  const expanded = pairingChatRenderData(msg, true);
  check("CHAT: expanded enthält alle QR-Zeilen + Link", expanded.lines.length >= qrLines.length + 2 && expanded.lines.some((l) => /Link: https:\/\/t\.me\/mybot/.test(l)));

  // Dedup pro pi-Session (sessionManager-Einträge): gleicher Token → keine Duplikate.
  // bewusst KEINE Dedup: der Builder liefert bei JEDEM Aufruf eine Nachricht —
  // reload/new zeigen bewusst erneut; „genau eine pro Start" liegt am Aufrufer.
  check("CHAT: kein Dedup — Builder liefert jeden Start eine Nachricht",
    buildPairingChatMessage(res2.autoPair.state) !== null && buildPairingChatMessage(res2.autoPair.state) !== null);

  // QR-Fehler → qrError in details + Fallback im expanded-Render.
  setQrRun(async () => ({ ok: false, error: "ENOENT" }));
  const cwd3 = mkCwd();
  const res3 = await runTelegramSessionSteps(cwd3, {
    agentName: "orchestrator", token: "T",
    ensureServerImpl: async () => true,
    pollerImpl: () => ({ ok: true }),
    getUsername: botUser,
  });
  const msg3 = buildPairingChatMessage(res3.autoPair.state);
  check("CHAT: QR-Fehler → qrError in details, Textlink bleibt",
    /ENOENT/.test(msg3?.details?.qrError ?? "") && /https:\/\/t\.me\/mybot/.test(msg3?.details?.link ?? "")
    && pairingChatRenderData(msg3, true).lines.some((l) => /QR nicht verfügbar \(ENOENT\)/.test(l)));

  // getMe-Fehler → token-only; Render nennt manuellen Link, kein mybot-Link.
  const cwd4 = mkCwd();
  const res4 = await runTelegramSessionSteps(cwd4, {
    agentName: "orchestrator", token: "T",
    ensureServerImpl: async () => true,
    pollerImpl: () => ({ ok: true }),
    getUsername: async () => null,
  });
  const msg4 = buildPairingChatMessage(res4.autoPair.state);
  check("CHAT: getMe-Fehler → token-only-Nachricht mit manuellem Link-Hinweis",
    msg4?.details?.isTokenOnly === true && pairingChatRenderData(msg4, true).lines.some((l) => /manuell bauen/.test(l))
    && !pairingChatRenderData(msg4, true).lines.some((l) => /t\.me\/mybot/.test(l)));
  setQrRun();

  // Kein Listener-Leak: Schritte registrieren keinen Pairing-Listener (kein dispose),
  // Confirm danach wirkt ohne Nebeneffekte.
  check("CHAT: keine steps-Listener (kein dispose)", !res2.dispose && !res3.dispose && !res4.dispose);
  const cwd5 = mkCwd();
  const p5 = createPairing(cwd5); consumePairing(cwd5, p5.token); markPairingProposed(cwd5, "-777");
  check("CHAT: Confirm ohne Listener wirkt", confirmPairing(cwd5, "-777", computeSpaceId(cwd5)).ok === true);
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

// ─── H. Lifecycle: Dedup gleiche/neue Session + alter Widget-Cleanup ───────────
{
  const cwd = mkCwd();
  // Erster Start → Auto-Pairing-State link → Chat-Nachricht baubar.
  const res1 = await runTelegramSessionSteps(cwd, {
    agentName: "orchestrator", token: "T",
    ensureServerImpl: async () => true,
    pollerImpl: () => ({ ok: true }),
    getUsername: botUser,
  });
  const msg1 = buildPairingChatMessage(res1.autoPair.state);
  check("LIFE: erster Start → Chat-Nachricht (link)", msg1?.customType === PAIRING_CHAT_TYPE);
  // reload UND new zeigen bewusst erneut (keine Dedup-Bedingung im Aufrufer).
  check("LIFE: reload/new bewusst erneut (Builder ohne Dedup-Guard)",
    buildPairingChatMessage(res1.autoPair.state) !== null && buildPairingChatMessage(res1.autoPair.state) !== null);
  // Alten truncated Widget bei jedem Start clearen (Setter erhält undefined).
  let w = "unset";
  clearTelegramWidget(null, (l) => { w = l; });
  check("LIFE: altes Widget wird gecleart", w === undefined);
  // Zweiter Start mit Opt-out → kein State, keine Nachricht.
  const res2 = await runTelegramSessionSteps(cwd, {
    agentName: "orchestrator", token: "T", autoPair: "0",
    ensureServerImpl: async () => true,
    pollerImpl: () => ({ ok: true }),
  });
  check("LIFE: zweiter Start opt-out → kein State/keine Nachricht",
    res2.autoPair?.skipped === "opt-out" && !res2.autoPair?.state);
  // Helper wirft auch bei defektem Dispose/Setter nicht.
  clearTelegramWidget(() => { throw new Error("x"); }, () => { throw new Error("y"); });
  check("LIFE: clearTelegramWidget wirft nie", true);
}

console.log(failures === 0 ? "\nALL AUTO-PAIRING TESTS PASSED" : `\n${failures} AUTO-PAIRING TEST(S) FAILED`);
restoreEnv();
process.exit(failures === 0 ? 0 : 1);
