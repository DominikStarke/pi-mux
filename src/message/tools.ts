/**
 * pi-mux message — tool + command registration (message, list_agents,
 * /mux, handoff tools). Extracted 1:1 from the former monolithic
 * src/message.ts (Phase 1).
 */
import { saveHandoff, loadHandoff, listHandoffs, isValidTaskName } from "../handoffs.ts";
import { statusRead } from "../status.ts";
import { isStaleUsage, formatContextUsage } from "../context-usage.ts";
import { muxUrl } from "./config.ts";
import { sendMsg, listSessions } from "./client.ts";
import { expandRoomTarget } from "./rooms.ts";
import { sameFamily } from "./session.ts";
import type { SessionInfo } from "./session.ts";

export function registerTalk(pi: any, getSession: () => SessionInfo | null, Type: any): void {
  pi.registerTool({
    name: "message",
    label: "Message",
    description:
      "Send a message to another pi-mux agent (name, uuid prefix, or '#room' for a room). " +
      "Asynchronous: the reply arrives later as a new incoming message; do not wait or poll for it. " +
      "urgent=false sends non-urgent: the recipient receives it as a follow-up ('when free') instead of interrupting. " +
      "context: attach file excerpts (relative paths, optional ':start-end' line range) the recipient receives inline. " +
      "'#room' targets expand locally to all room members.",
    promptSnippet: "Message another pi-mux agent; replies arrive later as new messages",
    promptGuidelines: [
      "Use the message tool to communicate with other pi-mux agents; they cannot see your conversation.",
      "After sending, end your turn. The reply arrives automatically as a new incoming message.",
    ],
    parameters: Type.Object({
      target: Type.String({ description: "Recipient: agent name, unique uuid prefix, or '#room' for a room broadcast" }),
      message: Type.String({ description: "Complete, self-contained message for the recipient" }),
      urgent: Type.Optional(Type.Boolean({ description: "true (default): deliver NOW (steering mid-run). false: deliver as follow-up ('when the recipient is free')." })),
      context: Type.Optional(Type.Array(Type.String(), { description: "Context references relative to your project root, e.g. ['src/server.ts:63-70', 'docs/spec-phase-b.md'] — the recipient receives the excerpts inline." })),
    }),
    async execute(_id: string, input: any) {
      const s = getSession();
      if (!s) return { content: [{ type: "text", text: "Error: no mux session registered." }], details: {} };
      try {
        // Phase C1: #room-Ziele expandieren LOKAL zu targets[] (Client-Expansion —
        // the server fans out per target through resolveTarget; space/family apply there).
        let targets: string[] | undefined;
        let room: string | undefined;
        const targetStr = String(input.target);
        if (targetStr.startsWith("#")) {
          const roomName = targetStr.slice(1);
          const exp = expandRoomTarget(s.cwd, roomName, s.name);
          if (!exp.ok) return { content: [{ type: "text", text: `Error: ${exp.error}` }], details: {} };
          targets = exp.members;
          room = roomName;
        }
        const data = await sendMsg(muxUrl(), s.name, targetStr, String(input.message), s.space, s.parent, input?.urgent === false ? false : undefined, Array.isArray(input?.context) ? input.context : undefined, targets, room);
        const queued = Array.isArray(data?.delivered) && data.delivered.length === 0 && data?.queued;
        return {
          content: [{ type: "text", text: queued
            ? `${input.target} is offline — message queued (delivered on reconnect).`
            : `Message sent to ${input.target}.` }],
          details: data,
        };
      } catch (e: any) {
        return { content: [{ type: "text", text: `Error: message not delivered: ${e?.message || e}` }], details: {} };
      }
    },
  });

  pi.registerTool({
    name: "list_agents",
    label: "List Agents",
    description:
      "List other pi-mux agents currently connected in the same space (excluding yourself). " +
      "Returns name, uuid prefix and pid per agent — use before messaging to check who is reachable. " +
      "Peers with known context usage show it as [ctx <percent>% · <used>/<window> tokens]; values older than 15min are marked with · stale, missing/invalid usage is omitted.",
    promptSnippet: "List connected pi-mux agents in the current space",
    promptGuidelines: [
      "Use list_agents to discover reachable message targets in the current space before sending.",
    ],
    parameters: Type.Object({}),
    async execute(_id: string, _input: any) {
      const s = getSession();
      if (!s) return { content: [{ type: "text", text: "Error: no mux session registered." }], details: {} };
      try {
        const sessions = await listSessions(muxUrl());
        // Same filter as /mux and server routing: own space + legacy without space.
        const peers = sessions
          .filter((x: any) => x.uuid !== s.uuid)
          .filter((x: any) => !s.space || !x.space || x.space === s.space)
          .filter((x: any) => sameFamily(s, x));
        // Presence from <cwd>/.mux/status.json (best effort).
        let statusMap: Record<string, any> = {};
        try { statusMap = statusRead(s.cwd) || {}; } catch { /* missing ⇒ no status */ }
        const age = (iso: any) => {
          if (typeof iso !== "string") return "?";
          const sec = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
          return sec < 90 ? `${sec}s` : sec < 5400 ? `${Math.round(sec / 60)}min` : `${Math.round(sec / 3600)}h`;
        };
        const lines = peers.length
          ? peers.map((x: any) => {
              const st = statusMap[x.name];
              const status = st ? ` [${st.state}${st.since ? ` since ${age(st.since)}` : ""}]` : "";
              // Context usage: fresh values directly, older ones (>15 min) as
              // LETZTER BEKANNTER Wert mit `· stale` markiert (idle Agents sollen
              // they keep their display). Missing/invalid (no window, all null)
              // ⇒ Feld weg — nie ein Fehler.
              const usageMeta = st?.usage;
              const usage = usageMeta ? formatContextUsage(usageMeta, isStaleUsage(usageMeta)) : "";
              const usagePart = usage ? ` [ctx ${usage}]` : "";
              return `- ${x.name} (uuid ${String(x.uuid).slice(0, 8)}…, pid ${x.pid})${status}${usagePart}`;
            }).join("\n")
          : "(no other agents connected in your space)";
        return { content: [{ type: "text", text: `Connected in space ${s.space ?? "(legacy/global)"}:\n${lines}` }], details: { count: peers.length } };
      } catch (e: any) {
        return { content: [{ type: "text", text: `Error: server not reachable: ${e?.message || e}` }], details: {} };
      }
    },
  });

  pi.registerCommand("mux", {
    description: "pi-mux: session info, connected agents",
    handler: async (_args: string, ctx: any) => {
      const s = getSession();
      if (!s) { ctx.ui.notify("mux: no session registered", "error"); return; }
      let peers = "(server not reachable)";
      try {
        const sessions = await listSessions(muxUrl());
        // Space consistency with the server routing logic: a space client sees
        // only peers of the same space + legacy sessions without a space
        // (migration window).
        // Plus family channel: only parent/children if a `parent` is declared.
        peers = sessions
          .filter((x: any) => x.uuid !== s.uuid)
          .filter((x: any) => !s.space || !x.space || x.space === s.space)
          .filter((x: any) => sameFamily(s, x))
          .map((x: any) => x.name)
          .join(", ") || "(no other agents connected in your space)";
      } catch { /* server down — message stays default */ }
      ctx.ui.notify(`mux: you are '${s.name}' (${s.uuid}) · server ${muxUrl()} · connected: ${peers}`, "info");
    },
  });

  // ─── Phase C2: Handoff-Tools (docs/spec-phase-c.md, docs/spec-handoffs.md) ────
  // Deliberately at the END of registerTalk: a separate hunk for clean merges.

  pi.registerTool({
    name: "save_handoff",
    label: "Save Handoff",
    description:
      "Write a handoff note as Markdown " +
      "(sections Summary / Next / Open-Points / Context). Overwrites an " +
      "existing handoff for the same task (fresh ts). context = file references " +
      "(like 'src/server.ts:63-70') stored verbatim under ## Context.",
    promptSnippet: "Write a task handoff note for other agents to pick up",
    promptGuidelines: [
      "Before handing a task over (or when it is interrupted), call save_handoff with a self-contained summary, next steps, and open points — the successor loads it via load_handoff.",
    ],
    parameters: Type.Object({
      task: Type.String({ description: "Task name used as file name (letters/digits . _ - : , no slashes or '..')" }),
      summary: Type.String({ description: "What was done / current state — self-contained" }),
      next: Type.Optional(Type.String({ description: "Suggested next steps for the successor" })),
      context: Type.Optional(Type.Array(Type.String(), { description: "Context references (like 'src/server.ts:63-70'), stored verbatim under ## Context" })),
    }),
    async execute(_id: string, input: any) {
      const s = getSession();
      if (!s) return { content: [{ type: "text", text: "Error: no mux session registered." }], details: {} };
      const task = String(input?.task ?? "");
      if (!isValidTaskName(task)) {
        return { content: [{ type: "text", text: "Error: invalid task name (no slashes/'..', max 64 chars, [A-Za-z0-9._:-])." }], details: {} };
      }
      const ok = saveHandoff(s.cwd, task, s.name, String(input?.summary ?? ""), {
        next: input?.next !== undefined ? String(input.next) : undefined,
        context: Array.isArray(input?.context) ? input.context.map(String) : undefined,
      });
      return ok
        ? { content: [{ type: "text", text: `Handoff saved: .mux/handoffs/${task}.md` }], details: { task, path: `.mux/handoffs/${task}.md` } }
        : { content: [{ type: "text", text: "Error: handoff could not be written." }], details: {} };
    },
  });

  pi.registerTool({
    name: "load_handoff",
    label: "Load Handoff",
    description: "Return the Markdown content of a handoff note — the successor's starting point for a task.",
    promptSnippet: "Load a task handoff note",
    promptGuidelines: [
      "Use list_handoffs to see what handoffs exist, then load_handoff to read the one for your task.",
    ],
    parameters: Type.Object({
      task: Type.String({ description: "Task name of the handoff to load" }),
    }),
    async execute(_id: string, input: any) {
      const s = getSession();
      if (!s) return { content: [{ type: "text", text: "Error: no mux session registered." }], details: {} };
      const task = String(input?.task ?? "");
      const content = loadHandoff(s.cwd, task);
      return content === null
        ? { content: [{ type: "text", text: `No handoff found for task '${task}'.` }], details: {} }
        : { content: [{ type: "text", text: content }], details: { task } };
    },
  });

  pi.registerTool({
    name: "list_handoffs",
    label: "List Handoffs",
    description: "List existing handoff notes as a task+from+ts table, oldest first.",
    promptSnippet: "List available task handoff notes",
    promptGuidelines: [
      "Use list_handoffs before starting assigned work to check whether a handoff note exists for the task.",
    ],
    parameters: Type.Object({}),
    async execute(_id: string, _input: any) {
      const s = getSession();
      if (!s) return { content: [{ type: "text", text: "Error: no mux session registered." }], details: {} };
      const rows = listHandoffs(s.cwd);
      const lines = rows.length
        ? rows.map((r) => `- ${r.task} · from ${r.from} · ${r.ts}`).join("\n")
        : "(no handoffs)";
      return { content: [{ type: "text", text: `Handoffs:\n${lines}` }], details: { count: rows.length } };
    },
  });
}
