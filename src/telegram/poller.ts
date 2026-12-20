/**
 * pi-mux telegram poller — POLL-CORE: ein getUpdates-Durchlauf
 * (pollTelegramUpdates), offset-Semantik und Ingress-POST. bewusst klein;
 * Ownership/Locks/Standalone-start liegen in runtime.ts (importiert diesen Core).
 *
 * Laufzeit-Semantik:
 *  - Offset = „nächster zu liefernder update_id“ (nach Verarbeitung uid+1);
 *    Dedup-Guard: update_id < nextOffset ⇒ skip. getUpdates?offset=nextOffset.
 *  - Pairing: Token wird ERST nach erfolgreichem Ingress consumiert (Retry-sicher).
 *
 * Lauffähig direkt (nur Core, ohne runtime): `node src/telegram/poller.ts`
 * startet ohne Main-Schleife — für den Dauerbetrieb runtime.ts verwenden.
 */
import * as fs from "node:fs";
import * as path from "node:path";
// Vorhandene Funktionen importieren (keine Mirrors — sonst Divergenz bei
// symlinks/realpath). Nur Import, keine Dateiänderung.
import { computeSpaceId } from "../message/session.ts";
import {
  redactSecret, isChatAllowed,
  recordReply, peekPairing, consumePairing, markPairingProposed, inboundFrameText,
} from "./shared.ts";

// ─── Offset („nächster zu liefernder update_id") ─────────────────────────────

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
  processed: number;   // verarbeitete Updates (Delivery oder bewusste Policy-Skips)
  delivered: number;   // Frames ans Ingress übergeben
  skipped: number;     // Dedup/ungültig/nicht erlaubt
  error?: string;      // Token-redigiert
  nextOffset: number;  // persistierter Stand NACH diesem Durchlauf
};

/**
 * Ein getUpdates-Durchlauf. Reihenfolge pro Update:
 *  1. Dedup: update_id < nextOffset → skip (Monotonie).
 *  2. Pairing-Ausnahme (ENG, vor der Allowlist): /start <token> aus unbekanntem
 *     Chat + gültiges Entry → Proposal-Frame; Token wird ERST nach erfolgreichem
 *     Ingress consumiert (bei Failure bleibt er für den Retry offen).
 *  3. Allowlist: nur explizit konfigurierte Chats (nie „zuletzt aktiv").
 *  4. recordReply (chat_id+message_id) + Frame {id: tg-<update_id>, …} ans
 *     Ingress. nextOffset (= uid+1) wird nur nach erfolgreichem Ingress/policy-Skip
 *     persistiert — bei Ingress-Failure bleibt der Stand stehen (Redelivery).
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
      nextOffset = uid + 1; writeNextOffset(opts.cwd, nextOffset); res.nextOffset = nextOffset; // bewusst: nicht erneut fragen
      continue;
    }

    const text = String(m.text ?? m.caption ?? "");

    // Pairing-Ausnahme VOR der Allowlist: ein formal gültiger /start mit
    // peekPairing-gültigem Token wird für JEDEN Chat als Pairing behandelt —
    // auch wenn der Chat schon allowlistet ist. Bestätigung bleibt Pflicht
    // (confirmPairing/Workspace-Bindung): confirmed Chats werden nicht still
    // umgepairt; Proposal läuft über den selben Ingress-Pfad.
    const sm = /^\/start(?:@\w+)?\s+(\S+)/.exec(text);
    if (sm && peekPairing(opts.cwd, sm[1])) {
      const proposal =
        `[Telegram pairing] Chat ${chatId} möchte pairen (Bot wurde mit /start <token> geöffnet). ` +
        `Mit telegram_pairing_confirm("${chatId}") bestätigen — bis dahin bleibt der Chat unverändert.`;
      const ok = await postIngress(f, serverUrl, {
        id: `tg-${uid}`, space, to: routeTo, text: proposal,
        telegram: { chat_id: chatId, message_id: m.message_id ?? null, is_channel_post: kind.includes("channel") },
      });
      if (!ok) {
        // Token bleibt OFFEN (nicht consumiert) → nächster Durchlauf probiert erneut.
        res.ok = false; res.error = redactSecret(opts.token, "ingress POST failed (pairing)");
        return res;
      }
      consumePairing(opts.cwd, sm[1]); // erst NACH erfolgreichem Ingress
      markPairingProposed(opts.cwd, chatId); // pending-Eintrag für confirmPairing
      nextOffset = uid + 1; writeNextOffset(opts.cwd, nextOffset); res.nextOffset = nextOffset;
      res.processed++; res.delivered++;
      continue;
    }

    if (!isChatAllowed(opts.cwd, chatId)) {
      // unbekannter Chat ohne gültiges Token → verwerfen (Policy wie bisher).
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
    recordReply(opts.cwd, chatId, m.message_id); // chat-scope Mapping (geteilt mit Tool)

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
      // Offset bleibt beim letzten Erfolg → Redelivery mit derselben id (Client-Dedup).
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
