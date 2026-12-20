/**
 * pi-mux telegram — Auto-Pairing als aufklappbare Chat-Nachricht (ersetzt das
 * truncated Widget: pi-1.10 schneidet Widget-Arrays bei 10 Zeilen ab; Chat-
 * Messages/Renderer werden NICHT gesliced).
 *
 * Trennung:
 *  - Modell-Content: kurzer Hinweis OHNE Token/QR (details gehen nicht in den
 *    LLM-Kontext, content schon).
 *  - details/UI: Link, Ablaufzeit, volle QR-Zeilen, Token (Dedup-Schlüssel).
 *  - triggerTurn:false — die Nachricht startet KEINEN Turn.
 *
 * Dedup pro pi-Session über sessionManager-Einträge: /reload (gleiche Session)
 * findet den Eintrag mit demselben Token → keine Duplikate; /new (neue Session)
 * zeigt einen vorhandenen gültigen Token erneut an. Pending/confirmed erzeugen
 * KEINE Nachricht (kein doppeltes QR); die manuelle Tool-Anzeige bleibt
 * unverändert.
 */
import type { WidgetState } from "./autopair.ts";

export const PAIRING_CHAT_TYPE = "mux-telegram-pairing";

export type PairingChatDetails = {
  link?: string;
  token?: string;
  expiresAt?: number;
  qr?: string;
  qrError?: string;
  isTokenOnly?: boolean;
};

/** Kurzer Modell-Content: kein Token, kein QR. */
export function pairingChatContent(): string {
  return "Telegram pairing ready — open this chat message for link/QR (expires soon; confirm with telegram_pairing_confirm).";
}

function extractToken(link: string): string | undefined {
  const m = /\?start=([0-9a-f]+)$/.exec(link);
  return m ? m[1] : undefined;
}

/** Nachricht aus dem Auto-Pairing-Zustand bauen; null = keine Anzeige
 *  (pending/confirmed/hidden → kein doppeltes QR). */
export function buildPairingChatMessage(state: WidgetState): {
  customType: string;
  content: string;
  display: true;
  details: PairingChatDetails;
} | null {
  if (state.kind === "link" && state.link) {
    return {
      customType: PAIRING_CHAT_TYPE,
      content: pairingChatContent(),
      display: true,
      details: { link: state.link, token: extractToken(state.link), expiresAt: state.expiresAt, qr: state.qr, qrError: state.qrError },
    };
  }
  if (state.kind === "token-only" && state.token) {
    return {
      customType: PAIRING_CHAT_TYPE,
      content: pairingChatContent(),
      display: true,
      details: { token: state.token, expiresAt: state.expiresAt, isTokenOnly: true },
    };
  }
  return null;
}

/** Dedup: wurde dieser Token in der (aktuellen) Session schon angezeigt?
 *  Läuft über CustomMessageEntry-Einträge (customType + details.token). */
export function pairingAlreadyShown(entries: unknown[] | undefined, token: string | undefined): boolean {
  if (!token) return false;
  return (entries ?? []).some((e: any) =>
    e?.customType === PAIRING_CHAT_TYPE
    && ((e?.details?.token ?? e?.data?.token) === token));
}

/** Render-Daten für den Renderer (pure, testbar): collapsed = Link + aufgelöster
 *  Tastaturhinweis (Pi nutzt globale app.tools.expand, Default Ctrl+O — kein
 *  Klick/Enter), expanded = volle QR-Zeilen (KEIN 10-Zeilen-Limit im Chat).
 *  expandHint wird vom Aufrufer via opts.keyHint("app.tools.expand", …) aufgelöst
 *  (respektiert User-Keybindings); Default für Tests/Fallback. */
export function pairingChatRenderData(message: any, expanded?: boolean, expandHint = "Ctrl+O to show QR/link"): { headline: string; lines: string[] } {
  const d = (message?.details ?? {}) as PairingChatDetails;
  if (!expanded) {
    const lines: string[] = [];
    if (d.isTokenOnly) lines.push(`Token: ${d.token ?? "?"}`);
    else if (d.link) lines.push(`Link: ${d.link}`);
    lines.push(expandHint);
    return { headline: "✉ Telegram pairing", lines };
  }
  const lines: string[] = [];
  if (d.isTokenOnly) {
    lines.push(`Token: ${d.token ?? "?"}`, `gültig bis ${new Date(d.expiresAt ?? 0).toISOString()}`);
    lines.push("getMe nicht erreichbar — Link manuell bauen: https://t.me/<bot-username>?start=<token>");
    return { headline: "✉ Telegram pairing", lines };
  }
  if (d.link) lines.push(`Link: ${d.link}`);
  if (d.expiresAt) lines.push(`gültig bis ${new Date(d.expiresAt).toISOString()}`);
  if (d.qr) lines.push(...d.qr.split("\n").filter(Boolean));
  else lines.push(`QR nicht verfügbar (${d.qrError ?? "qrencode fehlt"}) — bitte den Textlink verwenden.`);
  lines.push("Chat öffnen/scannen, dann telegram_pairing_confirm(<chat_id>) ausführen.");
  return { headline: "✉ Telegram pairing", lines };
}
