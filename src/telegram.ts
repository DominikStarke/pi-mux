// Telegram send tool: posts a message to the configured Telegram chat.
// Registered ONLY when TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID are present in
// the environment (graceful degradation, same pattern as web_search — the
// secrets loader (secrets.ts → mux.env) runs BEFORE tool registration, so
// the values are live by the time this factory is called).
// The token must NEVER be logged or returned to the model.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** PURE-ish core: POST to Telegram sendMessage (JSON body). Never throws.
 *  Returns the parsed Telegram response ({ ok, result:{message_id} } on
 *  success) or { ok:false, error } — the token stays out of any returned
 *  string (only the path is built, never echoed). */
export async function sendTelegramMessage(token: string, chatId: string, text: string): Promise<any> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text }),
      signal: AbortSignal.timeout(10000),
    });
    const data: any = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) {
      return { ok: false, error: `Telegram API error ${res.status}${data?.description ? `: ${data.description}` : ""}` };
    }
    return data;
  } catch (e: any) {
    const msg = String(e?.message || e);
    // Defensive: never let the token leak via error messages (URL host parts).
    const redacted = token ? msg.split(token).join("[redacted]") : msg;
    return { ok: false, error: `Telegram request failed: ${redacted}` };
  }
}

export default function registerTelegramTools(pi: ExtensionAPI, Type?: any): void {
  // LIVE read at registration time (not frozen as module constants) — the
  // mux.env loader may have populated them after import. Same lesson as
  // BRAVE_API_KEY in tools/web.ts.
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  // Debug: log why the gate fired (token/chatId presence) — remove after debug
  try { require("node:fs").appendFileSync("/tmp/mux-telegram-debug.log",
    JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, token: !!token, chatId: !!chatId, tokenLen: (token||"").length }) + "\n"); } catch {}
  if (!token || !chatId) return; // graceful: without config the tool simply does not exist

  pi.registerTool({
    name: "telegram_send",
    label: "Telegram Send",
    description:
      "Send a message to the configured Telegram chat. Requires TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID in mux.env.",
    promptSnippet: "Send a message to the configured Telegram chat",
    parameters: Type?.Object({
      text: Type.String({ description: "The message text to send" }),
    }),
    async execute(_id, input: any) {
      const text = String(input?.text ?? "");
      const result = await sendTelegramMessage(token, chatId, text);
      if (!result?.ok) {
        // error never contains the token (sendTelegramMessage guarantees that)
        return { content: [{ type: "text", text: `Telegram send failed: ${result?.error || "unknown error"}` }], details: {} };
      }
      return {
        content: [{ type: "text", text: "Telegram message sent." }],
        details: { ok: true, message_id: result?.result?.message_id ?? null },
      };
    },
  });
}