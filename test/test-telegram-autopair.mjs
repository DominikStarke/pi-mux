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
// environment isolation: the real env-values must not touch the tests' default paths
// are not affected (auto pairing on by default, ROUTE_TO defaults to orchestrator).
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
// This suite checks the PRIVATE pairing flow = legacy mode: group mode is
// on by default since the group MVP, deliberately off here (TELEGRAM_GROUP_MODE=0).
process.env.TELEGRAM_GROUP_MODE = "0";

let failures = 0;
const check = (name, cond, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? ` — ${extra}` : ""}`);
  if (!cond) failures++;
};
const fakeQr = async () => ({ ok: true, output: "█▀█ qr" });
const botUser = async () => "mybot";

// ─── A. Workspace-Status + Confirm-binding ────────────────────────────────────
{
  const cwd = mkCwd();
  // TELEGRAM_CHAT_ID alone does NOT count as Workspace-Pairing.
  const savedChat = process.env.TELEGRAM_CHAT_ID;
  process.env.TELEGRAM_CHAT_ID = "-100";
  check("WS: TELEGRAM_CHAT_ID alone → no workspace pairing", readWorkspacePairing(cwd, computeSpaceId(cwd)) === null);

  // Proposal simulieren → confirm writes Workspace-Status additiv.
  const { token } = createPairing(cwd);
  consumePairing(cwd, token);
  markPairingProposed(cwd, "-555");
  const spA = computeSpaceId(cwd);
  const r = confirmPairing(cwd, "-555", spA);
  const ws = readWorkspacePairing(cwd, spA);
  check("WS: confirm writes space/chatId/confirmedAt",
    r.ok && ws?.space === spA && ws?.chatId === "-555" && !!ws?.confirmedAt);
  // Foreign/copied Workspace-file (wrong space) does NOT count as confirmed.
  fs.writeFileSync(path.join(cwd, ".mux", "telegram-workspace.json"), JSON.stringify({ space: "sp-falsch", chatId: "-555", confirmedAt: new Date().toISOString() }));
  check("WS: wrong space → not confirmed (null)", readWorkspacePairing(cwd, spA) === null);
  // Manuell gepaarte Chats in the Allowlist stay kept (additiv).
  check("WS: the allowlist entry stays (additive)", isChatAllowed(cwd, "-555"));
  process.env.TELEGRAM_ALLOWED_CHATS = "-777";
  check("WS: other allowlisted chats are untouched", isChatAllowed(cwd, "-777") && allowedChats(cwd).includes("-555"));
  delete process.env.TELEGRAM_ALLOWED_CHATS;
  if (savedChat === undefined) delete process.env.TELEGRAM_CHAT_ID; else process.env.TELEGRAM_CHAT_ID = savedChat;
}

// ─── B. Token-Reuse / Expiry / Pending ────────────────────────────────────────
{
  const cwd = mkCwd();
  const first = await ensureWorkspacePairing(cwd, { token: "T", getUsername: botUser });
  check("AP: the first run → a link with a token", first.status === "link" && /start=[0-9a-f]{16}/.test(first.link ?? ""));
  const second = await ensureWorkspacePairing(cwd, { token: "T", getUsername: botUser });
  check("AP: a valid open token is reused (no replacement)", second.status === "link" && second.token === first.token);

  // Expired → create a new one.
  const cwd2 = mkCwd();
  const stale = createPairing(cwd2, -1);
  const regen = await ensureWorkspacePairing(cwd2, { token: "T", getUsername: botUser });
  check("AP: expired → a new token", regen.status === "link" && regen.token !== stale.token);

  // Pending Proposal is NOT overwritten.
  const cwd3 = mkCwd();
  const p = createPairing(cwd3);
  consumePairing(cwd3, p.token);
  markPairingProposed(cwd3, "-999");
  const pend = await ensureWorkspacePairing(cwd3, { token: "T", getUsername: botUser });
  check("AP: pending → status pending, the token unchanged", pend.status === "pending" && pend.token === p.token && pend.chatId === "-999");

  // Confirmed → confirmed, no new link.
  confirmPairing(cwd3, "-999", computeSpaceId(cwd3));
  const conf = await ensureWorkspacePairing(cwd3, { token: "T", getUsername: botUser });
  check("AP: confirmed → status confirmed", conf.status === "confirmed" && conf.chatId === "-999");
}

// ─── C. lock contention (several processes create no competing links) ─
{
  const cwd = mkCwd();
  fs.mkdirSync(path.join(cwd, ".mux"), { recursive: true });
  // A live foreign holder (its own pid counts as alive) → skip, no lock takeover.
  const lockFile = path.join(cwd, ".mux", "telegram-autopair.lock");
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, ts: Date.now(), cwd }));
  const res = await ensureWorkspacePairing(cwd, { token: "T", getUsername: botUser, alive: () => true });
  check("AP: the lock is held (alive) → skip, no competing link", res.status === "skip" && !res.link);
  // Stale (Pid tot) → Takeover, creation proceeds.
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 999999, ts: Date.now() - 600_000 }));
  const res2 = await ensureWorkspacePairing(cwd, { token: "T", getUsername: botUser, alive: () => false });
  check("AP: a stale lock → takeover + link", res2.status === "link" && !!res2.link);
  check("AP: the lock is released after success", !fs.existsSync(lockFile));
}

// ─── D. conditions: opt-out / a wrong agent / parent / confirmed ────────────
{
  const mk = () => {
    const cwd = mkCwd();
    return { cwd, calls: [] };
  };
  // This suite tests the PRIVATE flow = legacy mode (group mode off).
  const baseOpts = (cwd, extra = {}) => ({
    agentName: "orchestrator",
    token: "T",
    groupMode: "0",
    ensureServerImpl: async () => { extra.calls?.push("server"); return true; },
    pollerImpl: () => { extra.calls?.push("poller"); return { ok: true }; },
    widgetStateImpl: async () => { extra.calls?.push("widget"); return { kind: "hidden" }; },
    ...extra,
  });

  // order Server → Poller → Auto-Pairing (State returned, no Widget).
  const a = mk();
  const resA = await runTelegramSessionSteps(a.cwd, baseOpts(a.cwd, { calls: a.calls }));
  check("ORDER: server → poller → auto pairing order", JSON.stringify(a.calls.slice(0, 3)) === '["server","poller","widget"]' && resA.autoPair?.ran === true && resA.autoPair?.state?.kind === "hidden" && !resA.dispose);

  // Server-error → no Poller, no Auto.
  const b = mk();
  await runTelegramSessionSteps(b.cwd, baseOpts(b.cwd, { calls: b.calls, ensureServerImpl: async () => { b.calls.push("server"); return false; } }));
  check("ORDER: the server is not ok → no poller/auto pairing", JSON.stringify(b.calls) === '["server"]');

  // Poller-Opt-out → Auto skipped.
  const c = mk();
  const resC = await runTelegramSessionSteps(c.cwd, baseOpts(c.cwd, { calls: c.calls, pollerImpl: () => ({ ok: false, skipped: true }) }));
  check("COND: the poller is not active → auto pairing skipped", resC.autoPair?.skipped === "poller-inactive");

  // Opt-out TELEGRAM_AUTO_PAIR=0.
  const d = mk();
  const resD = await runTelegramSessionSteps(d.cwd, baseOpts(d.cwd, { calls: d.calls, autoPair: "0" }));
  check("COND: TELEGRAM_AUTO_PAIR=0 → opt-out", resD.autoPair?.skipped === "opt-out");

  // A wrong agent.
  const e = mk();
  const resE = await runTelegramSessionSteps(e.cwd, baseOpts(e.cwd, { calls: e.calls, agentName: "worker" }));
  check("COND: a wrong agent → skipped", resE.autoPair?.skipped === "wrong-agent");

  // Parent-deklariert.
  const f = mk();
  const resF = await runTelegramSessionSteps(f.cwd, baseOpts(f.cwd, { calls: f.calls, hasParent: true }));
  check("COND: a declared parent → skipped", resF.autoPair?.skipped === "parent-declared");

  // Already confirmed Workspace-Chat → State confirmed, NO chat message.
  const g = mkCwd();
  const pg = createPairing(g); consumePairing(g, pg.token); markPairingProposed(g, "-555");
  confirmPairing(g, "-555", computeSpaceId(g));
  const resG = await runTelegramSessionSteps(g, {
    agentName: "orchestrator", token: "T", groupMode: "0",
    ensureServerImpl: async () => true,
    pollerImpl: () => ({ ok: true }),
  });
  check("COND: confirmed → state confirmed + no chat message",
    resG.autoPair?.state?.kind === "confirmed" && buildPairingChatMessage(resG.autoPair.state) === null);
}

// ─── D2. workspace group: session steps (health/onboarding) + chat data ──
{
  const gdir = mkCwd();
  process.env.MUX_TELEGRAM_LOCK_DIR = gdir;
  const base = (cwd, extra = {}) => ({
    agentName: "orchestrator", token: "T", ensureServerImpl: async () => true, pollerImpl: () => ({ ok: true }),
    globalDir: gdir, groupMode: "1", ...extra,
  });

  // Without a binding: onboarding state (Link), private auto-pairing keeps running.
  const a = mkCwd();
  const resA = await runTelegramSessionSteps(a, base(a, { groupStateImpl: async () => ({ kind: "link", link: "https://t.me/muxbot?startgroup=aabb&admin=invite_users+delete_messages", expiresAt: Date.now() + 60_000 }) }));
  check("GRP: without a binding → onboarding state link", resA.group?.ran === true && resA.group?.state?.kind === "link");
  const msgA = buildGroupChatMessage(resA.group.state);
  check("GRP: a chat message with a link/QR in the details, token-free model content",
    msgA?.customType === GROUP_CHAT_TYPE && /startgroup=aabb/.test(msgA.details.link ?? "") && !/aabb/.test(msgA.content));
  check("GRP: no dual onboarding — private pairing is suppressed in group mode", resA.autoPair?.ran === false && resA.autoPair?.skipped === "group-mode");
  const legacyMode = await runTelegramSessionSteps(mkCwd(), base(mkCwd(), { groupMode: "0", autoPair: "1" }));
  check("GRP: TELEGRAM_GROUP_MODE=0 → private auto pairing as before (rollback)", legacyMode.autoPair?.ran === true && legacyMode.group?.skipped === "group-mode-off");

  // An existing binding → Health is checked, private auto-pairing suppressed.
  const b = mkCwd();
  fs.mkdirSync(path.join(b, ".mux"), { recursive: true });
  fs.writeFileSync(path.join(b, ".mux", "telegram-group.json"), JSON.stringify({ space: computeSpaceId(b), chatId: "-700", kind: "group", confirmedAt: new Date().toISOString() }));
  const resB = await runTelegramSessionSteps(b, base(b, { healthImpl: () => ({ ok: false, status: "bot-not-admin", detail: "bot demoted" }) }));
  check("GRP: a binding → health returned (no legacy fallback)", resB.group?.ran === true && resB.group?.health?.status === "bot-not-admin" && resB.group?.chatId === "-700");
  check("GRP: binding → private auto-pairing suppressed (group-mode)", resB.autoPair?.skipped === "group-mode");
  const notes = [];
  await runTelegramSessionSteps(b, base(b, { healthImpl: () => ({ ok: false, status: "router-dead", detail: "no fresh Router-State" }), notify: (m) => notes.push(m) }));
  check("GRP: unhealthy health → a warning for the session", notes.some((m) => /router-dead/.test(m)), JSON.stringify(notes));

  // The same gates apply to the group.
  const c = mkCwd();
  check("GRP: the poller is inactive → the group is skipped", (await runTelegramSessionSteps(c, base(c, { pollerImpl: () => ({ ok: false, skipped: true }) }))).group?.skipped === "poller-inactive");
  check("GRP: a wrong agent → the group is skipped", (await runTelegramSessionSteps(mkCwd(), base(mkCwd(), { agentName: "worker" }))).group?.skipped === "wrong-agent");

  // Renderer data: collapsed without a QR, expanded with a step hint.
  const collapsed = groupChatRenderData(msgA, false, "F2 to show QR/link");
  check("GRP-RENDER: collapsed = link + an expand hint (no QR)", collapsed.lines.length === 2 && /startgroup=/.test(collapsed.lines[0]) && collapsed.lines[1] === "F2 to show QR/link" && !collapsed.lines.some((l) => l.includes("█")));
  const expanded = groupChatRenderData(msgA, true);
  check("GRP-RENDER: expanded names the membership step + the confirm step", expanded.lines.some((l) => /as a member/.test(l)) && expanded.lines.some((l) => /telegram_group_confirm/.test(l)));
  const pendingMsg = buildGroupChatMessage({ kind: "pending", chatId: "-700" });
  check("GRP: pending → its own hint (not 'ready for link/QR')", pendingMsg?.details.pending === true && pendingMsg.details.link === undefined && /proposal received/.test(pendingMsg.content) && !/onboarding ready/.test(pendingMsg.content));
  const order = groupChatRenderData(msgA, true).lines.join(" | ");
  check("GRP: expanded names the order (Link/QR → pick the group → add the bot as member → confirm)",
    /Open the link/.test(order) && order.indexOf("Pick the existing") < order.indexOf("as a member") && order.indexOf("as a member") < order.indexOf("telegram_group_confirm"), order);
  check("GRP: confirmed/hidden → no message", buildGroupChatMessage({ kind: "confirmed", chatId: "-1" }) === null && buildGroupChatMessage({ kind: "hidden" }) === null);
  const tokenOnly = buildGroupChatMessage({ kind: "token-only", token: "abcd", expiresAt: 1 });
  check("GRP: token-only → the token in the details", tokenOnly?.details.isTokenOnly === true && !/abcd/.test(tokenOnly.content));
  delete process.env.MUX_TELEGRAM_LOCK_DIR;
}

// ─── E. auto pairing as a chat message (content/details/dedup/renderer data) ───
{
  const cwd = mkCwd();
  setQrRun(fakeQr);
  // pending → NO message (no doppeltes QR with Proposal/Confirm-Fluss).
  const p = createPairing(cwd);
  consumePairing(cwd, p.token);
  markPairingProposed(cwd, "-999");
  check("CHAT: pending → no message", buildPairingChatMessage({ kind: "pending", chatId: "-999" }) === null);
  check("CHAT: confirmed/hidden → no message",
    buildPairingChatMessage({ kind: "confirmed" }) === null && buildPairingChatMessage({ kind: "hidden" }) === null);

  // link state with a real QR: message + render data.
  setQrRun(); // echter qrencode
  const cwd2 = mkCwd();
  const res2 = await runTelegramSessionSteps(cwd2, {
    agentName: "orchestrator", token: "T",
    ensureServerImpl: async () => true,
    pollerImpl: () => ({ ok: true }),
    getUsername: botUser,
  });
  const msg = buildPairingChatMessage(res2.autoPair.state);
  check("CHAT: link → a message with customType + display", msg?.customType === PAIRING_CHAT_TYPE && msg?.display === true);
  check("CHAT: the model content without a token/QR", !/[0-9a-f]{16}/.test(msg?.content ?? "") && !/█/.test(msg?.content ?? "") && /pairing ready/.test(msg?.content ?? ""));
  check("CHAT: the details carry link/token/QR (UI only)", /\?start=[0-9a-f]{16}$/.test(msg?.details?.link ?? "") && !!msg?.details?.token && !!msg?.details?.qr);
  const qrLines = (msg?.details?.qr ?? "").split("\n").filter(Boolean);
check("CHAT: the QR has more than 10 lines (the widget limit does not apply in chat)", qrLines.length > 10, `lines=${qrLines.length}`);
  const collapsed = pairingChatRenderData(msg, false);
  check("CHAT: collapsed shows the real link + hint (no QR)",
    collapsed.lines.some((l) => /Link: https:\/\/t\.me\/mybot/.test(l))
    && collapsed.lines.some((l) => /Ctrl\+O to show QR\/link/.test(l))
    && !collapsed.lines.some((l) => /█/.test(l)));
  // Custom keyHint (User-Keybindings) is respektiert.
  const collapsedCustom = pairingChatRenderData(msg, false, "F2 to show QR/link");
  check("CHAT: the collapsed custom keyHint", collapsedCustom.lines.some((l) => /F2 to show QR\/link/.test(l)) && !collapsedCustom.lines.some((l) => /Ctrl\+O/.test(l)));
  const expanded = pairingChatRenderData(msg, true);
  check("CHAT: expanded contains all QR lines + link", expanded.lines.length >= qrLines.length + 2 && expanded.lines.some((l) => /Link: https:\/\/t\.me\/mybot/.test(l)));

// Dedup per pi session (sessionManager entries): the same token → no duplicates.
  // deliberately NO dedup: the builder returns a message on EVERY call —
  // reload/new show it again on purpose; „exactly one per start" is the caller's job.
  check("CHAT: no dedup — the builder returns a message on every start",
    buildPairingChatMessage(res2.autoPair.state) !== null && buildPairingChatMessage(res2.autoPair.state) !== null);

  // QR-error → qrError in details + Fallback im expanded-Render.
  setQrRun(async () => ({ ok: false, error: "ENOENT" }));
  const cwd3 = mkCwd();
  const res3 = await runTelegramSessionSteps(cwd3, {
    agentName: "orchestrator", token: "T",
    ensureServerImpl: async () => true,
    pollerImpl: () => ({ ok: true }),
    getUsername: botUser,
  });
  const msg3 = buildPairingChatMessage(res3.autoPair.state);
  check("CHAT: a QR error → qrError in the details, the text link stays",
    /ENOENT/.test(msg3?.details?.qrError ?? "") && /https:\/\/t\.me\/mybot/.test(msg3?.details?.link ?? "")
    && pairingChatRenderData(msg3, true).lines.some((l) => /QR unavailable \(ENOENT\)/.test(l)));

  // getMe-error → token-only; Render names manuellen Link, no mybot-Link.
  const cwd4 = mkCwd();
  const res4 = await runTelegramSessionSteps(cwd4, {
    agentName: "orchestrator", token: "T",
    ensureServerImpl: async () => true,
    pollerImpl: () => ({ ok: true }),
    getUsername: async () => null,
  });
  const msg4 = buildPairingChatMessage(res4.autoPair.state);
  check("CHAT: getMe error → token-only message with a manual link hint",
    msg4?.details?.isTokenOnly === true && pairingChatRenderData(msg4, true).lines.some((l) => /build the link manually/.test(l))
    && !pairingChatRenderData(msg4, true).lines.some((l) => /t\.me\/mybot/.test(l)));
  setQrRun();

  // No listener leak: the steps register no pairing listener (no dispose),
  // Confirm after wirkt without Nebeneffekte.
  check("CHAT: no steps listener (no dispose)", !res2.dispose && !res3.dispose && !res4.dispose);
  const cwd5 = mkCwd();
  const p5 = createPairing(cwd5); consumePairing(cwd5, p5.token); markPairingProposed(cwd5, "-777");
  check("CHAT: confirm works without a listener", confirmPairing(cwd5, "-777", computeSpaceId(cwd5)).ok === true);
}

// ─── F. Widget-State-Helfer direkt (pairingWidgetLines) ───────────────────────
{
  check("LINES: confirmed → undefined (clear)", pairingWidgetLines({ kind: "confirmed" }) === undefined);
  check("LINES: hidden → undefined", pairingWidgetLines({ kind: "hidden" }) === undefined);
  const st = await pairingWidgetState(mkCwd(), { token: "T", getUsername: botUser });
  check("STATE: fresh Workspace → link", st.kind === "link" && /mybot/.test(st.link ?? ""));
}

// ─── G. manual extra chats next to workspace pairing ─────────────────────────
{
  const cwd = mkCwd();
  // Workspace-Chat A pairen.
  const pa = createPairing(cwd); consumePairing(cwd, pa.token); markPairingProposed(cwd, "-111");
  confirmPairing(cwd, "-111", computeSpaceId(cwd));
  // An additional chat B via the manual flow (a new token, its own proposal, confirm).
  const pb = createPairing(cwd); consumePairing(cwd, pb.token); markPairingProposed(cwd, "-222");
  const rb = confirmPairing(cwd, "-222", computeSpaceId(cwd));
  check("MANUAL: second chat is confirmable", rb.ok && isChatAllowed(cwd, "-222"));
  check("MANUAL: both chats are in the allowlist", isChatAllowed(cwd, "-111") && isChatAllowed(cwd, "-222"));
  check("MANUAL: the workspace status shows the last confirm (B)", readWorkspacePairing(cwd, computeSpaceId(cwd))?.chatId === "-222");
}

// ─── H. Lifecycle: Dedup same/new Session + alter Widget-Cleanup ───────────
{
  const cwd = mkCwd();
  // First start → auto-pairing state link → a chat message can be built.
  const res1 = await runTelegramSessionSteps(cwd, {
    agentName: "orchestrator", token: "T",
    ensureServerImpl: async () => true,
    pollerImpl: () => ({ ok: true }),
    getUsername: botUser,
  });
  const msg1 = buildPairingChatMessage(res1.autoPair.state);
  check("LIFE: first start → a chat message (link)", msg1?.customType === PAIRING_CHAT_TYPE);
  // reload AND new show it again on purpose (no dedup condition im caller).
  check("LIFE: reload/new show it again on purpose (the builder has no dedup guard)",
    buildPairingChatMessage(res1.autoPair.state) !== null && buildPairingChatMessage(res1.autoPair.state) !== null);
  // Alten truncated Widget with jedem Start clearen (Setter receives undefined).
  let w = "unset";
  clearTelegramWidget(null, (l) => { w = l; });
  check("LIFE: the old widget is cleared", w === undefined);
  // A second start with opt-out → no state, no message.
  const res2 = await runTelegramSessionSteps(cwd, {
    agentName: "orchestrator", token: "T", autoPair: "0",
    ensureServerImpl: async () => true,
    pollerImpl: () => ({ ok: true }),
  });
  check("LIFE: second start opt-out → no state/no message",
    res2.autoPair?.skipped === "opt-out" && !res2.autoPair?.state);
  // Helper wirft so with defektem Dispose/Setter not.
  clearTelegramWidget(() => { throw new Error("x"); }, () => { throw new Error("y"); });
  check("LIFE: clearTelegramWidget never throws", true);
}

console.log(failures === 0 ? "\nALL AUTO-PAIRING TESTS PASSED" : `\n${failures} AUTO-PAIRING TEST(S) FAILED`);
restoreEnv();
process.exit(failures === 0 ? 0 : 1);
