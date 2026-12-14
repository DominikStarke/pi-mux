/**
 * Focused, dependency-less YAML parser for the mcp.yaml form
 * (docs/spec-mcp-yaml.md). PURE — no fs, no pi; standalone testable.
 *
 * Supported subset (indentation-based, 2-space steps, NO tabs):
 *   - full-line comments (#) and blank lines are skipped (any indent)
 *   - "key: value" — splits at the FIRST ": " only (URLs keep "https://…")
 *   - "key:" with no inline value → nested container (map or block list,
 *     depending on the following lines; a list may sit at the KEY's indent)
 *   - block lists "- item"
 *   - surrounding '…"/"…" quotes stripped from scalars
 *   - coercion: "true"/"false" → bool, integer/float strings → number
 * Never throws: broken input degrades to a best-effort / empty result.
 */

type Line = { indent: number; content: string };

export function parseMcpYaml(text: string): { mcpServers: Record<string, any> } {
  try {
    const lines: Line[] = [];
    for (const raw of String(text ?? "").split(/\r?\n/)) {
      if (raw.includes("\t")) return { mcpServers: {} }; // tabs unsupported → empty
      const trimmed = raw.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      lines.push({ indent: raw.length - raw.trimStart().length, content: trimmed });
    }
    if (lines.length === 0) return { mcpServers: {} };

    let i = 0;

    const parseScalar = (s: string): any => {
      let v = s.trim();
      if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
        return v.slice(1, -1); // quotes stripped — no coercion inside quotes
      }
      if (v === "true") return true;
      if (v === "false") return false;
      if (/^-?\d+$/.test(v)) return Number(v);
      if (/^-?\d+\.\d+$/.test(v)) return Number(v);
      return v;
    };

    const isListLine = (l: Line | undefined) => !!l && (l.content === "-" || l.content.startsWith("- "));

    const parseBlock = (indent: number): any => {
      // block list?
      if (isListLine(lines[i])) {
        const arr: any[] = [];
        while (i < lines.length && lines[i].indent === indent && isListLine(lines[i])) {
          const item = lines[i].content === "-" ? "" : lines[i].content.slice(2).trim();
          i++;
          if (item) { arr.push(parseScalar(item)); continue; }
          // empty "-" followed by a deeper block → nested container (best effort)
          const next = lines[i];
          if (next && next.indent > indent && !isListLine(next)) arr.push(parseBlock(next.indent));
          else arr.push(null);
        }
        return arr;
      }
      // map
      const obj: Record<string, any> = {};
      while (i < lines.length && lines[i].indent === indent && !isListLine(lines[i])) {
        const content = lines[i].content;
        const colon = content.indexOf(": ");
        const endsColon = content.endsWith(":");
        const trail = endsColon ? content.length - 1 : -1;
        if (colon !== -1 && (trail === -1 || colon < trail)) {
          // "key: value" — FIRST ": " wins (URL "https://…" has no ": ")
          const key = content.slice(0, colon).trim();
          const val = content.slice(colon + 2).trim();
          i++;
          obj[key] = parseScalar(val);
        } else if (trail !== -1) {
          // "key:" → nested container (child map/list), or null if none follows
          const key = content.slice(0, trail).trim();
          i++;
          const next = lines[i];
          if (next && (next.indent > indent || (next.indent === indent && isListLine(next)))) {
            obj[key] = parseBlock(next.indent);
          } else {
            obj[key] = null;
          }
        } else {
          i++; // unrecognized line → skip (never throws)
        }
      }
      return obj;
    };

    const doc: any = parseBlock(lines[0].indent);
    const servers = doc?.mcpServers;
    return {
      mcpServers: servers && typeof servers === "object" && !Array.isArray(servers) ? servers : {},
    };
  } catch {
    return { mcpServers: {} }; // never throws
  }
}