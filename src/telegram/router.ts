/**
 * pi-mux telegram — SHARED ROUTER (one consumer per bot token).
 *
 * Replaces the per-workspace poller in normal operation: one process polls
 * `getUpdates` and distributes the updates to the workspaces via the global
 * registry
 * (chat_id → Workspace). Regeln:
 *  - genau EIN Consumer (Ownership liegt im globalen Router-Lock, runtime.ts);
 *  - unknown, ambiguous or disabled chat ⇒ default-deny
    (no frame, no guessing, diagnosis in the registry/log stream);
 *  - `/start <token>` is disambiguated through the global token hash index:
 *    startTokens ⇒ Gruppen-Proposal, pairTokens ⇒ bestehendes privates
 *    Pairing-Proposal, beides nein ⇒ Drop;
 *  - `my_chat_member` / `chat_join_request` are not routing yet ⇒ health signal
 *    only, respectively deliberately skipped;
 *  - a chat disabled through a tombstone in a registered workspace
 *    (`.mux/telegram-disabled-chats.json`) is skipped FIRST (before the
 *    `/start` disambiguation and normal routing) — a registry rebuild does not
 *    re-enable it;
 *  - the offset is central (`~/.mux/telegram/offset.json`) and is persisted only
 *    after a successful ingress (redelivery with the same id, dedup at the
 *    client).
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
 * Defense in depth: is the chat locked through a tombstone in one of the
 * registered workspaces (`.mux/telegram-disabled-chats.json`)? The router checks
 * that FIRST (before the `/start` disambiguation and normal routing) so a
 * registry rebuild does not re-deliver the old chat — only the workspace sync
 * can. Registry tombstones stay effective as well.
 */
function tombstoneHit(dir: string, chatId: string): string | null {
  for (const w of listWorkspaces(dir)) {
    const reason = disabledChatReason(String(w.cwd ?? ""), chatId);
    if (reason) return reason;
  }
  return null;
}

