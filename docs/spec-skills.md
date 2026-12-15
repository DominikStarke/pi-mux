# Spec: Skills in agent defs (additive)

Agent defs should be able to reference skills per agent. PI discovers skills
via directories; our hook is `resources_discover` (fires after session_start,
supplies additional `skillPaths`). We do it ADDITIVELY (skills on top of
global/project — no filtering/discarding).

## Agent-def field
```yaml
Name: web_research
skills:
  - web-research          # name → <def-dir>/skills/web-research/
  - ../shared/pdf-tools   # relative path relative to the def file
  - /abs/pfad             # absolute → unchanged
```

## Resolution (resolveSkillPath, PURE, exported for tests)
Order per entry `s`:
1. absolute path → return (if the directory exists)
2. `path.resolve(dirname(defFile), s)` → if the directory exists
3. fallback `<cwd>/.pi/skills/<basename(s)>/` → if it exists
4. otherwise discard (additive: missing skills are harmless, not an error)
`defFile` = path of the YAML def (loadAgentDef provides `source`).

## Wiring
- agent-def.ts: `skills?: string[]` in AgentDef + parsing like tools/rooms +
  include it in the empty check.
- index.ts: `pi.on("resources_discover", ...)` handler — reads agentDef.skills,
  resolves via resolveSkillPath, returns `{ skillPaths: [...] }` (only if
  agentDef?.skills?.length). Never throws.
- agentDef must carry the def source along — loadAgentDef already provides it;
  pass the source through to agentDef/ctx in the session_start handler
  (or have resolveSkillPath work with cwd+defDir).

## Ownership
- src/agent-def.ts (skills parsing + resolveSkillPath)
- src/index.ts (resources_discover handler, agentDef.source pass-through)
- test/test-message.mjs (SKILLS section at the end)
- NOT: message.ts, server.ts, status.ts, handoffs.ts

## Mandatory tests
1. parseAgentDef reads the skills: list (like tools:)
2. resolveSkillPath: absolute → unchanged; relative to the def dir → correct;
   .pi/skills fallback; missing → omitted (no throw)
3. resources_discover supplies skillPaths only when skills are set; empty otherwise
4. The existing suite stays green (168+)

## Testing
Host: node test-message.mjs (MUX_TEST_PORT convention, default 9617 fresh).
Container: docker run --rm -v <repo>:/opt/mux-src -w /opt/mux-src/src
pi-mux-test:local node test-message.mjs

## Out of scope
Filter/whitelist semantics (restrictive), skill directory automation.


## Status: ✅ IMPLEMENTED & VERIFIED
(agent1, e4317cb) merged. Host + container 179/179 PASS. Additional tier
`<def-dir>/skills/<entry>` for bare names added (justified by implementation
as a spec refinement).