/**
 * pi-mux telegram — SHARED ROUTER (ein Consumer pro Bot-Token).
 *
 * Ersetzt den Workspace-Poller im Dauerbetrieb: ein Prozess pollt `getUpdates`
 * und verteilt die Updates über die globale Registry an die Workspaces
 * (chat_id → Workspace). Regeln:
 *  - genau EIN Consumer (Ownership liegt im globalen Router-Lock, runtime.ts);
 *  - unbekannter, ambivalenter oder deaktivierter Chat ⇒ default-deny
 *    (kein Frame, kein Raten, Diagnose im Registry-/Log-Strom);
 *  - `/start <token>` wird über den globalen Token-Hash-Index disambiguiert:
 *    startTokens ⇒ Gruppen-Proposal, pairTokens ⇒ bestehendes privates
 *    Pairing-Proposal, beides nein ⇒ Drop;
 *  - `my_chat_member` / `chat_join_request` sind NOCH kein Routing ⇒ nur
 *    Health-Signal bzw. bewusst übersprungen;
 *  - ein Chat, der in einem registrierten Workspace per Tombstone
 *    (`.mux/telegram-disabled-chats.json`) deaktiviert ist, wird ZUERST geskippt
 *    (vor `/start`-Disambiguierung und normalem Routing) — ein Registry-Rebuild
 *    stellt ihn nicht wieder zu;
 *  - Offset ist zentral (`~/.mux/telegram/offset.json`) und wird nur nach
 *    erfolgreichem Ingress persistiert (Redelivery mit derselben id, Dedup beim
 *    Client bleibt).
 */
import * as path from "node:path";
import { computeSpaceId } from "../message/session.ts";
import { pidAlive } from "./lock.ts";
import { redactSecret, recordReply, consumePairing, markPairingProposed, inboundFrameText } from "./shared.ts";
import {
  readRegistry, resolveChat, noteChatHealth, readChatHealth, lookupStartToken, lookupPairToken, removeStartToken,
  removePairToken, readCentralOffset, writeCentralOffset, readRouterState, defaultRegistryDir, listWorkspaces, OFFSET_SKIP_BACKLOG,
} from "./registry.ts";
import { consumeGroupStart, markGroupProposed, readGroupBinding, disabledChatReason } from "./group.ts";

export type RouterResult = {
  ok: boolean;
  processed: number;
  delivered: number;
  skipped: number;
  nextOffset: number;
  error?: string;
  reason?: string;
};

type Ctx = {
  f: (input: any, init?: any) => Promise<any>;
  serverUrl: string;
  dir: string;
  token: string;
  timeoutMs: number;
};

async function postIngress(c: Ctx, body: any): Promise<boolean> {
  try {
    const r = await c.f(`${c.serverUrl}/ingress/telegram`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ts: new Date().toISOString(), ...body }),
      signal: AbortSignal.timeout(10_000),
    });
    return !!r?.ok;
  } catch { return false; }
}

function routeToFor(dir: string, space: string): string {
  return readRegistry(dir).workspaces?.[space]?.routeTo || "orchestrator";
}
function cwdFor(dir: string, space: string): string {
  return readRegistry(dir).workspaces?.[space]?.cwd || "";
}

/**
 * Defense-in-Depth: ist der Chat in einem der registrierten Workspaces per
 * Tombstone (`.mux/telegram-disabled-chats.json`) gesperrt? Der Router prüft das
 * ZUERST (vor `/start`-Disambiguierung und normalem Routing), damit ein
 * Registry-Rebuild den alten Chat nicht wieder zustellt — erst wenn das
 * Workspace-Sync läuft. Registry-Tombstones bleiben zusätzlich wirksam.
 */
function tombstoneHit(dir: string, chatId: string): string | null {
  for (const w of listWorkspaces(dir)) {
    const reason = disabledChatReason(String(w.cwd ?? ""), chatId);
    if (reason) return reason;
  }
  return null;
}