/** One pass: fetch updates, route them, persist the central offset. */
export async function pollRoutedUpdates(opts: {
  token: string;
  dir?: string;
  fetchImpl?: (input: any, init?: any) => Promise<any>;
  serverUrl?: string;
  timeoutMs?: number;
  limit?: number;
  /** Start-Offset; undefined ⇒ zentral gelesen. OFFSET_SKIP_BACKLOG ⇒ Backlog
   *  drop the backlog (advance the offset, WITHOUT delivering). */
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

    // Backlog mode: advance the offset only, deliver nothing.
    if (skipBacklog) {
      nextOffset = Math.max(nextOffset, uid + 1);
      writeCentralOffset(nextOffset, dir); res.nextOffset = nextOffset;
      res.skipped++;
      continue;
    }

    const advance = () => { nextOffset = uid + 1; writeCentralOffset(nextOffset, dir); res.nextOffset = nextOffset; };

    // ── my_chat_member: health signal only, never routing/confirmation ───────
    if (u.my_chat_member) {
      const m = u.my_chat_member;
      const chatId = m?.chat?.id != null ? String(m.chat.id) : null;
      const status = String(m?.new_chat_member?.status ?? "");
      if (chatId) {
        // Health signal = MEMBERSHIP (admin rights are not required).
        const left = status === "left" || status === "kicked";
        noteChatHealth(chatId, { memberOk: !left, note: left ? `bot ${status}` : (status || "unbekannt") }, dir);
      }
      res.processed++; res.skipped++; advance();
      continue;
    }
    // ── chat_join_request: follow-up phase (deliberately unhandled in the MVP) ─
    if (u.chat_join_request) { res.skipped++; advance(); continue; }

    const kind = u.message ? "message" : u.edited_message ? "edited_message"
      : u.channel_post ? "channel_post" : u.edited_channel_post ? "edited_channel_post" : null;
    const m = u.message || u.edited_message || u.channel_post || u.edited_channel_post;
    const chatId = m?.chat?.id != null ? String(m.chat.id) : null;
    if (!kind || !chatId || !m) { res.skipped++; advance(); continue; }
    const text = String(m.text ?? m.caption ?? "");

    // ── Offboarding lock: disabled tombstone ⇒ skip, NO ingress, no mapping ────
    // Applies to every kind (normal message, edited, channel_post) AND to
    // `/start <token>` (the check deliberately sits BEFORE the disambiguation).
    if (tombstoneHit(dir, chatId)) { res.skipped++; advance(); continue; }

    // ── /start <token>: disambiguation via the global hash index ─────────────
    const sm = /^\/start(?:@\w+)?\s+(\S+)/.exec(text);
    if (sm) {
      const token = sm[1];
      const groupOwner = lookupStartToken(token, dir);
      if (groupOwner) {
        const okIngress = await postIngress(c, {
          id: `tg-${uid}`, space: groupOwner.space, to: routeToFor(dir, groupOwner.space),
          text: `[Telegram group] Chat ${chatId} opened the group start link. Confirm with telegram_group_confirm("${chatId}") (checks bot membership) — until then the group stays unbound.`,
          telegram: { chat_id: chatId, message_id: m.message_id ?? null, is_channel_post: kind.includes("channel") },
        });
        if (!okIngress) { res.ok = false; res.error = redactSecret(opts.token, "ingress POST failed (group start)"); return res; }
        const bookkeeping = consumeGroupStart(groupOwner.cwd, token)
          && markGroupProposed(groupOwner.cwd, chatId)
          && removeStartToken(token, dir);
        if (!bookkeeping) {
          // Bookkeeping failed ⇒ the offset stays put, retry with the same id.
          res.ok = false; res.error = redactSecret(opts.token, "group start bookkeeping failed (retry with same id)");
          return res;
        }
        res.processed++; res.delivered++; advance();
        continue;
      }
      const pairOwner = lookupPairToken(token, dir);
      if (pairOwner) {
        // Existing private pairing flow — unchanged proposal semantics.
        const proposal = `[Telegram pairing] Chat ${chatId} wants to pair (the bot was opened with /start <token>). ` +
          `Confirm with telegram_pairing_confirm("${chatId}") — until then the chat stays unchanged.`;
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
      // Neither a group nor a pairing token ⇒ treat it like a NORMAL message:
      // an allowlisted/bound chat stays reachable, an unknown chat falls back to
      // default-deny through resolveChat below.
    }

    // ── normale Nachricht: chat_id → Workspace (default-deny) ────────────────
    //Claims are mirrored mandatorily at registration — there is no env fallback:
    //unknown/ambiguous/disabled ⇒ default-deny.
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
    recordReply(ownerCwd, chatId, m.message_id); // only after successful delivery
    res.processed++; res.delivered++; advance();
  }
  return res;
}

/** Reload health: is the router alive and the group binding healthy?
 *  No silent fallback — every problem is reported. Pure read view (registry/
 *  files), injectable for tests. */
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
  if (!binding) return { ok: false, status: "no-group", detail: "no confirmed group binding" };
  const chatId = binding.chatId;
  // 1) Registry claim: exactly this workspace, not disabled/ambiguous.
  const claim = readRegistry(dir).chats?.[chatId];
  if (!claim || claim.ambiguous || claim.disabled) {
    return { ok: false, status: "binding-invalid", chatId, detail: claim?.ambiguous ? "chat conflict with another workspace" : claim?.disabled ? "chat claim disabled" : "no registry claim for the chat" };
  }
  if (claim.space !== space) return { ok: false, status: "binding-invalid", chatId, detail: "claim belongs to another workspace" };
  // 2) Router lebendig?
  const state = readRouterState(dir);
  const lastPoll = Date.parse(String(state?.lastPollAt ?? ""));
  const fresh = !!state && Number.isFinite(lastPoll) && now() - lastPoll <= (opts.routerFreshMs ?? ROUTER_STATE_FRESH_MS);
  // A blocked/failure state is always unhealthy — even when the process is
  // visibly alive (e.g. missing offset migration, getUpdates errors).
  if (!state || state.blocked || state.lastError) {
    return { ok: false, status: state?.blocked ? "router-blocked" : "router-dead", chatId, detail: String(state?.lastError ?? state?.blocked ?? "no router state") };
  }
  if (!fresh || !alive(Number(state.pid ?? 0))) {
    return { ok: false, status: "router-dead", chatId, detail: "no fresh router state" };
  }
  // 3) Bot membership (only when a my_chat_member signal exists).
  const health = readChatHealth(chatId, dir);
  if (health && health.memberOk === false) {
    return { ok: false, status: "bot-not-member", chatId, detail: health.note ?? "the bot is no longer a member of the group" };
  }
  return { ok: true, status: "confirmed-healthy", chatId, detail: `group ${chatId}` };
}