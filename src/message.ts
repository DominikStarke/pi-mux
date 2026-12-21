/**
 * pi-mux message — client side: message tool, SSE receiving, session registration.
 *
 * Phase 1: Modularisierung — die Implementation liegt jetzt in cohesive
 * Modulen unter src/message/ (config, session, rooms, server-boot, client,
 * receive, format, context, tools). Diese Datei bleibt als
 * Kompatibilitäts-Barrel bestehen und re-exportiert die gesamte öffentliche
 * API unverändert, damit bestehende Imports (src/index.ts) und Tests
 * (test/test-message.mjs) unverändert funktionieren.
 *
 * Minimum implementation (originally modeled after the old swarm talk tool,
 * deliberately without tmux/registry/control/oneshot mechanisms):
 *   - writeSession():   uuid per pi session in <cwd>/.mux/session.json
 *   - ensureServer():   bring the server up idempotently (healthz → spawn)
 *   - registerTalk():   tool "message" (POST /msg) + slash command /mux
 *   - receiveLoop():    SSE from the server, injection via pi.sendMessage
 */

export { muxPort, muxUrl, resolveNodeBin } from "./message/config.ts";

export type { SessionInfo, AgentRecord } from "./message/session.ts";
export { sameFamily, computeSpaceId, readAgentRegistry, getAgent, registerAgentStart, attachSessionFile } from "./message/session.ts";

export { joinRooms, expandRoomTarget } from "./message/rooms.ts";

export { ensureServer } from "./message/server-boot.ts";

export { sendMsg, listSessions, postAck } from "./message/client.ts";

export type { TalkState } from "./message/receive.ts";
export { receiveLoop, stopReceiving, ingestFrame } from "./message/receive.ts";

export { MUX_REPLY_NOTE, muxMessageContent, stripMuxReplyNote } from "./message/format.ts";

export { expandContextRefs } from "./message/context.ts";

export { registerTalk } from "./message/tools.ts";
export {
  registerDefineAgent, defineAgent, normalizeAgentDefInput, renderAgentDefYaml,
  quoteYamlScalar, shellQuote, agentStartCommand, agentDefTarget, isValidAgentName, normalizePrompt,
  AGENT_DEF_FIELD_ORDER,
} from "./message/define-agent.ts";