/** Ein Durchlauf: holt Updates, routet sie, persistiert den zentralen Offset. */
export async function pollRoutedUpdates(opts: {
  token: string;
  dir?: string;
  fetchImpl?: (input: any, init?: any) => Promise<any>;
  serverUrl?: string;
  timeoutMs?: number;
  limit?: number;
  /** Start-Offset; undefined ⇒ zentral gelesen. OFFSET_SKIP_BACKLOG ⇒ Backlog
   *  verwerfen (Offset weiterschieben, OHNE Zustellung). */
  offset?: number;
}): Promise<RouterResult> {
  const dir = opts.dir ?? defaultRegistryDir();
  const c: Ctx = {
    f: opts.fetchImpl ?? ((globalThis as any).fetch as typeof fetch),
    serverUrl: opts.serverUrl ?? `http://127.0.0.1:${Number(process.env.MUX_PORT || 9417)}`,
    dir, token: opts.token,
    timeoutMs: opts.timeoutMs ?? 10_000,
  };
  const stored = readCentralOffset(dir);
  const start = opts.offset ?? (stored ?? 0);
  const skipBacklog = start === OFFSET_SKIP_BACKLOG;
  let nextOffset = skipBacklog ? 0 : start;
  const res: RouterResult = { ok: true, processed: 0, delivered: 0, skipped: 0, nextOffset };

  let updates: any[] = [];
  try {
    const url = skipBacklog
      ? `https://api.telegram.org/bot${opts.token}/getUpdates?timeout=${Math.round(c.timeoutMs / 1000)}&limit=${opts.limit ?? 50}`
      : `https://api.telegram.org/bot${opts.token}/getUpdates?offset=${nextOffset}&timeout=${Math.round(c.timeoutMs / 1000)}&limit=${opts.limit ?? 50}`;
    const r = await c.f(url, { signal: AbortSignal.timeout(c.timeoutMs + 5_000) });
    const data: any = await r.json().catch(() => null);
    if (!r.ok || !data?.ok) {
      res.ok = false;
      res.error = redactSecret(opts.token, `getUpdates HTTP ${r.status}${data?.description ? `: ${data.description}` : ""}`);
      return res;
    }
    updates = Array.isArray(data.result) ? data.result : [];
  } catch (e: any) {
    res.ok = false;
    res.error = redactSecret(opts.token, `getUpdates failed: ${String(e?.message ?? e)}`);
    return res;
  }

  for (const u of updates) {
    const uid = Number(u?.update_id);
    if (!Number.isFinite(uid)) { res.skipped++; continue; }
    if (!skipBacklog && uid < nextOffset) { res.skipped++; continue; } // Dedup

    // Backlog-Modus: nur Offset weiterschieben, nichts zustellen.
    if (skipBacklog) {
      nextOffset = Math.max(nextOffset, uid + 1);
      writeCentralOffset(nextOffset, dir); res.nextOffset = nextOffset;
      res.skipped++;
      continue;
    }

    const advance = () => { nextOffset = uid + 1; writeCentralOffset(nextOffset, dir); res.nextOffset = nextOffset; };

    // ── my_chat_member: NUR Health-Signal, niemals Routing/Bestätigung ─────────
    if (u.my_chat_member) {
      const m = u.my_chat_member;
      const chatId = m?.chat?.id != null ? String(m.chat.id) : null;
      const status = String(m?.new_chat_member?.status ?? "");
      if (chatId) {
        // Health-Signal = MITGLIEDSCHAFT (Admin-Rechte sind nicht erforderlich).
        const left = status === "left" || status === "kicked";
        noteChatHealth(chatId, { memberOk: !left, note: left ? `bot ${status}` : (status || "unbekannt") }, dir);
      }
      res.processed++; res.skipped++; advance();
      continue;
    }
    // ── chat_join_request: Folgephase (MVP bewusst ohne Behandlung) ───────────
    if (u.chat_join_request) { res.skipped++; advance(); continue; }

    const kind = u.message ? "message" : u.edited_message ? "edited_message"
      : u.channel_post ? "channel_post" : u.edited_channel_post ? "edited_channel_post" : null;
    const m = u.message || u.edited_message || u.channel_post || u.edited_channel_post;
    const chatId = m?.chat?.id != null ? String(m.chat.id) : null;
    if (!kind || !chatId || !m) { res.skipped++; advance(); continue; }
    const text = String(m.text ?? m.caption ?? "");

    // ── Offboarding-Sperre: disabled-Tombstone ⇒ skip, KEIN Ingress, kein Mapping ─
    // Gilt für jede Art (normale Nachricht, edited, channel_post) UND für
    // `/start <token>` (der Check liegt bewusst VOR der Disambiguierung).
    if (tombstoneHit(dir, chatId)) { res.skipped++; advance(); continue; }

    // ── /start <token>: Disambiguierung über den globalen Hash-Index ─────────
    const sm = /^\/start(?:@\w+)?\s+(\S+)/.exec(text);
    if (sm) {
      const token = sm[1];
      const groupOwner = lookupStartToken(token, dir);
      if (groupOwner) {
        const okIngress = await postIngress(c, {
          id: `tg-${uid}`, space: groupOwner.space, to: routeToFor(dir, groupOwner.space),
          text: `[Telegram group] Chat ${chatId} hat den Gruppen-Start-Link geöffnet. Mit telegram_group_confirm("${chatId}") bestätigen (prüft Bot-Mitgliedschaft) — bis dahin bleibt die Gruppe ungebunden.`,
          telegram: { chat_id: chatId, message_id: m.message_id ?? null, is_channel_post: kind.includes("channel") },
        });
        if (!okIngress) { res.ok = false; res.error = redactSecret(opts.token, "ingress POST failed (group start)"); return res; }
        const bookkeeping = consumeGroupStart(groupOwner.cwd, token)
          && markGroupProposed(groupOwner.cwd, chatId)
          && removeStartToken(token, dir);
        if (!bookkeeping) {
          // Buchführung fehlgeschlagen ⇒ Offset bleibt stehen, Retry mit derselben id.
          res.ok = false; res.error = redactSecret(opts.token, "group start bookkeeping failed (retry with same id)");
          return res;
        }
        res.processed++; res.delivered++; advance();
        continue;
      }
      const pairOwner = lookupPairToken(token, dir);
      if (pairOwner) {
        // Bestehender privater Pairing-Flow — unveränderte Proposal-Semantik.
        const proposal = `[Telegram pairing] Chat ${chatId} möchte pairen (Bot wurde mit /start <token> geöffnet). ` +
          `Mit telegram_pairing_confirm("${chatId}") bestätigen — bis dahin bleibt der Chat unverändert.`;
        const okIngress = await postIngress(c, {
          id: `tg-${uid}`, space: pairOwner.space, to: routeToFor(dir, pairOwner.space), text: proposal,
          telegram: { chat_id: chatId, message_id: m.message_id ?? null, is_channel_post: kind.includes("channel") },
        });
        if (!okIngress) { res.ok = false; res.error = redactSecret(opts.token, "ingress POST failed (pairing)"); return res; }
        const pairBookkeeping = consumePairing(pairOwner.cwd, token)
          && markPairingProposed(pairOwner.cwd, chatId)
          && removePairToken(token, dir);
        if (!pairBookkeeping) {
          res.ok = false; res.error = redactSecret(opts.token, "pairing bookkeeping failed (retry with same id)");
          return res;
        }
        res.processed++; res.delivered++; advance();
        continue;
      }
      // Weder Gruppen- noch Pairing-Token ⇒ wie eine NORMALE Nachricht behandeln:
      // ein allowlisteter/gebundener Chat bleibt erreichbar, ein unbekannter Chat
      // fällt unten über resolveChat auf default-deny zurück.
    }

    // ── normale Nachricht: chat_id → Workspace (default-deny) ────────────────
    //Claims sind bei der Registrierung verbindlich gespiegelt — es gibt keinen
    //Env-Fallback: unbekannt/ambivalent/deaktiviert ⇒ default-deny.
    const target = resolveChat(chatId, dir);
    if (!target.ok) { res.skipped++; advance(); continue; }
    if (!text.trim()) { res.skipped++; advance(); continue; }

    const sender = m.from ? { id: m.from.id, name: String(m.from.username || m.from.first_name || m.from.id) } : null;
    const ownerCwd = cwdFor(dir, target.space) || target.cwd;
    const okIngress = await postIngress(c, {
      id: `tg-${uid}`, space: target.space, to: routeToFor(dir, target.space),
      text: inboundFrameText({ chatId, messageId: m.message_id, sender, isChannelPost: kind.includes("channel"), text }),
      telegram: {
        chat_id: chatId, message_id: m.message_id ?? null, sender,
        is_channel_post: kind.includes("channel"),
        reply_to_message_id: m.reply_to_message_id != null ? String(m.reply_to_message_id) : null,
      },
    });
    if (!okIngress) { res.ok = false; res.error = redactSecret(opts.token, "ingress POST failed"); return res; }
    recordReply(ownerCwd, chatId, m.message_id); // erst nach erfolgreicher Zustellung
    res.processed++; res.delivered++; advance();
  }
  return res;
}

