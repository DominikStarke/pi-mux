# Handoffs — Convention (Phase C2)

A **handoff** is a transfer note: Markdown per task under
`<cwd>/.mux/handoffs/<task>.md`. It lets you hand a task over to another agent
(or your own later session) completely — without relying on the
commons alone, just telling things "off the top of your head".

## When to write one?
- **Before the handover**: you are handing a task off (the task ends, someone
  else takes over) → `save_handoff` with Summary + Next + open points.
- **On interruption**: you get re-steered/killed/context-compacted and the
  current state should be preserved → capture it briefly.
- **On demand from the orchestrator**: status/blocker reports as a structural
  backup.

Not needed for small errands — a handoff costs a tool call,
but it should carry real substance.

## What goes in?
Self-contained: your successor does **not** know your conversation.
- **Summary**: What was done? What is the current state (files, commits,
  tests)? What was deliberately NOT touched?
- **Next**: concrete next steps in order (who still needs to do what).
- **Open points** (section key: `## Open-Points`): unknowns, questions for
  the orchestrator, risks.
- **Context**: references as `path:lines` (B3 form), stored **verbatim**
  under `## Context` — the recipient can have them embedded inline via the
  context mechanism.

## Storage & format
```
<cwd>/.mux/handoffs/<task>.md
```
Task name: `[A-Za-z0-9._:-]`, max. 64 characters, **no slashes/`..`**
(no path escape). Saving deliberately overwrites an existing file
(new `ts` = new state).

### Template
The section headings below are literal format keys written by the tool
(the legacy German key `## Offene-Punkte` is still **readable** — loads
normalize it to `## Open-Points`); the placeholder strings
`(keine)` / `(leer)` are likewise part of the format.
```markdown
# Handoff: <task>

- task: <task>
- from: <agent-name>
- ts: <ISO timestamp>

## Summary

<what stands, what changed, test status>

## Next

<concrete next steps>

## Open-Points

- <open point 1>
- <open point 2>

## Context

- src/example.ts:10-20
- docs/spec-phase-c.md
```
Empty sections get `(keine)` / `(leer)` as placeholders.

## Tools (pi)
| Tool | Parameters | Effect |
|---|---|---|
| `save_handoff` | `{task, summary, next?, context?[]}` | writes/overwrites `<task>.md` (ts = now) |
| `load_handoff` | `{task}` | returns the Markdown content |
| `list_handoffs` | — | table of task+from+ts, ascending by ts |

Implementation: `src/handoffs.ts` (pure fs/path functions, never throws).

## Workflow for the recipient
1. `list_handoffs` → is there a handoff for your task?
2. `load_handoff` → read the starting point, get context refs embedded inline if needed.
3. After working: update your own state via `save_handoff`
   (same task name = overwrite with fresh ts).