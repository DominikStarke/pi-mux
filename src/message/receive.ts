/**
 * pi-mux message — receiving (SSE) + frame ingest.
 * Extracted 1:1 from the former monolithic src/message.ts (Phase 1).
 */
import { muxUrl } from "./config.ts";
import { postAck } from "./client.ts";
import { expandContextRefs } from "./context.ts";
import { muxMessageContent } from "./format.ts";
import type { SessionInfo } from "./session.ts";

export type TalkState = {
  active: boolean;
  runBusy: boolean;
  /** Seen msg ids (dedup on redelivery — spec Delivery v1). Ring buffer. */
  seen?: string[];
};

/**
 * SSE reader: keeps the connection open, injects incoming messages into pi.
 * Runs until state.active=false (session_shutdown) or process end.
 * A broken frame costs a frame — never the reader.
 */
export async function receiveLoop(pi: any, session: SessionInfo, state: TalkState): Promise<void> {
  const url = muxUrl();
  while (state.active) {
    let res: Response | null = null;
    try {
      res = await fetch(
        `${url}/events?uuid=${encodeURIComponent(session.uuid)}&name=${encodeURIComponent(session.name)}&pid=${session.pid}${session.space ? `&space=${encodeURIComponent(session.space)}` : ""}${session.parent ? `&parent=${encodeURIComponent(session.parent)}` : ""}`,
        { signal: signalFor(state) },
      );
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (state.active) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf("\n\n")) !== -1) {
          const raw = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          try { ingestFrame(raw, pi, state, session); }
          catch (e: any) { process.stderr.write(`[mux] frame error (frame skipped): ${e?.message || e}\n`); }
        }
      }
    } catch {
      // Server unreachable / connection dropped → retry (only while active).
    } finally {
      try { await res?.body?.cancel(); } catch { /* ok */ }
    }
    if (state.active) await new Promise((r) => setTimeout(r, 2000));
  }
}

/** Own abort signal for the SSE fetch (one controller per state). */
const abortControllers = new WeakMap<object, AbortController>();
function signalFor(state: TalkState): AbortSignal {
  let c = abortControllers.get(state);
  if (!c) { c = new AbortController(); abortControllers.set(state, c); }
  return c.signal;
}
export function stopReceiving(state: TalkState): void {
  state.active = false;
  abortControllers.get(state)?.abort();
}

/**
 * Process ONE SSE frame: every message is injected into pi IMMEDIATELY on
 * arrival (deliverAs default = steer, triggerTurn:true):
 *  - run active → steering: pi places the message before the next LLM call
 *  - idle      → triggerTurn starts its own turn immediately
 *  - turn-end race (the old bug window): pi knows the state itself;
 *    triggerTurn:true guarantees a turn in both cases — no own pending
 *    queue, no parking, no double delivery.
 *
 * Phase B2: a frame with `urgent: false` = "when you are free" →
 * deliverAs:"followUp" (pi queues it BEHIND the running turn instead of
 * steering mid-run) + triggerTurn:true for the idle case.
 */

const SEEN_LIMIT = 200;

export function ingestFrame(raw: string, pi: any, state: TalkState, session: SessionInfo): void {
  if (!state.active) return;
  const ackIds: string[] = [];
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data: ")) continue; // ignore comments (keepalive)
    const msg = JSON.parse(line.slice(6));
    // Never react to our own messages.
    if (msg.from === session.uuid || msg.from === session.name) continue;
    // Dedup (at-least-once): redelivery carries the SAME id — ignore it when
    // already seen. Still send the ack (the server clears the outbox).
    if (msg.id) {
      state.seen ??= [];
      if (state.seen.includes(msg.id)) {
        if (state.seen.includes(msg.id)) ackIds.push(msg.id);
        continue;
      }
      state.seen.push(msg.id);
      if (state.seen.length > SEEN_LIMIT) state.seen.shift();
    }
    // Phase B3: embed context references at the RECIPIENT (recipient cwd,
    // current files) — the block goes BEFORE the reply note.
    const ctxBlock = Array.isArray(msg.context) && msg.context.length > 0
      ? expandContextRefs(session.cwd ?? process.cwd(), msg.context)
      : "";
    pi.sendMessage(
      {
        customType: "mux-message",
        content: muxMessageContent(msg, ctxBlock),
        display: true,
        details: msg,
      },
      msg.urgent === false
        ? { triggerTurn: true, deliverAs: "followUp" }
        : { triggerTurn: true },
    );
    if (msg.id) ackIds.push(msg.id);
  }
  postAck(muxUrl(), session.uuid, ackIds);
}
