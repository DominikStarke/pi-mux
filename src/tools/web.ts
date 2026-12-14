// Web access extension: Brave Search + Jina Reader for fetching pages.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function (pi: ExtensionAPI) {
  // WICHTIG: BRAVE_API_KEY LIVE bei der Registrierungsentscheidung lesen —
  // nicht als Modul-Konstante einfrieren! Sonst wird der Wert beim Import
  // gelesen, also VOR loadMuxSecrets() (mux.env-Loader läuft in der Factory):
  // ohne Key in der Start-Env wäre web_search ewig tot, obwohl der Loader
  // den Key später korrekt nachlädt. (Bug-Fund: web_research-Agent ohne
  // BRAVE in der Shell-Env → Tool fehlte, obwohl mux.env vorhanden.)
  const braveKey = process.env.BRAVE_API_KEY;
  // web_fetch needs no key (Jina Reader is free), so it is always registered.
  // web_search needs a Brave key; without one the tool is simply absent.
  if (braveKey) pi.registerTool({
    name: "web_search",
    label: "Web Search",
    description:
      "Search the web using the Brave Search API. Returns titles, URLs, and snippets for the top results. " +
      "Use this to find relevant web pages before fetching them with web_fetch.",
    promptSnippet: "Search the web via Brave Search API",
    parameters: Type.Object({
      query: Type.String({ description: "Search query" }),
      count: Type.Optional(Type.Number({ description: "Number of results (1-20, default 5)" })),
    }),
    async execute(_id, input: any) {
      const query = String(input.query);
      const count = Math.min(Math.max(Number(input.count) || 5, 1), 20);
      try {
        const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${count}`;
        const res = await fetch(url, {
          headers: {
            "Accept": "application/json",
            "Accept-Encoding": "gzip",
            "X-Subscription-Token": braveKey,
          },
          signal: AbortSignal.timeout(15000),
        });
        if (!res.ok) {
          const body = await res.text();
          return { content: [{ type: "text", text: `Brave API error ${res.status}: ${body}` }], details: {} };
        }
        const data = await res.json() as any;
        const results = (data?.web?.results ?? []).slice(0, count).map((r: any, i: number) =>
          `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.description ?? ""}`
        ).join("\n\n");
        return {
          content: [{ type: "text", text: results || "No results found." }],
          details: { count: data?.web?.results?.length ?? 0 },
        };
      } catch (e: any) {
        return { content: [{ type: "text", text: `Web search failed: ${e.message}` }], details: {} };
      }
    },
  });

  pi.registerTool({
    name: "web_fetch",
    label: "Web Fetch",
    description:
      "Fetch and read a web page as clean Markdown text. Uses the Jina Reader service (r.jina.ai) which handles " +
      "bot protection, JavaScript rendering, and returns structured Markdown. Use after web_search to read a specific page.",
    promptSnippet: "Fetch a web page as Markdown via Jina Reader",
    parameters: Type.Object({
      url: Type.String({ description: "The URL to fetch" }),
    }),
    async execute(_id, input: any) {
      let url = String(input.url);
      if (!url.startsWith("http")) url = `https://${url}`;
      const jinaUrl = `https://r.jina.ai/${url}`;
      try {
        const res = await fetch(jinaUrl, {
          headers: { "Accept": "text/plain" },
          signal: AbortSignal.timeout(30000),
        });
        if (!res.ok) {
          return { content: [{ type: "text", text: `Jina Reader error ${res.status} for ${url}` }], details: {} };
        }
        const text = await res.text();
        // Truncate very long pages to avoid overflowing context
        const max = 50000;
        const truncated = text.length > max ? text.slice(0, max) + "\n\n[...truncated...]" : text;
        return { content: [{ type: "text", text: truncated }], details: { url, length: text.length } };
      } catch (e: any) {
        return { content: [{ type: "text", text: `Failed to fetch ${url}: ${e.message}` }], details: {} };
      }
    },
  });
}
