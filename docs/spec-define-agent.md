# define_agent — deterministic agent definitions

`define_agent` turns "please create an agent for task X" into a **file**: a
pi-mux agent definition under `<cwd>/agents/<name>.yaml`. The tool writes
deterministically and returns the **start command** — the agent itself is
**never** started by the tool. The user runs the command himself.

## User flow (this is the contract)

```
User:      "create an agent for task x"
   ↓       orchestrator calls define_agent with the YAML fields
Tool:      writes <cwd>/agents/<name>.yaml   (deterministic, atomic, idempotent)
   ↓       and returns: relative path + name + start command
Agent:     prints the start command verbatim
User:      runs  cd <cwd> && MUX_AGENT=<name>.yaml pi   ← starts the agent
```

**Never claim the agent is already running.** The tool's output says
explicitly that the agent is NOT started and that the command has to be run by
the user.

## Input (exactly the YAML fields, nothing else)

| Field | Type | Required | Written as | Meaning |
|---|---|---|---|---|
| `name` | string | **yes** | `Name:` | agent name = file name (`<name>.yaml`) |
| `parent` | string | no | `parent:` | parent agent in the same space (family channel) |
| `model` | string | no | `model:` | `provider/modelId` |
| `thinking` | string | no | `thinking:` | one of `off\|minimal\|low\|medium\|high\|xhigh\|max` |
| `tools` | string[] | no | `tools:` | tool names activated for that agent |
| `rooms` | string[] | no | `rooms:` | rooms auto-joined at session start |
| `skills` | string[] | no | `skills:` | skill references |
| `prompts` | string[] | no | `prompts:` | prompt template references |
| `mcp` | string[] | no | `mcp:` | MCP server names (configs: `<cwd>/.mux/mcp.yaml`) |
| `prompt` | string | no | `prompt: \|` | full system prompt |

Arrays are lists of strings. Unknown/extra input fields are ignored; non-string
values are rejected with an error. Validation is deliberately narrow: only
`name` (safe file name) and `thinking` (`THINKING_LEVELS`) are checked —
`parent`, `model`, `rooms`, `skills`, `prompts`, `mcp` are **not** validated
against the environment (a reference may point at something that does not exist
yet; a missing reference is harmless).

## Determinism

The same normalized input **always** produces the same bytes:

- fixed field order: `Name, parent, model, thinking, tools, rooms, skills,
  prompts, mcp, prompt` — the input key order is irrelevant;
- list order is preserved exactly (no sorting, no dedup);
- LF line endings, 2-space indentation, empty lists omitted;
- no timestamps, no random values, no cwd inside the file;
- writing is atomic (temp file + rename) and idempotent — an existing file is
  replaced byte-for-byte (`overwritten: true` in the result).

## Name safety

`name` must match `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` and must not contain
`..` — no slashes, no traversal, no shell/YAML metacharacters. Anything else is
rejected before anything is written.

## Quoting + roundtrip

Values are quoted only when needed (YAML ambiguities like `true`/`123`,
leading/trailing spaces, `:`/`#`/quotes/braces, non-ASCII, control
characters): single quotes (`''` escape) when possible, otherwise double quotes
with `\\ \" \n \t \r \xHH` escapes. `parseAgentDef` unquotes **top-level scalars
and list items**, so the file roundtrips exactly — including the prompt block.

The prompt is written as a `|` block with a fixed 2-space indent.
**Trailing-newline normalization** (documented behaviour): line endings are
normalized to LF, trailing whitespace per line is stripped, trailing blank
lines are dropped, and the file always ends with exactly one newline. A prompt
that is empty after this normalization gets no `prompt:` field.

## Result (tool output)

| Field | Value |
|---|---|
| `path` | relative target, e.g. `agents/worker.yaml` |
| `name` | the agent name (as written into `Name:`) |
| `startCommand` | `cd <cwd> && MUX_AGENT=<name>.yaml pi`, shell-quoted (POSIX single quotes; a cwd with spaces/apostrophes stays safe) |
| `overwritten` | `true` when an existing file was replaced |

The result text contains the relative path, the name, the command, and the
explicit note that the agent is NOT started.

## Lookup precedence

`resolveAgentDefPath` searches relative names in this order:

1. `<cwd>/agents/<name>[.yaml]` — **what `define_agent` writes**
2. `<cwd>/.mux/agents/<name>[.yaml]` — runtime/local defs
3. `$MUX_AGENT_DIR/<name>[.yaml]`, otherwise `<repo>/agents/<name>[.yaml]`

The closest level wins, so a definition just written is never shadowed by a
same-named runtime def. Absolute `MUX_AGENT` values bypass the search.

## Template seeding (orchestrator)

`<repo>/agents/orchestrator.yaml` is a **template**: in a workspace the
definition should be loaded from the local `<cwd>/.mux/agents/orchestrator.yaml`
so it can be adapted there. `seedLocalOrchestratorDef(cwd, rawAgent)` (called
once in `session_start`, before the resolution) does that copy:

- **Scope**: `MUX_AGENT` must be exactly the canonical spelling `orchestrator`
  or `orchestrator.yaml` — no other case (`Orchestrator`, `ORCHESTRATOR`), no
  padding, no directory part, no absolute path. The seeding target is always the
  canonical `.mux/agents/orchestrator.yaml`, so a differently spelled value
  would produce a file `resolveAgentDefPath` never looks for; those keep the
  pre-existing behaviour (no local definition).
- **Condition**: no seeding when `<cwd>/agents/orchestrator.yaml` (the project
def, which keeps winning) or `<cwd>/.mux/agents/orchestrator.yaml` already
  exists — copying only makes sense when the resolution would otherwise fall
  back to a global source (`$MUX_AGENT_DIR` or `<repo>/agents`).
- **Copy**: byte-identical, once, never overwriting, no-clobber atomic (temp
  file next to the target + `link(2)`; an exclusive copy is the fallback when
  hard links are unavailable). A concurrent seeder wins and this call is a
  no-op. Any other error is silent → the global definition is used as before.
- **Afterwards**: `.mux/agents/orchestrator.yaml` wins over the global
  fallback, so the workspace owns its prompt. `session_start` never fails
  because of seeding; at most one `ctx.ui.notify(..., "info")` per actual copy.

## Release gate

Registration is unconditional (like the other pi-mux tools); **which** agent may
use it is decided by the `tools:` list in its def — only `agents/orchestrator.yaml`
lists `define_agent`. Worker defs are deliberately unchanged.

## Implementation

`src/message/define-agent.ts` (pure fs/path functions + thin registration),
parser/resolver/seeder in `src/agent-def.ts`, wired in `src/index.ts`. Tests:
`test/test-define-agent.mjs` (`node test/test-define-agent.mjs`) and
`test/test-agent-def-seed.mjs` (`node test/test-agent-def-seed.mjs`).