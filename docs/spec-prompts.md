# Spec: Prompts (templates) in agent defs

Agent defs should be able to contribute prompt templates per agent. pi turns
them into `/` commands. Same hook as skills: `resources_discover` supplies
additional `promptPaths`. ADDITIVE (on top of user/project templates).

## Agent-def field
```yaml
Name: reviewer
prompts:
  - review          # name → <def-dir>/prompts/review/
  - ../shared/lint  # relative path relative to the def file
  - /abs/pfad       # absolute → unchanged
```

## Resolution (resolvePromptPath, PURE, exported for tests)
Order per entry `p`:
1. absolute path → return (if the directory exists)
2. `path.resolve(dirname(defFile), p)` → if the directory exists
3. def-local prompts/ folder: `<def-dir>/prompts/<entry>` → if it exists
   (so bare names like `review` work)
4. fallback `<cwd>/.pi/prompts/<basename(p)>/` → if it exists
5. otherwise discard (additive: missing ones are harmless, not an error)
`defFile` = path of the YAML def (loadAgentDef.source).

## Wiring
- agent-def.ts: `prompts?: string[]` in AgentDef + parsing like tools/rooms/skills
  + include it in the empty check.
- index.ts: extend the `resources_discover` handler — additionally supplies
  `promptPaths` (resolved via resolvePromptPath) when agentDef.prompts is set.
  The existing skillPaths logic unchanged; both arrays side by side.
  Never throws.

## Ownership
- src/agent-def.ts (prompts parsing + resolvePromptPath)
- src/index.ts (resources_discover extended with promptPaths)
- test/test-message.mjs (PROMPTS section at the end)
- NOT: message.ts, server.ts, status.ts, handoffs.ts

## Mandatory tests
1. parseAgentDef reads the prompts: list (like skills:)
2. resolvePromptPath all 4 paths (absolute / rel / def-prompts / .pi fallback)
   + missing ⇒ null (no throw)
3. resources_discover supplies promptPaths only when prompts are set;
   skillPaths unaffected; empty otherwise
4. The existing suite stays green (179+)

## Testing
Host: node test-message.mjs (MUX_TEST_PORT convention, default 9617 fresh).
Container: docker run --rm -v <repo>:/opt/mux-src -w /opt/mux-src/src
pi-mux-test:local node test-message.mjs

## Out of scope
mcp:, context: (following iterations), template directory automation.


## Status: ✅ IMPLEMENTED & VERIFIED
(agent1, 2434718) merged. Host + container 189/189 PASS.