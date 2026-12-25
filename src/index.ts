/**
 * pi-mux Extension (Minimum).
 *
 * When a pi session starts (lifecycle hook session_start):
 *   1. Write a fresh UUID to <cwd>/.mux/session.json.
 *   2. Bring the communication server up idempotently (src/server.ts, detached).
 *   3. Start SSE receiving: incoming messages are injected as pi messages.
 *   4. Auto-resume: if pi is started with MUX_NAME and there is a remembered
 *      last session for this name, it is loaded via the /mux-continue command
 *      (ctx.switchSession).
 *
 * Agents communicate via the "message" tool (src/message.ts).
 * Shutdown stops only this session's receiving — the server is shared and stays.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as path from "node:path";
import { Type } from "typebox";
import { Box, Text } from "@earendil-works/pi-tui";
import { loadAgentDef, resolveAgentDefPath, seedLocalOrchestratorDef, resolveSkillPath, resolvePromptPath, resolveMcpConfigs, THINKING_LEVELS, type AgentDef } from "./agent-def.ts";
import { loadMuxSecrets } from "./secrets.ts";
import { statusUpsert, statusRemove } from "./status.ts";
import { readContextUsage } from "./context-usage.ts";
import registerWebTools from "./tools/web.ts";
import registerTelegramTools from "./tools/telegram.ts";
import { runTelegramSessionSteps, clearTelegramWidget } from "./telegram/integration.ts";
import { PAIRING_CHAT_TYPE, buildPairingChatMessage, pairingChatRenderData, GROUP_CHAT_TYPE, buildGroupChatMessage, groupChatRenderData } from "./telegram/chat.ts";
import { stripMuxReplyNote } from "./message.ts";
import {
  ensureServer,
  registerTalk,
  registerDefineAgent,
  receiveLoop,
  stopReceiving,
  registerAgentStart,
  attachSessionFile,
  getAgent,
  computeSpaceId,
  joinRooms,
  muxUrl,
  type SessionInfo,
  type TalkState,
} from "./message.ts";

export default function (pi: ExtensionAPI) {
  let session: SessionInfo | null = null;
  let state: TalkState = { active: false, runBusy: false };
  // Unsubscribe of the telegram pairing widget listener (session_shutdown).
  let telegramWidgetDispose: (() => void) | null = null;
  // Active agent definition (MUX_AGENT) — set at session_start and
  // read by the before_agent_start handler.
  let agentDef: AgentDef | null = null;
  // Source of the active definition (loadAgentDef().source) — needed for
  // skills resolution relative to the def file (Spec Skills).
  let agentDefSource: string | null = null;
  // Resolved agent name (MUX_NAME env or name from the MUX_AGENT def) —
  // set at session_start; /mux-continue needs the same name.
  let resolvedAgentName = "";

  // Context usage (spec phase 1): publish readContextUsage(ctx) through
  // statusUpsert (additive `usage` field). Session guard: only when this session
  // is registered; readContextUsage ⇒ null (unknown/worthless) ⇒ NO patch — never
  // write a broken value. No timer: publish on lifecycle events only
  // (statusUpsert/statusRead never throw).
  function publishContextUsage(ctx: any): void {
    if (!session) return;
    const usage = readContextUsage(ctx);
    if (!usage) return;
    statusUpsert(session.cwd, session.name, { usage });
  }

  // Role prompt from MUX_AGENT: full replacement of the system prompt
  // (legacy semantics of the swarm defs — pure specialists without coding chrome).
  // Registered once; reads only the current agentDef (stable values per
  // session ⇒ no cache drift between runs).
  pi.on("before_agent_start", async (_event: any) => {
    if (agentDef?.prompt) return { systemPrompt: agentDef.prompt };
    return undefined;
  });

  // Register tools once (not in session_start — that also fires on
  // /new, /reload, /resume; a duplicate registration would then be wrong).
  registerTalk(pi, () => session, Type);
  // define_agent (docs/spec-define-agent.md): writes <cwd>/agents/<name>.yaml
  // deterministically and returns the start command for the USER — nothing is
  // ever started from here. Activation happens through the tools: list of the
  // defs (only agents/orchestrator.yaml); the registration itself is common.
  registerDefineAgent(pi, () => session, Type);
  // Load secrets from ~/.pi/agent/mux.env (real env always wins)
  // BEFORE registering tools — web_search decides at registration time
  // based on BRAVE_API_KEY.
  loadMuxSecrets();
  // Web tools (src/tools/web.ts): web_fetch always; web_search only
  // with BRAVE_API_KEY. Anyone without it simply does not see it (agent defs
  // filter via the tools: list).
  registerWebTools(pi);
  // Telegram tool (src/tools/telegram.ts): registriert ab TELEGRAM_BOT_TOKEN
  // (first-chat fix: pairing tools with the token alone; send/invite report a
  // configuration error at call time, no target chat configured).
  registerTelegramTools(pi, Type);

  // Render incoming messages cleanly: instead of a "[mux-message]" header +
  // "[Message from …]" repeated in the content, now a dedicated line with the
  // sender + just the message text (the content for the LLM stays unchanged).
  pi.registerMessageRenderer("mux-message", (message: any, opts: any, theme: any) => {
    const d = (message.details ?? {}) as { from?: string; id?: string; ts?: string; room?: string };
    const from = d.room ? `#${d.room}` : (d.from ?? "?"); // C1: room frames show ✉ #room
    const body = stripMuxReplyNote(String(message.content ?? "")).replace(/^\[Message from [^\]]*\]\n\n?/, "");
    const box = new Box(opts?.outputPad ?? 0, 1, (t: any) => theme.bg("customMessageBg", t));
    box.addChild(new Text(theme.fg("accent", `✉ ${from}`), 0, 0));
    box.addChild(new Text(body, 0, 0));
    if (opts?.expanded && (d.id || d.ts)) {
      box.addChild(new Text(theme.fg("dim", `  ${d.ts ?? ""} ${d.id ?? ""}`), 0, 0));
    }
    return box;
  });

  // Auto pairing as an expandable chat message (no widget — pi 1.10 cuts widget
  // arrays at 10 lines; renderers are NOT sliced): collapsed short, expanded full
  // QR without a limit. The model content stays token-/QR-free (details never
  // reach the LLM context).
  pi.registerMessageRenderer(PAIRING_CHAT_TYPE, (message: any, opts: any, theme: any) => {
    // Resolve the key hint through the global app.tools.expand binding
    // (respects the user's keybinding; fallback Ctrl+O).
    const expandHint = opts?.keyHint?.("app.tools.expand", "to show QR/link") ?? "Ctrl+O to show QR/link";
    const { headline, lines } = pairingChatRenderData(message, opts?.expanded, expandHint);
    const box = new Box(opts?.outputPad ?? 0, 1, (t: any) => theme.bg("customMessageBg", t));
    box.addChild(new Text(theme.fg("accent", headline), 0, 0));
    for (const line of lines) box.addChild(new Text(line, 0, 0)); // collapsed AND expanded
    return box;
  });

  // Workspace group: start-group link/QR as an expandable chat message
  // (same pattern as the private pairing — the model content is token-free).
  pi.registerMessageRenderer(GROUP_CHAT_TYPE, (message: any, opts: any, theme: any) => {
    const expandHint = opts?.keyHint?.("app.tools.expand", "to show QR/link") ?? "Ctrl+O to show QR/link";
    const { headline, lines } = groupChatRenderData(message, opts?.expanded, expandHint);
    const box = new Box(opts?.outputPad ?? 0, 1, (t: any) => theme.bg("customMessageBg", t));
    box.addChild(new Text(theme.fg("accent", headline), 0, 0));
    for (const line of lines) box.addChild(new Text(line, 0, 0));
    return box;
  });

  // Internal auto-resume path: switchSession() only exists on an
  // ExtensionCommandContext, i.e. inside a command handler — so the resume goes
  // through a command. It is registered JUST-IN-TIME (only while a resume is
  // actually pending) and is NOT a user-facing slash command: it must never
  // show up in the pi slash autocomplete.
  function registerResumeCommand(): void {
    pi.registerCommand("mux-continue", {
      description: "pi-mux: internal auto-resume path (not meant to be typed)",
      handler: async (_args: string, ctx: any) => {
        const name = process.env.MUX_NAME || resolvedAgentName;
        const sm = ctx.sessionManager;
        // The resume target comes EXCLUSIVELY from <cwd>/.mux/session.json — never
        // from foreign state (rule: agents come into existence only via the registry).
        const target = getAgent(process.cwd(), name)?.sessionFile ?? null;
        if (!target || target === sm?.getSessionFile?.()) return; // nothing to do
        // AFTER switchSession the ctx MUST NOT be touched anymore (stale);
        // back-filling the session file is handled by the next session_start.
        await ctx.switchSession(target);
      },
    });
  }

  /** Apply MUX_AGENT: tools (unknown ignored), model, thinking level.
   *  Idempotent — resume/reload call session_start again. */
  function applyAgentDef(def: AgentDef | null, ctx: any): void {
    if (!def) return;
    // Tools: activate only tools that actually exist; simply skip missing
    // ones ("if it doesn't exist, it just doesn't exist").
    if (def.tools?.length) {
      const known = new Set(pi.getAllTools().map((t: any) => t.name));
      const wanted = def.tools.filter((t) => known.has(t));
      if (wanted.length) pi.setActiveTools(wanted);
    }
    // Thinking level: only valid values.
    if (def.thinking) {
      const lvl = def.thinking.toLowerCase();
      if ((THINKING_LEVELS as readonly string[]).includes(lvl)) pi.setThinkingLevel(lvl as any);
    }
    // Model: "provider/modelId" → registry lookup → switch session.
    if (def.model) {
      const slash = def.model.indexOf("/");
      const model = slash > 0 ? ctx.modelRegistry?.find?.(def.model.slice(0, slash), def.model.slice(slash + 1)) : undefined;
      if (model) pi.setModel(model).catch(() => { /* missing auth etc. — model stays */ });
    }
  }

  pi.on("session_start", async (event, ctx) => {
    const cwd = process.cwd();

    // 0. Agent definition (MUX_AGENT): determines the default name, among others.
    const rawAgent = process.env.MUX_AGENT || "";
    agentDef = null;
    agentDefSource = null;
    if (rawAgent) {
      // Template seeding (orchestrator only): `<repo>/agents/orchestrator.yaml`
      // is a template — copy it once into <cwd>/.mux/agents/ so the workspace
      // can adapt it. Never overwrites, never throws; when nothing is copied the
      // global definition is used exactly as before.
      const seeded = seedLocalOrchestratorDef(cwd, rawAgent);
      if (seeded) ctx.ui?.notify?.("mux: seeded local orchestrator definition from global template", "info");
      const defPath = resolveAgentDefPath(rawAgent, cwd);
      const loaded = defPath ? loadAgentDef(defPath) : null;
      if (loaded) { agentDef = loaded.def; agentDefSource = loaded.source; }
      else ctx.ui?.notify?.(`mux: MUX_AGENT='${rawAgent}' not found/readable — started without a definition`, "warning");
    }

    const name = process.env.MUX_NAME || agentDef?.name || "";
    resolvedAgentName = name;

    // 1. Agent registry: ONLY source for resume. Existing entry →
    //    the recorded session file is the resume target (no searching
    //    elsewhere). Not present → the agent is created fresh (new UUID).
    const prev = name ? getAgent(cwd, name) : null;
    const resumeTarget = prev?.sessionFile ?? null;
    const resuming =
      event.reason === "startup" &&
      ctx.mode === "tui" &&
      Boolean(resumeTarget) &&
      resumeTarget !== ctx.sessionManager.getSessionFile();

    const rec = registerAgentStart(cwd, {
      name,
      // On resume the entry points to the old file; the throwaway transcript
      // of the starting process is NOT recorded (a session_start with
      // reason resume follows, which then appends the resumed file).
      sessionFile: resuming ? resumeTarget : ctx.sessionManager.getSessionFile() ?? null,
    });
    session = { uuid: rec.uuid, name: name || `agent-${rec.uuid.slice(0, 8)}`, pid: rec.pid, cwd, startedAt: rec.startedAt, space: computeSpaceId(cwd), parent: agentDef?.parent };
    // Status presence (spec phase B): create an idle entry.
    statusUpsert(cwd, session.name, {
      uuid: session.uuid, pid: session.pid, space: session.space,
      parent: session.parent, startedAt: session.startedAt,
      state: "idle", since: session.startedAt,
    });
    publishContextUsage(ctx);
    // Rooms (spec phase C1): auto-join — join every rooms: field of the def
    // (append+dedup, atomic, never throws; membership is durable).
    if (name && agentDef?.rooms?.length) joinRooms(cwd, name, agentDef.rooms);
    // Cosmetics (NOT a resume mechanism): pi's own /resume picker and the
    // status line show the agent name.
    if (name) { try { pi.setSessionName(name); } catch { /* not critical */ } }
    ctx.ui.setStatus("mux", `mux: ${session.name}`);

    // 2. Apply the agent definition (tools/model/thinking; the prompt runs via
    //    before_agent_start).
    applyAgentDef(agentDef, ctx);

    // 2b. MCP (Spec MCP — Option A, Format mcp.yaml): the def names servers,
    //     the configs live in <cwd>/.mux/mcp.yaml (gitignored, per machine).
    //     Register per session via pi.registerMcpServer; never throws.
    if (agentDef?.mcp?.length) {
      try {
        let cfgText = "";
        try { cfgText = fs.readFileSync(path.join(cwd, ".mux", "mcp.yaml"), "utf8"); } catch { /* missing ⇒ skipped */ }
        for (const { name, config } of Object.entries(resolveMcpConfigs(cfgText, agentDef.mcp))) {
          try { pi.registerMcpServer(name, config); } catch { /* never throw */ }
        }
      } catch { /* discovery-matters: a broken registration must not break the start */ }
    }

    // 3. Guarantee the server (idempotent — multiple sessions share one).
    const ok = await ensureServer(cwd);
    if (!ok) {
      ctx.ui.notify(`mux: server (${muxUrl()}) not reachable — log: ${cwd}/.mux/server.log`, "error");
      return; // No server means no receiving, but the session file exists.
    }

    // 3b. Telegram poller (ONLY the opt-in `TELEGRAM_POLL=1`) — deliberately AFTER
    //     the ensureServer success: the poller delivers through the server ingress
    //     route, without a running server delivery would have no effect. On opt-out
    //     nothing happens (completely silent). Errors/exceptions are reported as
    //     warnings (token redacted) and do NOT fail the start. The poller lives on
    //     workspace-wide detached like the server and is NOT stopped at
    //     session_shutdown. Additionally: workspace auto pairing as an expandable
    //     CHAT MESSAGE (src/telegram/chat.ts, triggerTurn:false) — only AFTER the
    //     poller start and only for the parent-less ROUTE_TO target; never throws.
    //     The old truncated widget is cleared on EVERY start (no new widget, no
    //     listener).
    clearTelegramWidget(telegramWidgetDispose, (lines) => {
      try { ctx.ui.setWidget("mux-telegram-pairing", lines, { placement: "aboveEditor" }); }
      catch { /* non-interactive mode: the widget is optional */ }
    });
    telegramWidgetDispose = null;
    const tgSteps = await runTelegramSessionSteps(cwd, {
      agentName: name,
      hasParent: !!agentDef?.parent,
      notify: (m, t) => ctx.ui.notify(`mux: ${m}`, t ?? "warning"),
    });
    telegramWidgetDispose = null; // the steps no longer register a listener.
    const gState = tgSteps.group?.ran ? tgSteps.group.state : undefined;
    const gMsg = gState ? buildGroupChatMessage(gState) : null;
    if (gMsg) pi.sendMessage(gMsg, { triggerTurn: false });
    const apState = tgSteps.autoPair?.ran ? tgSteps.autoPair.state : undefined;
    const apMsg = apState ? buildPairingChatMessage(apState) : null;
    // Both onboarding messages are re-sent on EVERY session_start (reload AND
    // new) — deliberately without dedup: the group is the default path, the
    // private pairing only runs in legacy mode (TELEGRAM_GROUP_MODE=0).
    if (apMsg) pi.sendMessage(apMsg, { triggerTurn: false });

    // 4. Start receiving (tools are already registered).
    state = { active: true, runBusy: false };
    receiveLoop(pi, session, state).catch((e) =>
      process.stderr.write(`[mux] receiveLoop crashed: ${e?.message || e}\n`),
    );

    // Trigger resume AFTERWARDS: the wake-up (/mux-continue) goes through the
    // normal command processing and then swaps the session. Register the
    // internal command only for this instant — after the switch the extension
    // is reloaded and the command is gone again.
    if (resuming) {
      registerResumeCommand();
      pi.sendUserMessage("/mux-continue", { expandPromptTemplates: true });
    }
    // After a resume (reason resume), confirm the reloaded file as
    // the agent's resume target.
    else if (event.reason !== "startup") {
      const f = ctx.sessionManager.getSessionFile();
      if (name && f) attachSessionFile(cwd, name, f);
    }
  });

  // Busy tracking: messages that arrive during a run go into the pending
  // queue (no more steering — the steer window may already be closed exactly
  // at the turn end, and the message would just be persisted).
  pi.on("agent_start", async (_event, ctx) => {
    state.runBusy = true;
    if (session) statusUpsert(session.cwd, session.name, { state: "busy", since: new Date().toISOString() });
    publishContextUsage(ctx);
  });
  pi.on("agent_end", async (_event, ctx) => {
    state.runBusy = false;
    if (session) statusUpsert(session.cwd, session.name, { state: "idle", since: new Date().toISOString() });
    publishContextUsage(ctx);
  });
  // Context usage (spec phase 1): additional publish points without a busy
  // effect — turn_end (after every turn), compaction (tokens/percent null until
  // the next answer — first-class) and model switching (new window).
  pi.on("turn_end", async (_event, ctx) => { publishContextUsage(ctx); });
  pi.on("session_compact", async (_event, ctx) => { publishContextUsage(ctx); });
  pi.on("model_select", async (_event, ctx) => { publishContextUsage(ctx); });
  // Race fix: messages arriving exactly at the turn end are fired HERE
  // explicitly — each one gets its own run; nothing stays parked
  // until the next human input.

  // Skills + prompt templates (Specs Skills/Prompts — additive): additional
  // directories from the agent def via resources_discover. Each array only
  // when its field is declared; never throws (a broken discovery must not
  // break the session start).
  pi.on("resources_discover", async () => {
    try {
      const cwd = process.cwd();
      // Both keys always present (legacy shape kept; promptPaths added beside).
      const result: { skillPaths: string[]; promptPaths: string[] } = { skillPaths: [], promptPaths: [] };
      if (agentDef?.skills?.length && agentDefSource) {
        result.skillPaths = agentDef.skills
          .map((s) => resolveSkillPath(agentDefSource!, cwd, s))
          .filter((p): p is string => !!p);
      }
      if (agentDef?.prompts?.length && agentDefSource) {
        result.promptPaths = agentDef.prompts
          .map((p) => resolvePromptPath(agentDefSource!, cwd, p))
          .filter((q): q is string => !!q);
      }
      return result;
    } catch {
      return { skillPaths: [], promptPaths: [] };
    }
  });

  pi.on("session_shutdown", async () => {
    if (session) statusRemove(session.cwd, session.name);
    stopReceiving(state);
    telegramWidgetDispose?.();
    telegramWidgetDispose = null;
    // The server keeps running: it is shared by all sessions in the workspace.
  });
}