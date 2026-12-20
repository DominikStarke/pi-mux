#!/usr/bin/env node
/**
 * pi-mux communication server (Minimum).
 *
 * Standalone HTTP server — Node built-ins only, so `node server.ts` runs
 * without an install step. Brought up detached by the extension at session
 * start (idempotent via GET /healthz).
 *
 * Routes:
 *   GET  /healthz              → { ok: true }
 *   GET  /sessions             → { sessions: [{uuid, name, space, pid, connectedSince}] }
 *   POST /msg {from,to,text,space,urgent,context} → { ok, id, delivered: [uuid], queued }
 *                                `urgent: false` = „wenn du frei bist“ —
 *                                wird transparent in Frame + Outbox
 *                                persistiert (Spec Phase B2).
 *                                `context: string[]` = Referenzen als
 *                                "pfad" oder "pfad:start-end" — wird
 *                                transparent in Frame + Outbox persistiert
 *                                (Spec Phase B3; Inlining beim Empfänger).
 *                                `targets: string[]` (+`room`) = bereits
 *                                client-seitig expandiertes Fanout (Spec
 *                                Phase C1 Rooms): je Ziel resolveTarget,
 *                                eine msg-Id, Offline → Outbox.
 *                                to = name/UUID prefix
 *                                Target offline → parked in the Outbox
 *                                (delivered: [] + queued: true, TTL 600s).
 *   POST /ack {uuid, ids: [...]}   → { ok, removed: n } — remove confirmed
 *                                message ids from the target's outbox.
 *   POST /ingress/telegram {id, space, to, text, telegram:{chat_id,…}}
 *                                → externe Nachricht (Telegram-Poller, loopback)
 *                                direkt in die Delivery-Pipeline: resolveTarget
 *                                mit Space- + Family-Filter (wirksam — ein Ziel
 *                                mit `parent` wird mit 403 blockiert, nie still);
 *                                Offline → Outbox; klare Fehler statt Drop.
 *   GET  /events?uuid=&name=&space= → SSE stream; messages for the uuid as
 *                                `data: {...}` frames, keepalives as comments.
 *                                On (re)connect the outbox is redelivered
 *                                first (same msg ids, queued: true).
 *
 * Delivery v1 (docs/spec-delivery-v1.md): Outbox per target UUID (max 50,
 * TTL 600s, env MUX_OUTBOX_MAX / MUX_OUTBOX_TTL_SEC), ack endpoint, and an
 * aid must not crash the server).
 *
 * Space isolation: clients pass their space UID when connecting/sending
 * (derived deterministically from cwd, see computeSpaceId in message.ts).
 * A space client only sees sessions of ONE space of its own + legacy connections
 * without a space (migration window, until everyone has reloaded). Without a
 * space a client behaves as before (global space) — compatibility with old clients.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { createTelegramIngressHandler } from "./telegram/ingress.ts";

const PORT = Number(process.env.MUX_PORT || 9417);
const HOST = "127.0.0.1";

type Conn = {
  uuid: string;
  name: string;
  space?: string;  // space UID (optional = legacy, no isolation)
  parent?: string; // name of the parent agent (family channel, optional)
  pid: string;
  connectedSince: string;
  res: ServerResponse;
};

const conns = new Map<string, Conn>(); // uuid → live SSE connection

// ─── Delivery v1: Outbox, Ack, Audit (spec docs/spec-delivery-v1.md) ───────

const OUTBOX_MAX = Math.max(1, Number(process.env.MUX_OUTBOX_MAX || 50));
const OUTBOX_TTL_MS = Math.max(0, Number(process.env.MUX_OUTBOX_TTL_SEC || 600)) * 1000;
const KNOWN_PEERS_MAX = 1000; // uuid → identity cache stays bounded

type QueuedMsg = { msg: any; ts: number };

/** uuid → parked messages (at-least-once until ack or TTL expiry). */
const outbox = new Map<string, QueuedMsg[]>();

/** uuid → last-seen identity — lets an offline target still be resolved
 *  by name/prefix for queueing (Map order = insertion order → LRU-ish cap). */
const knownPeers = new Map<string, { name: string; space?: string; parent?: string }>();

function rememberPeer(c: Conn): void {
  knownPeers.set(c.uuid, { name: c.name, ...(c.space ? { space: c.space } : {}), ...(c.parent ? { parent: c.parent } : {}) });
  if (knownPeers.size > KNOWN_PEERS_MAX) {
    const oldest = knownPeers.keys().next().value;
    if (oldest !== undefined) knownPeers.delete(oldest);
  }
}

