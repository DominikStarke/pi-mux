# pi-mux demo

A self-contained messaging demo: an **orchestrator** chats with two workers
(`agent-a`, `agent-b`) and then sends a **Telegram** summary. Tools are limited
to `message` (+ `telegram_send` for the orchestrator) — no shell.

## Run it

From this `demo/` folder (so the agents resolve `.mux/agents/` and share one
project space), open three terminals:

```bash
# terminal 1 — the orchestrator (drives the demo)
cd demo && MUX_AGENT=orchestrator.yaml pi

# terminal 2
cd demo && MUX_AGENT=agent-a.yaml pi

# terminal 3
cd demo && MUX_AGENT=agent-b.yaml pi
```

The orchestrator's prompt makes it: greet `agent-a` with a question → wait for
the reply → ask `agent-b` the same → then `telegram_send` a one-line summary.
You should see the exchange in the worker panes and the summary arrive on
Telegram.

> Requires `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID` in `~/.pi/agent/mux.env`
> for the final Telegram message (see [../docs/telegram-setup.md](../docs/telegram-setup.md)).
