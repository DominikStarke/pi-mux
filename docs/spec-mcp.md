# Spec: MCP servers in agent defs (Option A — companion .mux/mcp.json)

Contribute MCP servers per agent. pi's own mcp.json is GLOBAL (all sessions
in scope) — we want per-agent. Hence: configs in OUR companion file
`.mux/mcp.json`, the agent def only names the NAMES; the extension registers
them per session via `pi.registerMcpServer`.

## Agent-def field
```yaml
Name: researcher
mcp:
  - jira          # name; config lives in .mux/mcp.json
  - filesystem
```

## Companion file: <cwd>/.mux/mcp.json
Format like pi's mcp.json:
```json
{ "mcpServers": {
    "jira": { "url": "https://mcp.example.com/jira", "headers": {…} },
    "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "."] }
} }
```
- **gitignored** (`.mux/` is ignored) → per machine, may contain secrets in env/headers.
  Deliberately not versioned.
- Missing file / missing name → skip (additive, no throw).

## Registration (index.ts, at session_start if agentDef.mcp is set)
- PURE helper (exported, unit-testable): `resolveMcpConfigs(mcpJsonText, names)`
  → `{ name: config }` for all found names (parse JSON, access mcpServers[name];
  invalid JSON / missing names → skipped, never throws).
- Thin glue in index.ts: for each {name, config} → `pi.registerMcpServer(name, config)`
  (try/catch, never throws).

## Ownership
- src/agent-def.ts (`mcp:` as a string list like tools/rooms/skills/prompts + empty check)
- src/index.ts (resolveMcpConfigs import + registerMcpServer glue at session_start)
- test/test-message.mjs (MCP section at the end)
- NOT: message.ts, server.ts, status.ts, handoffs.ts

## Mandatory tests
1. parseAgentDef reads the mcp: list (like skills:)
2. resolveMcpConfigs: found name → config; missing name/file/invalid JSON
   → skipped, no throw; only the named names returned
3. The suite stays green (189+)

## Testing
Host: node test-message.mjs (MUX_TEST_PORT convention, default 9617 fresh).
Container: docker run --rm -v <repo>:/opt/mux-src -w /opt/mux-src/test pi-mux-test:local node test-message.mjs

## Out of scope
context: (next iteration), versioned mcp.example template (if needed),
per-agent filtering of pi's global mcp.json.


## Status: ✅ IMPLEMENTED & VERIFIED
(agent1, 81fa91f) merged. Host + container 197/197 PASS. Design deviation
confirmed: resolveMcpConfigs in agent-def.ts (consistent with the skills/prompts
pattern, because index.ts is not importable standalone).