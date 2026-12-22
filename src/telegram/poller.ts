/**
 * pi-mux telegram poller — POLL CORE: one getUpdates pass
 * (pollTelegramUpdates), offset semantics and the ingress POST. deliberately
 * small;
 * Ownership/Locks/Standalone-start liegen in runtime.ts (importiert diesen Core).
 *
 * Laufzeit-Semantik:
 *  - offset = "next update_id to deliver" (uid+1 after processing);
 *    Dedup-Guard: update_id < nextOffset ⇒ skip. getUpdates?offset=nextOffset.
 *  - pairing: the token is consumed only AFTER a successful ingress (retry-safe).
 *
 * Runnable directly (core only, without runtime): `node src/telegram/poller.ts`
 * starts without a main loop — use runtime.ts for continuous operation.
 */
import * as fs from "node:fs";
import * as path from "node:path";
// Import existing functions (no mirrors — otherwise symlinks/realpath diverge).
// Import only, no file changes.
import { computeSpaceId } from "../message/session.ts";
import {
  redactSecret, isChatAllowed,
  recordReply, peekPairing, consumePairing, markPairingProposed, inboundFrameText,
} from "./shared.ts";

// ─── Offset ("next update_id to deliver") ────────────────────────────────────

function offsetFile(cwd: string): string {
  return path.join(cwd, ".mux", "telegram-offset.json");
}
function readNextOffset(cwd: string): number {
  try {
    const n = JSON.parse(fs.readFileSync(offsetFile(cwd), "utf8"))?.offset;
    return Number.isFinite(n) && n >= 0 ? Number(n) : 0;
  } catch { return 0; }
}
function writeNextOffset(cwd: string, nextOffset: number): void {
  const file = offsetFile(cwd);
  const tmp = `${file}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify({ offset: nextOffset }, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

// ─── Kern: EIN Poll-Durchlauf (fetch-inkubar testbar) ────────────────────────

export type PollResult = {
  ok: boolean;
  processed: number;   // processed updates (delivery or deliberate policy skips)
  delivered: number;   // frames handed to ingress
  skipped: number;     // dedup/invalid/not allowed
  error?: string;      // Token-redigiert
  nextOffset: number;  // persistierter Stand NACH diesem Durchlauf
};

/**
 * Ein getUpdates-Durchlauf. Reihenfolge pro Update:
 *  1. Dedup: update_id < nextOffset → skip (Monotonie).
 *  2. Pairing exception (NARROW, before the allowlist): /start <token> from an
 *     unknown chat + a valid entry → proposal frame; the token is consumed only
 *     AFTER a successful ingress (on failure it stays open for the retry).
 *  3. Allowlist: only explicitly configured chats (never "most recent").
 *  4. recordReply (chat_id+message_id) + Frame {id: tg-<update_id>, …} ans
 *     ingress. nextOffset (= uid+1) is persisted only after a successful
 *     ingress/policy skip — on ingress failure it stays put (redelivery).
 */
export async function pollTelegramUpdates(opts: {
  cwd: string;
  token: string;
  fetchImpl?: (input: any, init?: any) => Promise<any>;
  serverUrl?: string;
  space?: string;
  routeTo?: string;
  timeoutMs?: number;
  limit?: number;
}): Promise<PollResult> {
  const f = opts.fetchImpl ?? ((globalThis as any).fetch as typeof fetch);
  const serverUrl = opts.serverUrl ?? `http://127.0.0.1:${Number(process.env.MUX_PORT || 9417)}`;
  const space = opts.space ?? computeSpaceId(opts.cwd);
  const routeTo = opts.routeTo || process.env.TELEGRAM_ROUTE_TO || "orchestrator";
  const timeoutMs = opts.timeoutMs ?? 10_000;
  let nextOffset = readNextOffset(opts.cwd);
  const res: PollResult = { ok: true, processed: 0, delivered: 0, skipped: 0, nextOffset };

  let updates: any[] = [];
  try {
    const r = await f(
      `https://api.telegram.org/bot${opts.token}/getUpdates?offset=${nextOffset}&timeout=${Math.round(timeoutMs / 1000)}&limit=${opts.limit ?? 50}`,
      { signal: AbortSignal.timeout(timeoutMs + 5_000) },
    );
    const data: any = await r.json().catch(() => null);
    if (!r.ok || !data?.ok) {
      res.ok = false;
      res.error = redactSecret(opts.token, `getUpdates HTTP ${r.status}${data?.description ? `: ${data.description}` : ""}`);
      return res;
    }
    updates = Array.isArray(data.result) ? data.result : [];
  } catch (e: any) {
    res.ok = false;
    res.error = redactSecret(opts.token, `getUpdates failed: ${String(e?.message || e)}`);
    return res;
  }

  for (const u of updates) {
    const uid = Number(u?.update_id);
    if (!Number.isFinite(uid) || uid < nextOffset) { res.skipped++; continue; } // Dedup
    const kind = u.message ? "message" : u.edited_message ? "edited_message"
      : u.channel_post ? "channel_post" : u.edited_channel_post ? "edited_channel_post" : null;
    const m = u.message || u.edited_message || u.channel_post || u.edited_channel_post;
    const chatId = m?.chat?.id != null ? String(m.chat.id) : null;
    if (!kind || !chatId || !m) {
      res.skipped++;
      nextOffset = uid + 1; writeNextOffset(opts.cwd, nextOffset); res.nextOffset = nextOffset; // deliberate: do not ask again
      continue;
    }

    const text = String(m.text ?? m.caption ?? "");

    // Pairing exception BEFORE the allowlist: a formally valid /start with a
    // peekPairing-valid token is treated as pairing for EVERY chat — even when
    // the chat is already allowlisted. Confirmation stays mandatory
    // (confirmPairing/workspace binding): confirmed chats are not silently
    // re-paired; the proposal uses the same ingress path.
    const sm = /^\/start(?:@\w+)?\s+(\S+)/.exec(text);
    if (sm && peekPairing(opts.cwd, sm[1])) {
      const proposal =
        `[Telegram pairing] Chat ${chatId} wants to pair (the bot was opened with /start <token>). ` +
        `Confirm with telegram_pairing_confirm("${chatId}") — until then the chat stays unchanged.`;
      const ok = await postIngress(f, serverUrl, {
        id: `tg-${uid}`, space, to: routeTo, text: proposal,
        telegram: { chat_id: chatId, message_id: m.message_id ?? null, is_channel_post: kind.includes("channel") },
      });
      if (!ok) {
        // The token stays OPEN (not consumed) → the next pass tries again.
        res.ok = false; res.error = redactSecret(opts.token, "ingress POST failed (pairing)");
        return res;
      }
      consumePairing(opts.cwd, sm[1]); // erst NACH erfolgreichem Ingress
      markPairingProposed(opts.cwd, chatId); // pending entry for confirmPairing
      nextOffset = uid + 1; writeNextOffset(opts.cwd, nextOffset); res.nextOffset = nextOffset;
      res.processed++; res.delivered++;
      continue;
    }

    if (!isChatAllowed(opts.cwd, chatId)) {
      // unknown chat without a valid token → drop (policy as before).
      res.skipped++;
      nextOffset = uid + 1; writeNextOffset(opts.cwd, nextOffset); res.nextOffset = nextOffset;
      continue;
    }

    if (!text.trim()) {
      res.skipped++;
      nextOffset = uid + 1; writeNextOffset(opts.cwd, nextOffset); res.nextOffset = nextOffset;
      continue;
    }

    const sender = m.from
      ? { id: m.from.id, name: String(m.from.username || m.from.first_name || m.from.id) }
      : null;
    recordReply(opts.cwd, chatId, m.message_id); // chat-scoped mapping (shared with the tool)

    const ok = await postIngress(f, serverUrl, {
      id: `tg-${uid}`, space, to: routeTo,
      text: inboundFrameText({ chatId, messageId: m.message_id, sender, isChannelPost: kind.includes("channel"), text }),
      telegram: {
        chat_id: chatId, message_id: m.message_id ?? null, sender,
        is_channel_post: kind.includes("channel"),
        reply_to_message_id: m.reply_to_message_id != null ? String(m.reply_to_message_id) : null,
      },
    });
    if (!ok) {
      // The offset stays at the last success → redelivery with the same id (client dedup).
      res.ok = false; res.error = redactSecret(opts.token, "ingress POST failed");
      return res;
    }
    nextOffset = uid + 1; writeNextOffset(opts.cwd, nextOffset); res.nextOffset = nextOffset;
    res.processed++; res.delivered++;
  }
  return res;
}

async function postIngress(f: (input: any, init?: any) => Promise<any>, serverUrl: string, body: any): Promise<boolean> {
  try {
    const r = await f(`${serverUrl}/ingress/telegram`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ts: new Date().toISOString(), ...body }),
      signal: AbortSignal.timeout(10_000),
    });
    return !!r?.ok;
  } catch { return false; }
}
