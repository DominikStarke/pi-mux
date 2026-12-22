// Telegram tools: telegram_send (bestehend, erweitert) + invite-link + pairing.
// Registered when TELEGRAM_BOT_TOKEN is present (graceful, same pattern as
// web_search — the secrets loader runs BEFORE tool registration). First-chat
// limitation fixed: pairing tools register with the token ALONE; send/invite
// report a configuration error at call time when no target chat is configured
// (instead of the whole toolset vanishing at registration).
// The token must NEVER be logged or returned to the model.
// Shared IO (allowlist/replies/pairing) lives in src/telegram/shared.ts — the
// SAME module the poller process uses (one implementation, one file format).
// Bot-API helper (tgApi/getMe) lives in src/telegram/api.ts (reused, no dup).
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  redactSecret, isChatAllowed,
  recordReply, resolveReply, createPairing, confirmPairing,
} from "../telegram/shared.ts";
import { generatePairingQr } from "../telegram/qr.ts";
import { tgApi } from "../telegram/api.ts";
import { workspaceSpace } from "../telegram/autopair.ts";
import { readGroupBinding, confirmGroupBinding, unbindGroup, disabledChatReason } from "../telegram/group.ts";
import { resolveChat } from "../telegram/registry.ts";
import { computeSpaceId } from "../message/session.ts";

/** PURE-ish core: POST to Telegram sendMessage (JSON body). Never throws.
 *  Returns the parsed Telegram response ({ ok, result:{message_id} } on
 *  success) or { ok:false, error } — the token stays out of any returned
 *  string (only the path is built, never echoed). */
export async function sendTelegramMessage(
  token: string,
  chatId: string,
  text: string,
  opts?: { reply_to_message_id?: string | number },
): Promise<any> {
  try {
    const body: any = { chat_id: chatId, text };
    // Optional-Feld NUR wenn gesetzt — die Call-Form {chat_id, text} bleibt
    // identisch (Bestands-Tests prüfen exakt diesen Body). reply_to_message_id
    // wird als JSON-NUMBER (sicherer Integer) gesendet, nie als String.
    if (opts?.reply_to_message_id != null) {
      const n = Number(opts.reply_to_message_id);
      if (Number.isSafeInteger(n)) body.reply_to_message_id = n;
    }
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    const data: any = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) {
      return { ok: false, error: redactSecret(token, `Telegram API error ${res.status}${data?.description ? `: ${data.description}` : ""}`) };
    }
    return data;
  } catch (e: any) {
    const msg = String(e?.message || e);
    // Defensive: never let the token leak via error messages (URL host parts).
    return { ok: false, error: redactSecret(token, `Telegram request failed: ${msg}`) };
  }
}


/**
 * Review D13: ein Ziel (explizit ODER Default) muss gegen die Registry-Claims
 * passen. Ein Claim eines anderen Workspaces, ein ambivalenter oder ein
 * deaktivierter Chat ⇒ deny — sonst könnte ein Nicht-Owner über die Env
 * weiterhin in den geteilten globalen Chat senden.
 */