/** Drop expired entries for one uuid; returns what is still alive. */
function pruneExpired(uuid: string): QueuedMsg[] {
  const q = outbox.get(uuid);
  if (!q) return [];
  const cutoff = Date.now() - OUTBOX_TTL_MS;
  const alive = q.filter((e) => e.ts >= cutoff);
  if (alive.length === 0) outbox.delete(uuid);
  else outbox.set(uuid, alive);
  return alive;
}

/** Park one message for an offline target (oldest entries drop first). */
function enqueue(uuid: string, msg: any, space?: string): void {
  pruneExpired(uuid);
  let q = outbox.get(uuid);
  if (!q) { q = []; outbox.set(uuid, q); }
  q.push({ msg, ts: Date.now() });
  while (q.length > OUTBOX_MAX) q.shift();
}

/** Offline analogue of resolveTarget: last-seen peers, same visibility
 *  rules (space + family). Returns uuids to park the message for. */
function resolveOffline(to: string, from: string, space?: string, parent?: string): string[] {
  const fromRef = { name: from, parent, uuid: from };
  const visible = [...knownPeers.entries()].filter(
    ([uuid, p]) => (!space || !p.space || p.space === space) && familyOk(fromRef, { ...p, uuid }),
  );
  const t = to.toLowerCase();
  const exact = visible.filter(([uuid, p]) => p.name.toLowerCase() === t || uuid === to);
  if (exact.length > 0) return exact.map(([uuid]) => uuid);
  return visible
    .filter(([uuid, p]) => p.name.toLowerCase().startsWith(t) || uuid.toLowerCase().startsWith(t))
    .map(([uuid]) => uuid);
}

const KEEPALIVE_MS = 25_000;
const keepalive = setInterval(() => {
  for (const c of conns.values()) {
    try { c.res.write(": keepalive\n\n"); } catch { /* connection dies in the read loop */ }
  }
}, KEEPALIVE_MS);
keepalive.unref?.();

function json(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) });
  res.end(data);
}

