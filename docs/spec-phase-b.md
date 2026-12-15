# Spec Phase B — Status presence + priority parameter

Two work packages, parallel implementation, strict ownership separation.

## B1: Status presence in <cwd>/.mux/status.json (orchestrator)

```json
{
  "version": 1,
  "agents": {
    "agent1": {
      "uuid": "...", "pid": 123, "space": "sp-...", "parent": "orchestrator",
      "startedAt": "...",
      "state": "idle",            // idle | busy — automatic via agent_start/end
      "since": "...",             // how long the current state has held
      "task": null,               // manual short status via tool (e.g. "messen auf gpu:2,3")
      "taskSince": null
    }
  }
}
```

- **Writer per entry:** each agent writes ONLY its own key;
  read-merge-write with atomic rename. The last-write-wins window is tolerated
  for status purposes (best-effort presence, no correctness claim).
- **Automatic:** session_start → entry idle; pi.on("agent_start") → busy+since;
  pi.on("agent_end") → idle+since; session_shutdown → remove entry.
- **Manual:** new tool `set_status {task}` (empty = delete) sets task+taskSince.
- **list_agents** enriched with: state, task, age since `since`.
- Status lives in `.mux/` (gitignored runtime state, not versioned).
- File ownership: src/index.ts, src/status.ts (NEW), the list_agents part in
  src/message.ts (registerTalk block), test-message.mjs (B1 section at the END).

## B2: Priority parameter (agent1)

- **Wire:** POST /msg receives an optional `urgent: false` → the server writes
  the field transparently into the frame (and into the outbox persistence).
- **Semantics:**
  - `urgent` omitted/true → NOW behavior as before (immediate injection,
    native steering mid-run) — the default stays backward compatible.
  - `urgent: false` → "when you are free": the client injects with
    `deliverAs: "followUp"` (+ triggerTurn:true for the idle case).
- **message tool:** new optional parameter `urgent` (boolean, default true
  implicitly) + description note.
- **File ownership:** src/server.ts, the urgent slices in src/message.ts
  (sendMsg signature, ingestFrame deliverAs choice, message tool schema),
  test-message.mjs (B2 section at the END).

## Merge order
B1 → B2 (or the other way around; the conflict window is only test-message.mjs
+ the message.ts hunks — both touch separate functions/sections).

## B3: Context references in messages (before Phase C)

### Wire format
- POST /msg receives an optional `context: string[]` — references as
  `"path"` or `"path:start-end"` (lines inclusive). Only relative to the
  sender's cwd; the server transports the field transparently into the frame
  AND the outbox persistence (like `urgent`). Empty/not given ⇒ no field.

### message tool (sender)
- Optional parameter `context`: array of strings, e.g.
  `["src/server.ts:63-70", "docs/spec-phase-b.md"]`.

### Client inlining (recipient, ingestFrame)
- Per reference: resolve the file relative to the RECIPIENT's cwd; validation:
  no absolute path, no `..` escape out of the cwd.
- Bounded inlining: max. 40 lines AND ~4 KB per reference; for a line range
  exactly that excerpt, otherwise the beginning of the file.
- Embedded as a block before the reply note:
  `── src/server.ts:63-70 (snapshot 12:34:56) ──\n<lines>\n`
- Unresolvable/too large/unreadable ⇒ the reference stays visible as a text
  line (`[context] path:start-end (not embedded: <reason>)`).
- Overall cap: max. 3 references fully embedded, the rest as a reference list only.

### Ownership (vertical slice, one worker)
- src/server.ts (transparency), src/message.ts (tool schema, ingestFrame
  inliner as an exported pure function `expandContextRefs`),
  test/test-message.mjs (B3 section at the end).

### Semantics note
Line numbers can shift — the snapshot timestamp makes that evident.
Handoffs (Phase C) use the same reference syntax.

## Out of scope
Channels/rooms, handoffs (Phase C). Claims: PROJECT-SPECIFIC — not
in the core (domain knowledge like GPU assignment belongs in project conventions).

## Status: ✅ IMPLEMENTED & VERIFIED
B1 (orchestrator, 3f0d3f2) + B2 (agent1, 2bb09d2) + B3 (agent1, bea6059) merged.
Host 110/110 PASS, container 110/110 PASS.