/** Reload-Health: ist der Router lebendig und die Gruppen-Bindung gesund?
 *  Kein stiller Fallback — jeder Fehler ist eine Meldung. Reine Lese-Sicht
 *  (Registry/Files), injizierbar für Tests. */
export type GroupHealth = {
  ok: boolean;
  status: "confirmed-healthy" | "no-group" | "router-dead" | "router-blocked" | "bot-not-member" | "binding-invalid";
  chatId?: string;
  detail?: string;
};

export const ROUTER_STATE_FRESH_MS = 120_000;

export function checkGroupHealth(cwd: string, opts: {
  dir?: string;
  pidAlive?: (pid: number) => boolean;
  now?: () => number;
  space?: string;
  routerFreshMs?: number;
} = {}): GroupHealth {
  const dir = opts.dir ?? defaultRegistryDir();
  const space = opts.space ?? computeSpaceId(path.resolve(String(cwd ?? "")));
  const now = opts.now ?? (() => Date.now());
  const alive = opts.pidAlive ?? pidAlive; // Review C11: echter Prozess-Check
  const binding = readGroupBinding(cwd, space);
  if (!binding) return { ok: false, status: "no-group", detail: "keine bestätigte Gruppen-Bindung" };
  const chatId = binding.chatId;
  // 1) Registry-Claim: genau dieser Workspace, nicht deaktiviert/ambivalent.
  const claim = readRegistry(dir).chats?.[chatId];
  if (!claim || claim.ambiguous || claim.disabled) {
    return { ok: false, status: "binding-invalid", chatId, detail: claim?.ambiguous ? "Chat-Konflikt mit anderem Workspace" : claim?.disabled ? "Chat-Claim deaktiviert" : "kein Registry-Claim für den Chat" };
  }
  if (claim.space !== space) return { ok: false, status: "binding-invalid", chatId, detail: "Claim gehört anderem Workspace" };
  // 2) Router lebendig?
  const state = readRouterState(dir);
  const lastPoll = Date.parse(String(state?.lastPollAt ?? ""));
  const fresh = !!state && Number.isFinite(lastPoll) && now() - lastPoll <= (opts.routerFreshMs ?? ROUTER_STATE_FRESH_MS);
  // Review C11: ein blocked/failure-Zustand ist immer unhealthy — auch wenn der
  // Prozess sichtbar lebt (z.B. Offset-Migration fehlt, getUpdates-Fehler).
  if (!state || state.blocked || state.lastError) {
    return { ok: false, status: state?.blocked ? "router-blocked" : "router-dead", chatId, detail: String(state?.lastError ?? state?.blocked ?? "kein Router-State") };
  }
  if (!fresh || !alive(Number(state.pid ?? 0))) {
    return { ok: false, status: "router-dead", chatId, detail: "kein frischer Router-State" };
  }
  // 3) Bot-Rechte (nur wenn ein my_chat_member-Signal vorliegt).
  const health = readChatHealth(chatId, dir);
  if (health && health.memberOk === false) {
    return { ok: false, status: "bot-not-member", chatId, detail: health.note ?? "Bot ist kein Mitglied mehr in der Gruppe" };
  }
  return { ok: true, status: "confirmed-healthy", chatId, detail: `Gruppe ${chatId}` };
}