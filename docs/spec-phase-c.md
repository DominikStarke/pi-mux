# Spec Phase C — Rooms (channels) + handoffs

Two parallel work packages, strict ownership separation. The orchestrator
updates the CHANGELOG at merge time (no worker conflict area).

## C1: Rooms (agent1)

### Membership declarative (Dominik's wish)
The agent def gets a `rooms:` field (list, parsed like `tools:`):
```yaml
Name: agent1
rooms:
  - r3-verify
```
→ At session_start the agent joins EVERY named room:
`<cwd>/.mux/rooms/<name>.json` = `{ "members": ["agent1", …] }` —
dedup, atomic merge-write, never throws. Membership is PERMANENT (no
auto-remove on shutdown — explicit removal manually/via tool).

### Sending: client-side expansion (core decision!)
The server stays stateless/cwd-independent:
- message tool target `#r3-verify` → the client reads LOCALLY
  `<s.cwd>/.mux/rooms/r3-verify.json`, removes itself →
  POST /msg with the extra field `targets: [member-names…]` + `room: "r3-verify"`
- Unknown room (file missing) → error "unknown room #name".
- Server: if `targets` is present → EVERY target goes through the existing
  resolveTarget pipeline (space/family filters APPLY), fanout under
  ONE msg-id, offline targets into the outbox (Delivery v1 for free).
  The frame carries the `room` field.

### Rendering
The message renderer shows `✉ #r3-verify` instead of `✉ <name>` for `room`
frames.

### Ownership (agent1)
src/agent-def.ts (rooms parsing), src/index.ts (auto-join at session_start),
src/message.ts (target expansion + room field + renderer),
src/server.ts (ONLY the targets branch in handleMsg + route header —
spec addendum after agent1's conflict query; C2 does not touch server.ts),
test/test-message.mjs (C1 section at the end).

## C2: Handoffs (agent2)

### Convention + small tools
- Storage: `<cwd>/.mux/handoffs/<task>.md` — Markdown with a front-matter
  block: task, from, ts, next, open points.
- src/handoffs.ts (NEW): listHandoffs/loadHandoff/saveHandoff — pure
  fs/path functions (testable without pi), never throw, task name validated
  (no slashes/..).
- Tools (registerTalk, registered at the END — separate hunk!):
  - save_handoff {task, summary, next?, context?[]} — context = B3 references
    (`path:lines`), written as the section `## Context`
  - load_handoff {task} → content
  - list_handoffs → task+from+ts table
- docs/spec-handoffs.md: convention doc (when to write? what goes in? template).

### Ownership (agent2)
src/handoffs.ts (new), message.ts ONLY the tool registration block at the end
of registerTalk (not ingestFrame/sendMsg/renderer — that is C1!),
test/test-message.mjs (C2 section at the END), docs/spec-handoffs.md.
NOT: index.ts, agent-def.ts, server.ts.

## Merge order
C2 (smaller, lower risk) → C1. Conflict expectation: only test-message.mjs
(separate sections) + message.ts (separate hunks — Git usually merges).

## Testing (both)
Host node test-message.mjs (9617 fresh; port convention: C2 may pick 9627
for parallelism) + container full-repo mount (formula in
docs/spec-delivery-v1.md).

## Out of scope
Claims (project-specific, spec'd in spec-phase-b.md).

## Status: ✅ IMPLEMENTED & VERIFIED
C2 (agent2, ce0bca0) → C1 (agent1, 7af7dbe) merged; integration conflict in
test-message.mjs resolved (both sections). Host 161/161 PASS,
container 161/161 PASS. PORT convention final: 9617.