function claimDenial(cwdDir: string, chatId: string, failClosedOnUnknown = false): string | null {
  // Offboarding-Sperre ZUERST (vor Owner-/Allowlist-Prüfung): ein disabled-Tombstone
  // verbietet den Chat auch dann, wenn die Registry gerade geleert ist und der
  // alte Chat noch in TELEGRAM_CHAT_ID/TELEGRAM_ALLOWED_CHATS steht — für den
  // Default UND die explizite chat_id gleichermaßen.
  const tomb = disabledChatReason(cwdDir, chatId);
  if (tomb) return `chat ${chatId} is disabled for this workspace (${tomb}) — a deleted binding is NOT the offboarding lock; re-enable only by removing the entry from .mux/telegram-disabled-chats.json`;
  const r = resolveChat(chatId);
  if (r.ok) {
    if (r.space !== computeSpaceId(cwdDir)) return `chat ${chatId} belongs to another workspace (owner ${r.space})`;
    return null;
  }
  if (r.reason === "ambiguous") return `chat ${chatId} is claimed by several workspaces (denied)`;
  if (r.reason === "disabled") return `chat ${chatId} is disabled for this workspace (${r.claim?.disabledReason ?? "superseded"}) — see .mux/telegram-disabled-chats.json`;
  // Review-Punkt 3: der LEGACY-DEFAULT ist fail-closed, wenn kein Workspace den
  // Chat geclaimt hat — sonst könnte ein Nicht-Owner via TELEGRAM_CHAT_ID weiter
  // in den geteilten globalen Chat senden. Explizit allowlistete Chats bleiben
  //(unverändert) über die Allowlist-Regel unterscheidbar.
  if (failClosedOnUnknown) return `chat ${chatId} is not claimed by any workspace (fail-closed default) — bind a group (telegram_group_confirm) or claim the chat explicitly`;
  return null;
}

/** Generic Telegram-Bot-API-POST (invite-link/getMe): siehe src/telegram/api.ts
 *  (eine Implementierung, geteilt — keine Duplikate). */

