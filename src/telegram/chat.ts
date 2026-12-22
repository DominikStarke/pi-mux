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

// ─── Workspace-Gruppen: Start-Group-Onboarding als Chat-Nachricht ─────────────
// Selbes Muster wie das private Auto-Pairing: Modell-Content ist tokenfrei,
// Link/QR/Token liegen in `details` (gehen nicht in den LLM-Kontext),
// triggerTurn:false. confirmed/hidden ⇒ keine Nachricht (kein doppeltes QR).

import type { GroupOnboardingState } from "./group.ts";

export const GROUP_CHAT_TYPE = "mux-telegram-startgroup";

export type GroupChatDetails = {
  link?: string;
  token?: string;
  expiresAt?: number;
  qr?: string;
  qrError?: string;
  isTokenOnly?: boolean;
  pending?: boolean;
  chatId?: string;
};

export type GroupChatMessage = {
  customType: string;
  content: string;
  display: true;
  details: GroupChatDetails;
};

/** Kurzer Modell-Content — weder Token noch QR. */
export function groupChatContent(): string {
  return "Telegram group onboarding ready — open this chat message for link/QR (short-lived; confirm with telegram_group_confirm).";
}
/** Pending: die Gruppe hat schon vorgeschlagen — hier wird nur bestätigt. */
export function groupPendingContent(): string {
  return "Telegram group proposal received — the group opened the start link; confirm with telegram_group_confirm.";
}

function extractStartToken(link: string): string | undefined {
  const m = /\?startgroup=([0-9a-f]+)/.exec(link);
  return m ? m[1] : undefined;
}

/** Nachricht aus dem Onboarding-Zustand; null = keine Anzeige. */
export function buildGroupChatMessage(state: GroupOnboardingState): GroupChatMessage | null {
  if (state.kind === "link" && state.link) {
    return {
      customType: GROUP_CHAT_TYPE,
      content: groupChatContent(),
      display: true,
      details: { link: state.link, token: extractStartToken(state.link), expiresAt: state.expiresAt, qr: state.qr, qrError: state.qrError },
    };
  }
  if (state.kind === "token-only" && state.token) {
    return {
      customType: GROUP_CHAT_TYPE,
      content: groupChatContent(),
      display: true,
      details: { token: state.token, expiresAt: state.expiresAt, isTokenOnly: true },
    };
  }
  if (state.kind === "pending") {
    return {
      customType: GROUP_CHAT_TYPE,
      content: groupPendingContent(),
      display: true,
      details: { pending: true, chatId: state.chatId },
    };
  }
  return null; // confirmed/hidden
}

/** Render-Daten (pure): collapsed = Link + Expand-Hinweis, expanded = QR + Schritte. */
export function groupChatRenderData(message: any, expanded?: boolean, expandHint = "Ctrl+O to show QR/link"): { headline: string; lines: string[] } {
  const d = (message?.details ?? {}) as GroupChatDetails;
  const headline = "✉ Telegram group";
  if (d.pending) {
    return {
      headline,
      lines: expanded
        ? ["Warte auf Bestätigung — die Gruppe hat den Start-Link geöffnet.", d.chatId ? `Bestätigen mit: telegram_group_confirm("${d.chatId}")` : "Bestätigen mit telegram_group_confirm."].filter(Boolean)
        : [expandHint],
    };
  }
  if (!expanded) {
    const lines: string[] = [];
    if (d.isTokenOnly) lines.push(`Token: ${d.token ?? "?"}`);
    else if (d.link) lines.push(`Link: ${d.link}`);
    lines.push(expandHint);
    return { headline, lines };
  }
  const lines: string[] = [];
  if (d.isTokenOnly) {
    lines.push(`Token: ${d.token ?? "?"}`, `gültig bis ${new Date(d.expiresAt ?? 0).toISOString()}`);
    lines.push("getMe nicht erreichbar — Link manuell bauen: https://t.me/<bot-username>?startgroup=<token>&admin=invite_users+delete_messages");
    return { headline, lines };
  }
  if (d.link) lines.push(`Link: ${d.link}`);
  if (d.expiresAt) lines.push(`gültig bis ${new Date(d.expiresAt).toISOString()}`);
  if (d.qr) lines.push(...d.qr.split("\n").filter(Boolean));
  else lines.push(`QR nicht verfügbar (${d.qrError ?? "qrencode fehlt"}) — bitte den Textlink verwenden.`);
  lines.push("1) Link öffnen / QR scannen");
  lines.push("2) die vorhandene private Gruppe auswählen");
  lines.push("3) den Bot in dieser Gruppe als Mitglied hinzufügen (Admin-Rechte nicht nötig)");
  lines.push("4) danach telegram_group_confirm(<chat_id>) ausführen");
  return { headline, lines };
}