function readBody(req: IncomingMessage, limit = 1_000_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) { reject(new Error("body too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** Family-channel predicate: whoever declares no `parent` is unrestricted
 *  (legacy/normal case). Otherwise only: up to your own parent OR down to
 *  your own child. Mirrors sameFamily() in message.ts. */
function familyOk(c: { name: string; parent?: string; uuid?: string }, t: Conn): boolean {
  if (!c.parent && !t.parent) return true;
  if (c.uuid && c.uuid === t.uuid) return true;
  const cn = c.name.toLowerCase(), tn = t.name.toLowerCase();
  const up = !!c.parent && tn === c.parent.toLowerCase();
  const down = !!t.parent && cn === t.parent.toLowerCase();
  return up || down;
}

/** Resolve target: exact name, exact UUID, unique prefix.
 *  Space isolation: a sender with a space sees only sessions of ONE space of
 *  its own plus legacy conns without a space. Without a space (legacy sender):
 *  global as before.
 *  Family channel: additional familyOk filter (parent/child) if a `parent` is
 *  declared. Multiple exact matches → ambiguous to the caller (→ 409). */
function resolveTarget(to: string, from: string, fromSpace?: string, fromParent?: string, fromUuid?: string): Conn[] {
  const fromRef = { name: from, parent: fromParent, uuid: fromUuid };
  const pool = [...conns.values()].filter(
    (c) => (!fromSpace || !c.space || c.space === fromSpace) && familyOk(fromRef, c),
  );
  const t = to.toLowerCase();
  const exact = pool.filter((c) => c.name.toLowerCase() === t || c.uuid === to);
  if (exact.length > 0) return exact;
  return pool.filter((c) => c.name.toLowerCase().startsWith(t) || c.uuid.toLowerCase().startsWith(t));
}

async function handleMsg(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let body: any;
  try { body = JSON.parse(await readBody(req)); }
  catch { return json(res, 400, { ok: false, error: "invalid JSON body" }); }
  const from = String(body?.from || "");
  const to = String(body?.to || "").trim();
  const text = String(body?.text ?? "");
  const space = body?.space ? String(body.space) : undefined;
  const parent = body?.parent ? String(body.parent) : undefined;
  // Phase B2: `urgent` optional — nur bei explizitem false relevant
  // (followUp-Modus beim Empfänger). Omitted/true = JETZT wie bisher
  // (rückwärtskompatibel); das Feld wird nur bei false mitgesendet.
  const urgent = body?.urgent === false ? false : undefined;
  // Phase B3: `context` optional — Referenzen ("pfad" / "pfad:start-end"),
  // nur bei Nicht-leer setzen; Inlining passiert beim EMPFÄNGER.
  const context = Array.isArray(body?.context) ? body.context.map((x: any) => String(x)).filter(Boolean) : [];
  const ctxField = context.length > 0 ? { context } : {};
  if (!from || !to || !text) return json(res, 400, { ok: false, error: "from, to, text required" });

  const id = randomUUID();
  const ts = new Date().toISOString();

  // Phase C1 — Client-Expansion-Fanout: wenn `targets[]` gesetzt ist (z.B.
  // von einem #room-Ziel expandiert), wird JEDES Ziel durch die bestehende
  // resolveTarget-Pipeline geschickt (Space-/Familien-Filter greifen),
  // Fanout UNTER EINER msg-Id; Offline-Ziele wandern in die Outbox
  // (Delivery v1 gratis). `to` bleibt der Original-Zielstring (z.B. #room).
  if (Array.isArray(body?.targets) && body.targets.length > 0) {
    const room = body?.room ? String(body.room) : undefined;
    const msg = { id, ts, from, to, text, ...(urgent === false ? { urgent: false } : {}), ...ctxField, ...(room ? { room } : {}) };
    const delivered: string[] = [];
    const queuedIds: string[] = [];
    const unresolved: string[] = [];
    const seenT = new Set<string>();
    for (const rawT of body.targets.map((x: any) => String(x))) {
      const t = rawT.trim();
      if (!t || seenT.has(t)) continue;
      seenT.add(t);
      // Sicherheitsnetz: Sender bleibt raus (Client-Expansion entfernt ihn
      // zwar schon, aber der Server verlässt sich nicht auf den Client).
      if (t.toLowerCase() === from.toLowerCase()) continue;
      const matches = resolveTarget(t, from, space, parent, undefined)
        .filter((c) => c.uuid !== from && c.name !== from);
      if (matches.length > 0) {
        for (const c of matches) {
          try { c.res.write(`data: ${JSON.stringify({ ...msg, queued: false })}\n\n`); delivered.push(c.uuid); }
          catch { enqueue(c.uuid, msg, c.space); queuedIds.push(c.uuid); }
        }
        continue;
      }
      // Offline: bekanntes Peer (knownPeers) → parken; niegesehen → unresolved.
      const offline = resolveOffline(t, from, space, parent);
      if (offline.length > 0) {
        for (const uuid of offline) { enqueue(uuid, msg, knownPeers.get(uuid)?.space); queuedIds.push(uuid); }
      } else {
        unresolved.push(t);
      }
    }
    if (delivered.length === 0 && queuedIds.length === 0) {
      return json(res, 404, { ok: false, error: `No targets reachable (${unresolved.join(", ") || to}).`, unresolved });
    }
    return json(res, 200, {
      ok: true, id, delivered,
      queued: delivered.length === 0,
      ...(unresolved.length ? { unresolved } : {}),
      ...(room ? { room } : {}),
    });
  }

  const targets = resolveTarget(to, from, space, parent, undefined);
  if (targets.length === 0) {
    // Delivery v1: known-but-offline target → park in the outbox instead of
    // 404. 404 only when the target was NEVER seen since server start and
    // has no outbox history either.
    const offline = resolveOffline(to, from, space, parent);
    if (offline.length > 0) {
      const msg = { id, ts, from, to, text, ...(urgent === false ? { urgent: false } : {}), ...ctxField };
      for (const uuid of offline) enqueue(uuid, msg, knownPeers.get(uuid)?.space);
      return json(res, 200, { ok: true, id, delivered: [], queued: true });
    }
  }
  if (targets.length === 0) {
    // Known list is space- AND family-aware: foreign names are not leaked.
    const fromRef = { name: from, parent, uuid: undefined as string | undefined };
    const known = [...conns.values()]
      .filter((c) => (!space || !c.space || c.space === space) && familyOk(fromRef, c))
      .map((c) => c.name).join(", ") || "(nobody connected)";
    return json(res, 404, { ok: false, error: `Target '${to}' not connected. Active: ${known}`, known: [...conns.values()].map((c) => c.name) });
  }

  if (targets.length > 1) {
    return json(res, 409, {
      ok: false,
      error: `Target '${to}' is ambiguous (${targets.map((c) => c.name).join(", ")}).`,
      candidates: targets.map((c) => ({ name: c.name, uuid: c.uuid })),
    });
  }

  const target = targets[0];
  const msg = { id, ts, from: body.from, to: target.name, text, ...(urgent === false ? { urgent: false } : {}), ...ctxField };
  let parked = false;
  try {
    target.res.write(`data: ${JSON.stringify({ ...msg, queued: false })}\n\n`);
  } catch {
    // Target dropped out between resolve and write → park instead of losing.
    enqueue(target.uuid, msg, target.space);
    parked = true;
  }
  json(res, 200, { ok: true, id, delivered: parked ? [] : [target.uuid], queued: parked });
}

function handleEvents(req: IncomingMessage, res: ServerResponse, url: URL): void {
  const uuid = String(url.searchParams.get("uuid") || "");
  const name = String(url.searchParams.get("name") || `agent-${uuid.slice(0, 8)}`);
  const space = url.searchParams.get("space") || undefined;
  const parent = url.searchParams.get("parent") || undefined;
  const pid = String(url.searchParams.get("pid") || "");
  if (!uuid) { json(res, 400, { ok: false, error: "uuid required" }); return; }

  // Same uuid reconnecting (reload): replace the old connection.
  const old = conns.get(uuid);
  if (old && old.res !== res) { try { old.res.end(); } catch { /* don't care */ } }

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.write(": connected\n\n");
  const conn: Conn = { uuid, name, space, parent, pid, connectedSince: new Date().toISOString(), res };
  conns.set(uuid, conn);
  rememberPeer(conn);

  // Delivery v1: redeliver the outbox (SAME msg ids — client dedup support),
  // then empty. Write errors re-park the remaining entries (at-least-once).
  const pending = pruneExpired(uuid);
  outbox.delete(uuid);
  for (let i = 0; i < pending.length; i++) {
    try {
      res.write(`data: ${JSON.stringify({ ...pending[i].msg, queued: true })}\n\n`);
    } catch {
      const prev = pruneExpired(uuid);
      outbox.set(uuid, [...prev, ...pending.slice(i)]);
      break;
    }
  }

  const close = () => {
    const cur = conns.get(uuid);
    if (cur && cur.res === res) conns.delete(uuid);
  };
  req.on("close", close);
  req.on("error", close);
}

// Telegram-Ingress: Handler kommt aus src/telegram/ingress.ts (Factory mit
// injizierten Server-Dependencies) — server.ts behält nur Route + Wiring.
const handleIngressTelegram = createTelegramIngressHandler({
  conns, knownPeers, resolveTarget, resolveOffline, enqueue, json, readBody,
});

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://${HOST}:${PORT}`);
    if (req.method === "GET" && url.pathname === "/healthz") return json(res, 200, { ok: true, port: PORT });
    if (req.method === "GET" && url.pathname === "/sessions") {
      // JSON string output; omit space when unset (legacy sessions).
      return json(res, 200, { sessions: [...conns.values()].map((c) => ({ uuid: c.uuid, name: c.name, ...(c.space ? { space: c.space } : {}), ...(c.parent ? { parent: c.parent } : {}), pid: c.pid, connectedSince: c.connectedSince })) });
    }
    if (req.method === "POST" && url.pathname === "/msg") return await handleMsg(req, res);
    if (req.method === "POST" && url.pathname === "/ack") {
      let body: any;
      try { body = JSON.parse(await readBody(req)); }
      catch { return json(res, 400, { ok: false, error: "invalid JSON body" }); }
      const uuid = String(body?.uuid || "");
      const ids = Array.isArray(body?.ids) ? body.ids.map((x: any) => String(x)) : null;
      if (!uuid || !ids) return json(res, 400, { ok: false, error: "uuid and ids[] required" });
      const idSet = new Set(ids);
      let removed = 0;
      const q = outbox.get(uuid);
      if (q) {
        const keep = q.filter((e) => { if (idSet.has(e.msg.id)) { removed++; return false; } return true; });
        if (keep.length === 0) outbox.delete(uuid);
        else outbox.set(uuid, keep);
      }
      for (const msgId of ids)
      return json(res, 200, { ok: true, removed }); // unknown ids: silent no-op
    }
    if (req.method === "POST" && url.pathname === "/ingress/telegram") return await handleIngressTelegram(req, res);
    if (req.method === "GET" && url.pathname === "/events") return handleEvents(req, res, url);
    json(res, 404, { ok: false, error: "unknown route" });
  } catch (e: any) {
    try { json(res, 500, { ok: false, error: String(e?.message || e) }); } catch { /* socket gone */ }
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[mux-server] listening on http://${HOST}:${PORT} (pid ${process.pid})`);
});

process.on("SIGTERM", () => {
  clearInterval(keepalive);
  for (const c of conns.values()) { try { c.res.end(); } catch { /* ok */ } }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
});