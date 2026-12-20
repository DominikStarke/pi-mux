/**
 * pi-mux telegram — Bot-API-Helfer (eine Implementierung, geteilt von Tools,
 * Poller-side Auto-Pairing und Tests). Never throws, Token-Redaction.
 */
import { redactSecret } from "./shared.ts";

/** Generic Telegram-Bot-API-POST; never throws, redacted. */
export async function tgApi(token: string, method: string, payload?: any): Promise<any> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
      signal: AbortSignal.timeout(10000),
    });
    const data: any = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) {
      return { ok: false, error: redactSecret(token, `Telegram API error ${res.status}${data?.description ? `: ${data.description}` : ""}`) };
    }
    return data;
  } catch (e: any) {
    return { ok: false, error: redactSecret(token, `Telegram request failed: ${String(e?.message || e)}`) };
  }
}

/** Bot-Username via getMe (null bei Fehler — Aufrufer fällt auf manuellen Link zurück). */
export async function getBotUsername(token: string): Promise<string | null> {
  const me = await tgApi(token, "getMe");
  return me?.ok ? String(me?.result?.username ?? "") || null : null;
}
