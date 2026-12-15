# Spec: mcp.yaml instead of mcp.json (hand-written parser, dependency-less)

MCP server configs should live as YAML (consistent with agent defs) instead of
json. Since the project deliberately is dependency-less and the existing
parseAgentDef cannot do nesting, we build a focused YAML parser for the
mcp.yaml form. mcp.json is being replaced (the feature is brand new, nothing
depends on it).

## Format: <cwd>/.mux/mcp.yaml
```yaml
mcpServers:
  jira:
    url: https://mcp.example.com/jira
    headers:
      Authorization: Bearer token
  filesystem:
    command: npx
    args:
      - -y
      - "@modelcontextprotocol/server-filesystem"
      - .
    env:
      HOME: /tmp
```

## Parser: parseMcpYaml(text) → { mcpServers: Record<string, any> }  (NEW: src/mcp-yaml.ts, PURE, no deps)
Indentation-based sub-set parser. Must handle correctly:
- Skip full-line comments (# after indent) + blank lines
- "key: value" — split only at the FIRST ": " (URLs "https://" contain ":")
- "key:" without a value → nested container (object or list, depending on the following lines)
- Block lists "- item"
- Strip surrounding '…" quotes on scalar values
- Coercion: "true"/"false"→bool, integer/number strings→number (best effort; otherwise string)
- Indentation: consistent steps (2 spaces typical); no tabs
- NEVER throws (broken → best effort / empty result)

## resolveMcpConfigs(yamlText, names) — in agent-def.ts (existing)
The signature stays, but now uses parseMcpYaml instead of JSON.parse. Same
semantics: only the named names, missing/invalid → skip, never throws.

## index.ts
Reads <cwd>/.mux/mcp.yaml (instead of .json). Glue (registerMcpServer) unchanged.

## Ownership
- src/mcp-yaml.ts (NEW: parseMcpYaml)
- src/agent-def.ts (resolveMcpConfigs uses parseMcpYaml)
- src/index.ts (reads .mcp.yaml)
- test/test-message.mjs (MCP-YAML section at the end; replaces/adds to the json checks)
- NOT: message.ts, server.ts, status.ts, handoffs.ts

## Mandatory tests (parser correctness = the risky part, hence thorough)
1. Example above → correct tree (jira.url, jira.headers.Authorization,
   filesystem.args[2]===".", filesystem.env.HOME)
2. Comments + blank lines ignored
3. URL with "://" correct (only the first ": " splits)
4. Quotes stripped; bool/number coercion
5. resolveMcpConfigs with yaml: named→config, missing/invalid→skip, never throws
6. The suite stays green (197+)

## Testing
Host: node test-message.mjs (9617 fresh). Container: full-repo mount.

## Out of scope
mcp.json backward compatibility (deliberately omitted), general YAML completeness.


## Status: ✅ IMPLEMENTED & VERIFIED
(agent1, bccc835) merged. Host + container 204/204 PASS. Parser cross-checked
independently (URL/quotes/number coercion/broken→empty).
Inline comments after a value deliberately not stripped (spec is full-line only).