export default function registerTelegramTools(pi: ExtensionAPI, Type?: any): void {
  // LIVE read at registration time (not frozen as module constants) — the
  // mux.env loader may have populated them after import. Same lesson as
  // BRAVE_API_KEY in tools/web.ts.
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return; // graceful: ohne Token existieren die Tools nicht

  // TypeStub-tolerant: Bestands-Tests registrieren mit {Object, String} —
  // optionale Felder fallen dann auf plain zurück statt zu crashen.
  const opt = (s: any) => (Type?.Optional ? Type.Optional(s) : s);
  const cwd = () => process.cwd();

  pi.registerTool({
    name: "telegram_send",
    label: "Telegram Send",
    description:
      "Send a message to the configured Telegram chat (or an allowlisted chat_id). " +
      "reply_to_message_id requires an explicit allowlisted chat_id (ids are only unique per chat).",
    promptSnippet: "Send a message to the configured Telegram chat",
    parameters: Type?.Object({
      text: Type.String({ description: "The message text to send" }),
      chat_id: opt(Type?.String({ description: "Optional target chat (must be allowlisted)" })),
      reply_to_message_id: opt(Type?.String({ description: "Optional Telegram message id to reply to — requires an explicit allowlisted chat_id (resolves within that chat via the shared reply mapping)" })),
    }),
    async execute(_id, input: any) {
      const text = String(input?.text ?? "");
      // Chat-Auflösung (Review D13):
      //  1. Gruppen-Bindung ⇒ strikt Gruppe (kein anderes Ziel, kein Fallback);
      //  2. sonst explizite chat_id: Claim-Prüfung (fremder Owner/ambivalent/
      //     deaktiviert ⇒ deny) + Allowlist wie bisher;
      //  3. sonst TELEGRAM_CHAT_ID (nur ohne Bindung) — ebenfalls Claim-geprüft.
      let chat: string | null = null;
      const group = readGroupBinding(cwd());
      const explicit = input?.chat_id != null ? String(input.chat_id).trim() : "";
      const replyTo = input?.reply_to_message_id != null ? String(input.reply_to_message_id).trim() : "";
      if (group) {
        // Auch der Gruppen-Chat selbst muss zum Claim passen: wird er von einem
        // anderen Workspace geclaimt oder als ambivalent markiert, ist Senden deny
        // (kein Claim ⇒ die Bindung bleibt massgeblich).
        const groupDenial = claimDenial(cwd(), group.chatId);
        if (groupDenial) return { content: [{ type: "text", text: `Telegram send failed: ${groupDenial}.` }], details: {} };
        if (explicit && explicit !== group.chatId) {
          return { content: [{ type: "text", text: `Telegram send failed: this workspace is bound to group ${group.chatId} — after a group confirmation only that group is used.` }], details: {} };
        }
        // Die Gruppen-Bindung macht das Chat-Ziel eindeutig — reply_to ist hier
        // daher erlaubt (die Chat-Scope-Prüfung unten löst im Gruppenchat auf).
        chat = group.chatId;
      } else if (explicit) {
        const denial = claimDenial(cwd(), explicit);
        if (denial) return { content: [{ type: "text", text: `Telegram send failed: ${denial}.` }], details: {} };
        if (!isChatAllowed(cwd(), explicit)) {
          return { content: [{ type: "text", text: `Telegram send failed: chat ${explicit} is not allowlisted (TELEGRAM_ALLOWED_CHATS/TELEGRAM_CHAT_ID/confirmed pairing).` }], details: {} };
        }
        chat = explicit;
      } else if (replyTo) {
        return { content: [{ type: "text", text: "Telegram send failed: reply_to_message_id requires an explicit allowlisted chat_id (message ids are only unique per chat)." }], details: {} };
      } else {
        const def = process.env.TELEGRAM_CHAT_ID || null;
        if (def) {
          // Group-Mode ist Default ⇒ der Legacy-Default muss geclaimt sein.
          const groupMode = String(process.env.TELEGRAM_GROUP_MODE ?? "1") !== "0";
          const denial = claimDenial(cwd(), def, groupMode);
          if (denial) return { content: [{ type: "text", text: `Telegram send failed: ${denial}.` }], details: {} };
        }
        chat = def; // Legacy-Default — nur ohne Gruppen-Bindung.
      }
      if (!chat) {
        return { content: [{ type: "text", text: "Telegram send failed: no target chat configured (TELEGRAM_CHAT_ID or allowlisted chat_id)." }], details: {} };
      }
      // reply_to_message_id als sicherer Integer validieren (Telegram erwartet Zahl).
      let replyNum: number | null = null;
      if (replyTo) {
        replyNum = Number(replyTo);
        if (!Number.isSafeInteger(replyNum)) {
          return { content: [{ type: "text", text: `Telegram send failed: reply_to_message_id must be a safe integer.` }], details: {} };
        }
        if (!resolveReply(cwd(), chat, String(replyNum))) {
          return { content: [{ type: "text", text: `Telegram send failed: unknown reply_to_message_id ${replyNum} in chat ${chat} (mapping expired or never seen).` }], details: {} };
        }
      }
      const result = await sendTelegramMessage(token!, chat, text, replyNum != null ? { reply_to_message_id: replyNum } : undefined);
      if (!result?.ok) {
        // error never contains the token (sendTelegramMessage guarantees that)
        return { content: [{ type: "text", text: `Telegram send failed: ${result?.error || "unknown error"}` }], details: {} };
      }
      const sentId = result?.result?.message_id;
      if (sentId != null) recordReply(cwd(), chat, sentId); // chat-scope Mapping (geteilt mit Poller)
      return {
        content: [{ type: "text", text: "Telegram message sent." }],
        details: { ok: true, message_id: sentId ?? null, chat_id: chat },
      };
    },
  });

  // Invite-Link für einen BESTEHENDEN Chat (Bot muss Admin mit passenden
  // Rechten sein) — nur auf Zuruf (kein automatisches Erzeugen).
  pi.registerTool({
    name: "telegram_invite_link",
    label: "Telegram Invite Link",
    description:
      "Create/export an invite link for an existing allowlisted Telegram chat " +
      "(the bot must be admin there). On demand only.",
    promptSnippet: "Create an invite link for an existing Telegram chat",
    parameters: Type?.Object({
      chat_id: opt(Type?.String({ description: "Optional existing chat (default: TELEGRAM_CHAT_ID); must be allowlisted" })),
    }),
    async execute(_id, input: any) {
      let chat: string | null = null;
      const explicit = input?.chat_id != null ? String(input.chat_id).trim() : "";
      const group = readGroupBinding(cwd());
      if (group) {
        const groupDenial = claimDenial(cwd(), group.chatId);
        if (groupDenial) return { content: [{ type: "text", text: `Invite link failed: ${groupDenial}.` }], details: {} };
      }
      if (explicit) {
        if (group && explicit !== group.chatId) {
          return { content: [{ type: "text", text: `Invite link failed: this workspace is bound to group ${group.chatId} — only that group is used after a group confirmation.` }], details: {} };
        }
        const denial = claimDenial(cwd(), explicit);
        if (denial) return { content: [{ type: "text", text: `Invite link failed: ${denial}.` }], details: {} };
        if ((!group || explicit !== group.chatId) && !isChatAllowed(cwd(), explicit)) {
          return { content: [{ type: "text", text: `Invite link failed: chat ${explicit} is not allowlisted.` }], details: {} };
        }
        chat = explicit;
      } else {
        const def = process.env.TELEGRAM_CHAT_ID || null;
        if (def && !group) {
          const groupMode = String(process.env.TELEGRAM_GROUP_MODE ?? "1") !== "0";
          const denial = claimDenial(cwd(), def, groupMode);
          if (denial) return { content: [{ type: "text", text: `Invite link failed: ${denial}.` }], details: {} };
        }
        chat = group?.chatId || def || null; // Gruppe vor globalem Default
      }
      if (!chat) return { content: [{ type: "text", text: "Invite link failed: no target chat configured (TELEGRAM_CHAT_ID or allowlisted chat_id)." }], details: {} };
      const result = await tgApi(token!, "createChatInviteLink", { chat_id: chat });
      if (!result?.ok) {
        return { content: [{ type: "text", text: `Invite link failed: ${result?.error || "unknown error"} (bot must be admin with invite rights).` }], details: {} };
      }
      return {
        content: [{ type: "text", text: `Invite link for chat ${chat}: ${result?.result?.invite_link ?? "?"}` }],
        details: { ok: true, invite_link: result?.result?.invite_link ?? null },
      };
    },
  });

  // Pairing: zufälliges kurzlebiges Token; der Poller macht NUR bei gültigem
  // Token die Ausnahme vor der Allowlist (Proposal). Confirm bleibt Pflicht.
  pi.registerTool({
    name: "telegram_pairing_start",
    label: "Telegram Pairing Start",
    description:
      "Create a short-lived pairing token and a deep link (t.me/<bot>?start=<token>). " +
      "When the user opens it and starts the bot, the poller proposes the chat; confirm with telegram_pairing_confirm.",
    promptSnippet: "Start Telegram chat pairing (deep link)",
    parameters: Type?.Object({}),
    async execute(_id, _input: any) {
      const { token: pt, expiresAt } = createPairing(cwd());
      const me = await tgApi(token!, "getMe");
      const username = me?.ok ? String(me?.result?.username ?? "") : "";
      const link = username ? `https://t.me/${username}?start=${pt}` : null;
      if (!link) {
        // getMe-Fehler: wie bisher manuellen Link/Token ausgeben, kein QR.
        return {
          content: [{
            type: "text",
            text: `Pairing token: ${pt} (gültig bis ${new Date(expiresAt).toISOString()}) — getMe nicht erreichbar, Link manuell bauen: https://t.me/<bot-username>?start=${pt}`,
          }],
          details: { ok: true, expires_at: expiresAt, qr_available: false },
        };
      }
      // QR ist OPTIONAL: lokales qrencode (stdin, kein Shell/Netzwerk). Fehlt es
      // oder schlägt es fehl → Textlink + klare Fallback-Notice; wirft nie.
      const qr = await generatePairingQr(link);
      const qrBlock = qr.ok && qr.qr
        ? `\n\nQR (derselbe Link — enthält den geheimen Token):\n${qr.qr}`
        : `\n\nQR nicht verfügbar (${qr.error || "qrencode fehlt/fehlgeschlagen"}) — bitte den Textlink oben verwenden.`;
      return {
        content: [{
          type: "text",
          text: `Pairing link (gültig bis ${new Date(expiresAt).toISOString()}): ${link}${qrBlock} — nach dem Bot-Start den Chat mit telegram_pairing_confirm bestätigen.`,
        }],
        details: { ok: true, expires_at: expiresAt, qr_available: !!(qr.ok && qr.qr) },
      };
    },
  });

  pi.registerTool({
    name: "telegram_group_confirm",
    label: "Telegram Group Confirm",
    description:
      "Confirm the Telegram group that opened the workspace startgroup link (mandatory). " +
      "Checks the pending proposal, the chat id, this workspace's space and that the bot IS A MEMBER of the group " +
      "(admin rights are NOT required), then binds the group — " +
      "the legacy global chat of this workspace is disabled afterwards (inbound and outbound). " +
      "Receiving every message additionally needs Telegram privacy mode off (or the bot as admin) — separate setting.",
    promptSnippet: "Confirm a Telegram group for this workspace (binds the group)",
    parameters: Type?.Object({
      chat_id: Type.String({ description: "The group chat id from the group proposal" }),
    }),
    async execute(_id, input: any) {
      const res = await confirmGroupBinding(cwd(), input?.chat_id, { token });
      return res.ok
        ? { content: [{ type: "text", text: `Group ${String(input.chat_id)} bound to this workspace — messages and replies go to that group only.` }], details: { ok: true, chat_id: String(input.chat_id) } }
        : { content: [{ type: "text", text: `Group confirm failed: ${res.error}.` }], details: {} };
    },
  });

  pi.registerTool({
    name: "telegram_group_unbind",
    label: "Telegram Group Unbind",
    description:
      "Remove this workspace's Telegram group binding. Afterwards the workspace is back in group " +
      "onboarding (the start-group link/QR reappears on /new and /reload) and the legacy global chat " +
      "stays DISABLED — there is no silent fallback. The group chat claim is disabled (not deleted) " +
      "so no other workspace can take it over. Optional chat_id for safety.",
    promptSnippet: "Unbind this workspace's Telegram group (returns it to onboarding, no legacy fallback)",
    parameters: Type?.Object({
      chat_id: opt(Type?.String({ description: "Optional: the group chat id that should be unbound (safety check against unbinding the wrong workspace binding)" })),
    }),
    async execute(_id, input: any) {
      const res = unbindGroup(cwd(), { chat_id: input?.chat_id });
      if (!res.ok) return { content: [{ type: "text", text: `Group unbind failed: ${res.error}.` }], details: {} };
      return {
        content: [{
          type: "text",
          text: `Group ${res.chatId} unbound — this workspace is back in group onboarding; the legacy chat stays disabled (no fallback).` +
                (res.note ? ` Note: ${res.note}` : ""),
        }],
        details: { ok: true, chat_id: res.chatId },
      };
    },
  });

  pi.registerTool({
    name: "telegram_pairing_confirm",
    label: "Telegram Pairing Confirm",
    description: "Allowlist a Telegram chat that was proposed via pairing (confirm is mandatory).",
    promptSnippet: "Confirm a Telegram pairing proposal (allowlist the chat)",
    parameters: Type?.Object({
      chat_id: Type.String({ description: "The chat id from the pairing proposal" }),
    }),
    async execute(_id, input: any) {
      // Confirm nur über den Pairing-Flow: pending-Entry muss passen; sonst Ablehnung.
      // Erfolg schreibt zusätzlich den Workspace-Pairing-Status (space-Bindung).
      const r = confirmPairing(cwd(), input?.chat_id, workspaceSpace(cwd()));
      return r.ok
        ? { content: [{ type: "text", text: `Chat ${String(input.chat_id)} allowlisted.` }], details: { ok: true } }
        : { content: [{ type: "text", text: `Pairing confirm failed: ${r.error}.` }], details: {} };
    },
  });
}
