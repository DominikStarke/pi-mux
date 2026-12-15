# Spec: Delivery v1 — Outbox, Ack (Phase A; audit log added after the fact and removed again)

Goal: harden messaging — from fire-and-forget (at-most-once, silent losses)
to at-least-once with a debug trail. Two work packages, STRICTLY separated by
file ownership, so they can be built in parallel without merge conflicts.

## Wire format (binding for both halves)

### Server → Client (SSE frame, unchanged + fields)
```json
{"id":"<uuid>","ts":"...","from":"...","to":"...","text":"...","queued":false}
```
`queued:true` = the message was delivered late during an offline period (redelivery).

### Client → Server (NEW: Ack)
```
POST /ack  {uuid:"<conn-uuid>", ids:["<msgId>",...]}
```
- 200 {ok:true, removed:n} — ids removed from the target's outbox
- Unknown ids: silent no-op (already gone)

### Sender response (POST /msg, extended)
```json
{"ok":true,"id":"...","delivered":["<uuid>"],"queued":false}
```
- `delivered` empty + `queued:true` → target offline, parked (TTL)
- 404 stays 404 (target never connected since server start AND no outbox history)

## Server behavior (WORK PACKAGE A1 — agent1, only server.ts + tests)
1. **Outbox** per target UUID: Map<uuid, Array<{msg, ts}>>, bounded (max 50/target,
   TTL 600s). At resolve time: no live conn (or write error) → into the outbox.
2. **Redelivery**: on SSE (re)connect (`/events`, after conns.set) send all
   non-expired outbox entries of the uuid (`queued:true`), then empty it.
3. **Ack endpoint** `POST /ack` as above; removes ids from the outbox.
4. ~~Audit log~~ — **REMOVED** (operational load, Dominik's decision).
   Outbox/Ack/redelivery stay.
5. **Msg-id stability**: on redelivery keep the SAME id (dedup support).

## Client behavior (WORK PACKAGE A3 — orchestrator, only message.ts)
1. **Dedup**: receiveLoop remembers seen msgIds (Set, ring buffer ~200);
   frame with a known id → ignore.
2. **Ack sender**: after successful ingest → POST /ack {uuid, ids:[...]} (batched
   per frame, errors silent — losing an ack must not flip delivery).
3. **Honest tool response**: the message tool distinguishes "delivered" vs.
   "queued (offline, will be delivered)".
4. **Prompt note**: MUX_REPLY_NOTE/tool description: messages may arrive as
   DUPLICATES on redelivery — react idempotently (when in doubt, ask).

## Out of scope (Phase B/C)
urgent priority, status files, channels, claims, handoffs.

## Testing
- Unit/smoke: node test-message.mjs (host, worktree, PORT 9617 fresh)
- **Port convention (official):** the main suite runs on 9617. Parallel runs
  set `MUX_TEST_PORT=<free port>` (the suite reads the env, default 9617) —
  a shared test port causes flaky kills, hence always a dedicated port per run.
- Container E2E: pi-mux-test:local with a FULL repo mount (a partial mount
  without agents/ makes the PATH repo-fallback check false-fail):
  docker run --rm -v <repo>:/opt/mux-src -w /opt/mux-src/test pi-mux-test:local node test-message.mjs
  (additionally set `-e MUX_TEST_PORT=<free port>` for parallel runs)
- Merge order: A1 (server) first, then A3 (client) — the only conflict
  window was test-message.mjs (both add separate sections there).

## Status: ✅ IMPLEMENTED & VERIFIED
A1 (agent1, 01e412f) + A3 (orchestrator, ded1e2a) merged. The audit log was
removed again (operational load) — outbox/ack/redelivery stay.
Host 87/87 PASS, container 87/87 PASS. Open follow-ups: Phase B (urgent
parameter, status files), Phase C (channels/claims/handoffs).