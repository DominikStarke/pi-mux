/**
 * pi-mux telegram — auto pairing as an expandable chat message (replaces the
 * truncated widget: pi 1.10 cuts widget arrays at 10 lines; chat messages and
 * renderers are NOT sliced).
 *
 * Separation:
 *  - model content: a short hint WITHOUT token/QR (details never reach the LLM
 *    context, content does).
 *  - details/UI: link, expiry, full QR lines, token (dedup key).
 *  - triggerTurn:false — the message starts NO turn.
 *
 * Dedup per pi session via sessionManager entries: /reload (same session) finds
 * the entry with the same token → no duplicates; /new (new session) shows an
 * existing valid token again. Pending/confirmed produce NO message (no second
 * QR); the manual tool output stays unchanged.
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

/** Short model content: no token, no QR. */
export function pairingChatContent(): string {
  return "Telegram pairing ready — open this chat message for link/QR (expires soon; confirm with telegram_pairing_confirm).";
}

function extractToken(link: string): string | undefined {
  const m = /\?start=([0-9a-f]+)$/.exec(link);
  return m ? m[1] : undefined;
}

/** Build the message from the auto-pairing state; null = show nothing
 *  (pending/confirmed/hidden → no second QR). */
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

/** Render data for the renderer (pure, testable): collapsed = link + resolved
 *  key hint (pi uses the global app.tools.expand, default Ctrl+O — no
 *  click/enter), expanded = full QR lines (NO 10-line limit in chat).
 *  expandHint is resolved by the caller via opts.keyHint("app.tools.expand", …)
 *  (respects the user's keybinding); default for tests/fallback. */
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
    lines.push(`Token: ${d.token ?? "?"}`, `valid until ${new Date(d.expiresAt ?? 0).toISOString()}`);
    lines.push("getMe unreachable — build the link manually: https://t.me/<bot-username>?start=<token>");
    return { headline: "✉ Telegram pairing", lines };
  }
  if (d.link) lines.push(`Link: ${d.link}`);
  if (d.expiresAt) lines.push(`valid until ${new Date(d.expiresAt).toISOString()}`);
  if (d.qr) lines.push(...d.qr.split("\n").filter(Boolean));
  else lines.push(`QR unavailable (${d.qrError ?? "qrencode missing"}) — please use the text link.`);
  lines.push("Open/scan the chat, then run telegram_pairing_confirm(<chat_id>).");
  return { headline: "✉ Telegram pairing", lines };
}

// ─── Workspace groups: start-group onboarding as a chat message ───────────────
// Same pattern as the private auto pairing: token-free model content, link/QR/
// token live in `details` (never in the LLM context), triggerTurn:false.
// confirmed/hidden ⇒ no message (no second QR).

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

/** Short model content — neither token nor QR. */
export function groupChatContent(): string {
  return "Telegram group onboarding ready — open this chat message for link/QR (short-lived; confirm with telegram_group_confirm).";
}
/** Pending: the group already proposed — only confirmation is left. */
export function groupPendingContent(): string {
  return "Telegram group proposal received — the group opened the start link; confirm with telegram_group_confirm.";
}

function extractStartToken(link: string): string | undefined {
  const m = /\?startgroup=([0-9a-f]+)/.exec(link);
  return m ? m[1] : undefined;
}

/** Build the message from the onboarding state; null = show nothing. */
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

/** Render data (pure): collapsed = link + expand hint, expanded = QR + steps. */
export function groupChatRenderData(message: any, expanded?: boolean, expandHint = "Ctrl+O to show QR/link"): { headline: string; lines: string[] } {
  const d = (message?.details ?? {}) as GroupChatDetails;
  const headline = "✉ Telegram group";
  if (d.pending) {
    return {
      headline,
      lines: expanded
        ? ["Waiting for confirmation — the group opened the start link.", d.chatId ? `Confirm with: telegram_group_confirm("${d.chatId}")` : "Confirm with telegram_group_confirm."].filter(Boolean)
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
    lines.push(`Token: ${d.token ?? "?"}`, `valid until ${new Date(d.expiresAt ?? 0).toISOString()}`);
    lines.push("getMe unreachable — build the link manually: https://t.me/<bot-username>?startgroup=<token>&admin=invite_users+delete_messages");
    return { headline, lines };
  }
  if (d.link) lines.push(`Link: ${d.link}`);
  if (d.expiresAt) lines.push(`valid until ${new Date(d.expiresAt).toISOString()}`);
  if (d.qr) lines.push(...d.qr.split("\n").filter(Boolean));
  else lines.push(`QR unavailable (${d.qrError ?? "qrencode missing"}) — please use the text link.`);
  lines.push("1) Open the link / scan the QR");
  lines.push("2) Pick the existing private group");
  lines.push("3) Add the bot to that group as a member (admin rights not needed)");
  lines.push("4) Then run telegram_group_confirm(<chat_id>)");
  return { headline, lines };
}
