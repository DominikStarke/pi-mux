# Setting up web search (Brave)

The `web_search` tool searches the web via the Brave Search API. `web_fetch`
(Jina Reader) needs no key and works out of the box — only `web_search` needs
a credential.

## 1. Get a Brave API key
1. Go to **https://brave.com/search/api/** and create an account (the free
   tier is enough for personal use).
2. Pick a plan / generate an API key in the dashboard
   (https://api-dashboard.search.brave.com/).
3. Copy the key — it looks like a long random string.

## 2. Store the key
Add it to `~/.pi/agent/mux.env` (the pi-mux secrets file, `chmod 600`):
```
BRAVE_API_KEY=your-key-here
```
The extension's secrets loader picks it up at session start.

## 3. Enable the tool for an agent
List it in the agent definition's `tools:`:
```yaml
Name: researcher
tools:
  - message
  - web_search
  - web_fetch
```
`web_fetch` needs no key; `web_search` registers only when `BRAVE_API_KEY` is
present. Pair both — search finds pages, fetch reads them.

## 4. Start the agent
`MUX_AGENT=researcher.yaml pi` — the tool registers at extension load.

> **Note:** tools register at extension load (factory), not per `/reload`.
> After adding `web_search` to a def (or setting the key), start the agent
> fresh (or `/new`) — a plain `/reload` will not surface the new tool.

## Verify
Ask the agent to search for something; `web_search` returns titles, URLs and
snippets, which `web_fetch` can then read in full.
