/**
 * pi-mux message — client side: message tool, SSE receiving, session registration.
 *
 * Minimum implementation (originally modeled after the old swarm talk tool,
 * deliberately without tmux/registry/control/oneshot mechanisms):
 *   - writeSession():   uuid per pi session in <cwd>/.mux/session.json
 *   - ensureServer():   bring the server up idempotently (healthz → spawn)
 *   - registerTalk():   tool "message" (POST /msg) + slash command /mux
 *   - receiveLoop():    SSE from the server, injection via pi.sendMessage
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { saveHandoff, loadHandoff, listHandoffs, isValidTaskName } from "./handoffs.ts";
import { statusRead, statusSetTask } from "./status.ts";

// NOTE: message.ts deliberately avoids typebox so it can be tested
// standalone under Node (typebox is only provided internally by pi). The
// parameter schema is passed to registerTalk() as an argument from index.ts
// (pi: TypeBox `Type`).

const SERVER_TS = path.join(path.dirname(fileURLToPath(import.meta.url)), "server.ts");

/** Port/URL: env MUX_PORT overrides the default. */
export const muxPort = (): number => Number(process.env.MUX_PORT || 9417);
export const muxUrl = (): string => `http://127.0.0.1:${muxPort()}`;

/** Find the node binary via PATH — process.execPath points at pi itself for a
 *  bundled pi binary (lesson from archive: the server never started). */
export function resolveNodeBin(): string {
  for (const dir of String(process.env.PATH || "").split(":")) {
    if (!dir) continue;
    const p = path.join(dir, "node");
    try { if (fs.existsSync(p)) return p; } catch { /* weiter */ }
  }
  return process.execPath;
}

// ─── Session registration ────────────────────────────────────────────────────

export type SessionInfo = {
  uuid: string;
  name: string;
  pid: number;
  cwd: string;
  startedAt: string;
  space?: string;  // space UID (computeSpaceId) — server isolates messages by it
  parent?: string; // name of the parent agent (agent def) — family-channel isolation
};

/** Family-channel predicate (client side, for /mux and list_agents):
 *  Whoever — self or peer — declares no `parent` is unrestricted (legacy).
 *  Otherwise only: up to your own parent OR down to your own child.
 *  Mirrors resolveTarget in server.ts. */
export function sameFamily(a: { name: string; parent?: string }, b: { name: string; parent?: string }): boolean {
  if (!a.parent && !b.parent) return true;
  const an = a.name.toLowerCase(), bn = b.name.toLowerCase();
  const up = !!a.parent && bn === a.parent.toLowerCase();   // a talks to its parent
  const down = !!b.parent && an === b.parent.toLowerCase(); // a is b's child
  return up || down;
}

// ─── Space UID: isolation between projects on a shared server ─────
// Derived deterministically from the FULL absolute path (realpath resolves
// symlinks): /a/foo/test and /b/bar/test therefore yield different spaces.
// No file, no state, no race — every client in the same folder computes
// the same UID. NOT security-critical (derivable from cwd) — a pure
// routing attribute against name collisions and cross-project noise.
export function computeSpaceId(cwd: string): string {
  let abs = cwd;
  try { abs = fs.realpathSync(cwd); } catch { /* paths may not exist yet */ }
  const hash = createHash("sha256").update(abs).digest("hex").slice(0, 10);
  return `sp-${hash}`;
}

// ─── Agent registry in <cwd>/.mux/session.json ─────────────────────────────
// SINGLE source of truth for resume mapping: an agent (MUX_NAME) may only
// be restored if IT is recorded in this file — no searching in foreign
// state (e.g. pi's transcript directory). If the name does not exist, the
// agent is created fresh (new UUID + new session).
// Form: { "agents": { "<name>": AgentRecord } } — one file for all agents
// of the directory.

export type AgentRecord = {
  uuid: string;          // fresh UUID per pi process start
  pid: number;
  startedAt: string;
  sessionFile: string | null; // last associated pi session file (resume target)
};

const ANON_KEY = "_unnamed"; // sessions without MUX_NAME: one shared placeholder entry

function registryFile(cwd: string): string {
  return path.join(cwd, ".mux", "session.json");
}

/** Read the registry; missing/broken ⇒ empty. Old format (flat with name/uuid)
 *  is adopted under its name (migration). */
export function readAgentRegistry(cwd: string): Record<string, AgentRecord> {
  try {
    const doc = JSON.parse(fs.readFileSync(registryFile(cwd), "utf8"));
    if (doc && typeof doc.agents === "object" && doc.agents) {
      const out: Record<string, AgentRecord> = {};
      for (const [k, v] of Object.entries<any>(doc.agents)) {
        if (v && typeof v.uuid === "string") out[k] = { uuid: v.uuid, pid: Number(v.pid) || 0, startedAt: String(v.startedAt || ""), sessionFile: typeof v.sessionFile === "string" ? v.sessionFile : null };
      }
      return out;
    }
    if (doc && typeof doc.uuid === "string" && typeof doc.name === "string") {
      // Old-format migration (before the map was introduced): flat single session.
      return { [doc.name]: { uuid: doc.uuid, pid: Number(doc.pid) || 0, startedAt: String(doc.startedAt || ""), sessionFile: null } };
    }
    return {};
  } catch { return {}; }
}

/** Read a single agent entry (null if never registered). */
export function getAgent(cwd: string, name: string): AgentRecord | null {
  return readAgentRegistry(cwd)[name] ?? null;
}

/**
 * Register a process start: fresh UUID, current pid — and associate the
 * session file only if NO resume is planned (on resume the entry deliberately
 * points to the old, to-be-reloaded file; the throwaway transcript of the
 * starting process is not recorded).
 * Read-merge-write with atomic rename; parallel starts may overwrite each
 * other last-write-wins — the minimum tolerates that (window ~µs).
 */
export function registerAgentStart(cwd: string, opts: { name?: string; sessionFile?: string | null }): AgentRecord {
  const name = opts.name || ANON_KEY;
  const rec: AgentRecord = {
    uuid: randomUUID(),
    pid: process.pid,
    startedAt: new Date().toISOString(),
    sessionFile: opts.sessionFile !== undefined ? opts.sessionFile : null,
  };
  const reg = readAgentRegistry(cwd); // read fresh (parallel-start window minimal)
  reg[name] = rec;
  const dir = path.join(cwd, ".mux");
  fs.mkdirSync(dir, { recursive: true });
  const file = registryFile(cwd);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ agents: reg }, null, 2) + "\n");
  fs.renameSync(tmp, file); // atomic
  return rec;
}

/** Back-fill the session file of an already registered agent (resume ran:
 *  the reloaded file is now the current one). */
export function attachSessionFile(cwd: string, name: string, sessionFile: string): void {
  const reg = readAgentRegistry(cwd);
  if (!reg[name]) return; // never registered → do nothing
  reg[name].sessionFile = sessionFile;
  const file = registryFile(cwd);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ agents: reg }, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

// ─── Rooms (Phase C1):Membership-Dateien + Ziel-Expansion ───────────────────
// Membership DAUERHAFT in <cwd>/.mux/rooms/<name>.json = { members: [...] }.
// Versand erfolgt per Client-Expansion: #room-Ziele werden LOKAL in ein
// targets[]-Array-expanded; der Server fannt pro Ziel durch resolveTarget
// (Space/Familie greifen) — Server bleibt zustandslos.

const ROOM_NAME_RE = /^[\w][\w.-]*$/; // keine Slashes/Sonderzeichen (Dateiname)

function roomFile(cwd: string, room: string): string {
  return path.join(cwd, ".mux", "rooms", `${room}.json`);
}

/** Raum beitreten: append+dedup in <cwd>/.mux/rooms/<name>.json, atomic
 *  merge-write, wirft NIE (Auto-Join darf den Start nie kippen). */
export function joinRooms(cwd: string, name: string, rooms: string[]): void {
  if (!name || !Array.isArray(rooms)) return;
  for (const room of rooms) {
    const r = String(room ?? "").trim();
    if (!r || !ROOM_NAME_RE.test(r)) continue; // ungültige Namen überspringen
    try {
      const file = roomFile(cwd, r);
      let members: string[] = [];
      try { const doc = JSON.parse(fs.readFileSync(file, "utf8")); if (Array.isArray(doc?.members)) members = doc.members.map(String); } catch { /* leer */ }
      if (members.includes(name)) continue; // dedup — nichts zu tun
      members.push(name);
      members.sort();
      const tmp = `${file}.tmp`;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify({ members }, null, 2) + "\n");
      fs.renameSync(tmp, file); // atomic
    } catch { /* nie werfen */ }
  }
}

/** #room-Ziel auflösen: Mitglieder aus <cwd>/.mux/rooms/<room>.json, ohne
 *  den Sender selbst. Pure (nur fs) — Fehler als { ok:false, error }.
 *  Unbekannter Raum (Datei fehlt/leer) → Fehler „unknown room #name". */
export function expandRoomTarget(cwd: string, room: string, selfName: string): { ok: true; members: string[] } | { ok: false; error: string } {
  const r = String(room ?? "").trim();
  if (!ROOM_NAME_RE.test(r)) return { ok: false, error: `invalid room name '#${room}'` };
  let members: string[] = [];
  try { const doc = JSON.parse(fs.readFileSync(roomFile(cwd, r), "utf8")); if (Array.isArray(doc?.members)) members = doc.members.map(String); } catch { /* fehlt */ }
  members = members.filter((m) => m && m !== selfName);
  if (members.length === 0) return { ok: false, error: `unknown room #${r} (no members or empty file)` };
  return { ok: true, members };
}

// ─── Server boot (idempotent) ────────────────────────────────────────────────

async function healthz(url = muxUrl(), timeoutMs = 1500): Promise<boolean> {
  try { const r = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(timeoutMs) }); return r.ok; }
  catch { return false; }
}

/**
 * Guarantee the server: healthy server ⇒ do nothing; otherwise spawn a
 * detached `node server.ts` process (log: <cwd>/.mux/server.log) and wait
 * until healthy. Returns: true if reachable.
 */
export async function ensureServer(cwd: string): Promise<boolean> {
  const url = muxUrl();
  if (await healthz(url)) return true;

  const logDir = path.join(cwd, ".mux");
  fs.mkdirSync(logDir, { recursive: true });
  const logFile = path.join(logDir, "server.log");
  const out = fs.openSync(logFile, "a");
  const nodeBin = resolveNodeBin();
  try {
    const child = spawn(nodeBin, [SERVER_TS], {
      detached: true,
      stdio: ["ignore", out, out],
      env: { ...process.env, MUX_PORT: String(muxPort()) },
      cwd,
    });
    child.on("error", (e) => { try { fs.appendFileSync(logFile, `[spawn] ERROR: ${e.message}\n`); } catch {} });
    child.unref();
  } catch (e: any) {
    try { fs.appendFileSync(logFile, `[spawn] THREW: ${e?.message || e}\n`); } catch {}
  } finally {
    try { fs.closeSync(out); } catch {}
  }

  // Wait until healthy (race: a parallel session start may win —
  // the second spawn then hits EADDRINUSE and dies, the first one listens).
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (await healthz(url, 1000)) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

// ─── Send message ─────────────────────────────────────────────────────────

export async function sendMsg(serverUrl: string, from: string, to: string, text: string, space?: string, parent?: string, urgent?: boolean, context?: string[], targets?: string[], room?: string): Promise<any> {
  const res = await fetch(`${serverUrl}/msg`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ from, to, text, ...(space ? { space } : {}), ...(parent ? { parent } : {}), ...(urgent === false ? { urgent: false } : {}), ...(Array.isArray(context) && context.length > 0 ? { context } : {}), ...(Array.isArray(targets) && targets.length > 0 ? { targets } : {}), ...(room ? { room } : {}) }),
    signal: AbortSignal.timeout(10_000),
  });
  let data: any = null;
  try { data = await res.json(); } catch { /* unreadable body */ }
  if (!res.ok || !data?.ok) throw new Error(String(data?.error || `HTTP ${res.status}`));
  return data;
}

export async function listSessions(serverUrl: string): Promise<any[]> {
  const res = await fetch(`${serverUrl}/sessions`, { signal: AbortSignal.timeout(5000) });
  const data: any = await res.json();
  return Array.isArray(data?.sessions) ? data.sessions : [];
}

// ─── Receiving (SSE) ────────────────────────────────────────────────────────────

export type TalkState = {
  active: boolean;
  runBusy: boolean;
  /** Gesehene msg-Ids (Dedup bei Redelivery — Spec Delivery v1). Ringpuffer. */
  seen?: string[];
};

/**
 * SSE reader: keeps the connection open, injects incoming messages into pi.
 * Runs until state.active=false (session_shutdown) or process end.
 * A broken frame costs a frame — never the reader.
 */
export async function receiveLoop(pi: any, session: SessionInfo, state: TalkState): Promise<void> {
  const url = muxUrl();
  while (state.active) {
    let res: Response | null = null;
    try {
      res = await fetch(
        `${url}/events?uuid=${encodeURIComponent(session.uuid)}&name=${encodeURIComponent(session.name)}&pid=${session.pid}${session.space ? `&space=${encodeURIComponent(session.space)}` : ""}${session.parent ? `&parent=${encodeURIComponent(session.parent)}` : ""}`,
        { signal: signalFor(state) },
      );
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (state.active) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf("\n\n")) !== -1) {
          const raw = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          try { ingestFrame(raw, pi, state, session); }
          catch (e: any) { process.stderr.write(`[mux] frame error (frame skipped): ${e?.message || e}\n`); }
        }
      }
    } catch {
      // Server unreachable / connection dropped → retry (only while active).
    } finally {
      try { await res?.body?.cancel(); } catch { /* ok */ }
    }
    if (state.active) await new Promise((r) => setTimeout(r, 2000));
  }
}

/** Own abort signal for the SSE fetch (one controller per state). */
const abortControllers = new WeakMap<object, AbortController>();
function signalFor(state: TalkState): AbortSignal {
  let c = abortControllers.get(state);
  if (!c) { c = new AbortController(); abortControllers.set(state, c); }
  return c.signal;
}
export function stopReceiving(state: TalkState): void {
  state.active = false;
  abortControllers.get(state)?.abort();
}

/**
 * Process ONE SSE frame: every message is injected into pi IMMEDIATELY on
 * arrival (deliverAs default = steer, triggerTurn:true):
 *  - run active → steering: pi places the message before the next LLM call
 *  - idle      → triggerTurn starts its own turn immediately
 *  - turn-end race (the old bug window): pi knows the state itself;
 *    triggerTurn:true guarantees a turn in both cases — no own pending
 *    queue, no parking, no double delivery.
 *
 * Phase B2: Frame mit `urgent: false` = „wenn du frei bist“ →
 * deliverAs:"followUp" (pi reiht HINTER den laufenden Run ein, statt
 * mid-run zu steuern) + triggerTurn:true für den Idle-Fall.
 */
/** Ack an den Server (Spec Delivery v1): entfernt Ids aus der Ziel-Outbox.
 *  Feuer-and-forget — ein Ack-Verlust darf die Zustellung NICHT kippen
 *  (höchstens eine Redelivery später; Dedup fängt das ab). */
export function postAck(serverUrl: string, uuid: string, ids: string[]): void {
  if (!ids.length) return;
  fetch(`${serverUrl}/ack`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ uuid, ids }),
    signal: AbortSignal.timeout(5_000),
  }).catch(() => { /* still — Dedup deckt Ack-Verlust ab */ });
}

const SEEN_LIMIT = 200;

export function ingestFrame(raw: string, pi: any, state: TalkState, session: SessionInfo): void {
  if (!state.active) return;
  const ackIds: string[] = [];
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data: ")) continue; // ignore comments (keepalive)
    const msg = JSON.parse(line.slice(6));
    // Never react to our own messages.
    if (msg.from === session.uuid || msg.from === session.name) continue;
    // Dedup (at-least-once): Redelivery trägt DIESELBE id — ignorieren, wenn
    // schon gesehen. Ack trotzdem senden (Server räumt die Outbox auf).
    if (msg.id) {
      state.seen ??= [];
      if (state.seen.includes(msg.id)) {
        if (state.seen.includes(msg.id)) ackIds.push(msg.id);
        continue;
      }
      state.seen.push(msg.id);
      if (state.seen.length > SEEN_LIMIT) state.seen.shift();
    }
    // Phase B3: Context-Referenzen beim EMPFÄNGER einbacken (Empfänger-cwd,
    // aktuelle Dateien) — Block VOR dem Reply-Note.
    const ctxBlock = Array.isArray(msg.context) && msg.context.length > 0
      ? expandContextRefs(session.cwd ?? process.cwd(), msg.context)
      : "";
    pi.sendMessage(
      {
        customType: "mux-message",
        content: muxMessageContent(msg, ctxBlock),
        display: true,
        details: msg,
      },
      msg.urgent === false
        ? { triggerTurn: true, deliverAs: "followUp" }
        : { triggerTurn: true },
    );
    if (msg.id) ackIds.push(msg.id);
  }
  postAck(muxUrl(), session.uuid, ackIds);
}

/**
 * Note to the model appended to the incoming content: without it models
 * simply reply with text — and text is invisible in mux.
 * The TUI renderer hides it again (stripMuxReplyNote).
 */
export const MUX_REPLY_NOTE = "Nobody reads your plain-text output. Use the message tool to respond. (Messages may be duplicated on redelivery — treat as at-least-once; if unsure, ask.)";

/** Build incoming content: sender prefix + text + (Context-Block) + reply note. */
export function muxMessageContent(msg: { from: string; text: string }, contextBlock = ""): string {
  return `[Message from ${msg.from}]\n\n${msg.text}`
    + (contextBlock ? `\n\n${contextBlock}` : "")
    + `\n\n(${MUX_REPLY_NOTE})`;
}

/** Remove the reply note from the content (for the TUI rendering). */
export function stripMuxReplyNote(content: string): string {
  // Greedy bis zur LASTEN Klammer: der Hinweis darf verschachtelte Klammern
  // enthalten (z.B. „…(at-least-once…)").
  return content.replace(/\n\n\(Nobody reads your plain-text output.*\)\s*$/, "");
}

// ─── Phase B3: Context-Referenzen (docs/spec-phase-b.md) ────────────────────
// Referenzen als "pfad" oder "pfad:start-end" (Zeilen inclusive, relativ zum
// Empfänger-cwd). Gebundene Inlining: max. 40 Zeilen UND ~4 KB pro Referenz;
// max. 3 Referenzen voll eingebacken, weitere nur als Referenzliste.
// PURE Funktion (kein pi, kein fetch/Netzwerk) — deterministisch testbar.

const CTX_MAX_LINES = 40;
const CTX_MAX_BYTES = 4096;
const CTX_MAX_EMBEDDED = 3;

/**
 * Backt Context-Referenzen aus `refs` als Blöcke ein (leer = nichts).
 * Nicht auflösbar/abgelehnt/cap ⇒ Referenz bleibt als Textzeile sichtbar:
 * `[context] <ref> (not embedded: <grund>)`. Snapshot-Zeitstempel macht
 * wandernde Zeilennummern evident.
 */
export function expandContextRefs(cwd: string, refs: string[], now: Date = new Date()): string {
  const stamp = now.toTimeString().slice(0, 8); // HH:MM:SS (lokal)
  const root = path.resolve(cwd);
  const out: string[] = [];
  let embedded = 0;
  for (const raw of Array.isArray(refs) ? refs : []) {
    const ref = String(raw ?? "").trim();
    if (!ref) continue;
    // "pfad:start-end" (Zeilen inclusive) oder reiner Pfad.
    const m = /^(.+?):(\d+)-(\d+)$/.exec(ref);
    const filePath = m ? m[1] : ref;
    let start = m ? Number(m[2]) : 1;
    let count = m ? Number(m[3]) - Number(m[2]) + 1 : Infinity;

    // Validierung: nur relativ, kein ..-Escape (Spec: kein absoluter Pfad).
    if (!filePath || path.isAbsolute(filePath) || filePath.split(/[\\/]/).includes("..")) {
      out.push(`[context] ${ref} (not embedded: Pfad-Escape/absolut verboten)\n`);
      continue;
    }
    if (embedded >= CTX_MAX_EMBEDDED) {
      out.push(`[context] ${ref} (not embedded: cap ${CTX_MAX_EMBEDDED} erreicht)\n`);
      continue;
    }
    const abs = path.resolve(root, filePath);
    if (!abs.startsWith(root + path.sep)) {
      out.push(`[context] ${ref} (not embedded: enthaelt .. aus cwd)\n`);
      continue;
    }
    let content: string;
    try { content = fs.readFileSync(abs, "utf8"); }
    catch { out.push(`[context] ${ref} (not embedded: nicht gefunden/nicht lesbar)\n`); continue; }

    const lines = content.split("\n");
    if (start < 1) start = 1;
    if (!Number.isFinite(count) || count < 0) count = lines.length;
    const ranged = lines.slice(start - 1, start - 1 + count);
    // Zeilen-Cap: mehr als 40 angefragt → Kürzung markieren.
    const slice = ranged.slice(0, CTX_MAX_LINES);
    if (slice.length === 0) {
      out.push(`[context] ${ref} (not embedded: Bereich leer/ausserhalb Dateiende)\n`);
      continue;
    }
    // ~4 KB-Cap: ganze Zeilen bis zum Budget; passt schon die erste Zeile
    // nicht → diese hart auf Byte-Grenze kürzen.
    const kept: string[] = [];
    let bytes = 0;
    for (const line of slice) {
      const lb = Buffer.byteLength(line) + 1;
      if (bytes + lb > CTX_MAX_BYTES) break;
      kept.push(line);
      bytes += lb;
    }
    let truncated = kept.length < slice.length || ranged.length > CTX_MAX_LINES;
    if (kept.length === 0 && slice.length > 0) {
      let cut = "";
      for (const ch of slice[0]) {
        if (Buffer.byteLength(cut + ch) > CTX_MAX_BYTES - 32) break;
        cut += ch;
      }
      kept.push(cut);
      truncated = true;
    }
    let text = kept.join("\n") + "\n";
    if (truncated) text += "…(abgeschnitten: cap 40 Zeilen / ~4 KB)…\n";
    out.push(`── ${ref} (snapshot ${stamp}) ──\n${text}`);
    embedded++;
  }
  return out.join("\n");
}

// ─── Tool + command registration ───────────────────────────────────────────

export function registerTalk(pi: any, getSession: () => SessionInfo | null, Type: any): void {
  pi.registerTool({
    name: "message",
    label: "Message",
    description:
      "Send a message to another pi-mux agent (name, uuid prefix, or '#room' for a room). " +
      "Asynchronous: the reply arrives later as a new incoming message; do not wait or poll for it. " +
      "urgent=false sends non-urgent: the recipient receives it as a follow-up ('when free') instead of interrupting. " +
      "context: attach file excerpts (relative paths, optional ':start-end' line range) the recipient receives inline. " +
      "'#room' targets expand locally to all room members (membership: .mux/rooms/<name>.json).",
    promptSnippet: "Message another pi-mux agent; replies arrive later as new messages",
    promptGuidelines: [
      "Use the message tool to communicate with other pi-mux agents; they cannot see your conversation.",
      "After sending, end your turn. The reply arrives automatically as a new incoming message.",
    ],
    parameters: Type.Object({
      target: Type.String({ description: "Recipient: agent name, unique uuid prefix, or '#room' for a room broadcast" }),
      message: Type.String({ description: "Complete, self-contained message for the recipient" }),
      urgent: Type.Optional(Type.Boolean({ description: "true (default): deliver NOW (steering mid-run). false: deliver as follow-up ('when the recipient is free')." })),
      context: Type.Optional(Type.Array(Type.String(), { description: "Context references relative to your project root, e.g. ['src/server.ts:63-70', 'docs/spec-phase-b.md'] — the recipient receives the excerpts inline." })),
    }),
    async execute(_id: string, input: any) {
      const s = getSession();
      if (!s) return { content: [{ type: "text", text: "Error: no mux session registered." }], details: {} };
      try {
        // Phase C1: #room-Ziele expandieren LOKAL zu targets[] (Client-Expansion —
        // der Server fannt pro Ziel durch resolveTarget; Space/Familie greifen dort).
        let targets: string[] | undefined;
        let room: string | undefined;
        const targetStr = String(input.target);
        if (targetStr.startsWith("#")) {
          const roomName = targetStr.slice(1);
          const exp = expandRoomTarget(s.cwd, roomName, s.name);
          if (!exp.ok) return { content: [{ type: "text", text: `Error: ${exp.error}` }], details: {} };
          targets = exp.members;
          room = roomName;
        }
        const data = await sendMsg(muxUrl(), s.name, targetStr, String(input.message), s.space, s.parent, input?.urgent === false ? false : undefined, Array.isArray(input?.context) ? input.context : undefined, targets, room);
        const queued = Array.isArray(data?.delivered) && data.delivered.length === 0 && data?.queued;
        return {
          content: [{ type: "text", text: queued
            ? `${input.target} is offline — message queued (delivered on reconnect). Receipt only — no reply or further action needed; end your turn.`
            : `Delivered to ${input.target}. Receipt only — no reply or further action needed; end your turn now. Do NOT send another message in response to this receipt.` }],
          details: data,
        };
      } catch (e: any) {
        return { content: [{ type: "text", text: `Error: message not delivered: ${e?.message || e}` }], details: {} };
      }
    },
  });

  pi.registerTool({
    name: "list_agents",
    label: "List Agents",
    description:
      "List other pi-mux agents currently connected in the same space (excluding yourself). " +
      "Returns name, uuid prefix and pid per agent — use before messaging to check who is reachable.",
    promptSnippet: "List connected pi-mux agents in the current space",
    promptGuidelines: [
      "Use list_agents to discover reachable message targets in the current space before sending.",
    ],
    parameters: Type.Object({}),
    async execute(_id: string, _input: any) {
      const s = getSession();
      if (!s) return { content: [{ type: "text", text: "Error: no mux session registered." }], details: {} };
      try {
        const sessions = await listSessions(muxUrl());
        // Same filter as /mux and server routing: own space + legacy without space.
        const peers = sessions
          .filter((x: any) => x.uuid !== s.uuid)
          .filter((x: any) => !s.space || !x.space || x.space === s.space)
          .filter((x: any) => sameFamily(s, x));
        // Presence from <cwd>/.mux/status.json (best effort).
        let statusMap: Record<string, any> = {};
        try { statusMap = statusRead(s.cwd) || {}; } catch { /* missing ⇒ no status */ }
        const age = (iso: any) => {
          if (typeof iso !== "string") return "?";
          const sec = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
          return sec < 90 ? `${sec}s` : sec < 5400 ? `${Math.round(sec / 60)}min` : `${Math.round(sec / 3600)}h`;
        };
        const lines = peers.length
          ? peers.map((x: any) => {
              const st = statusMap[x.name];
              const status = st ? ` [${st.state}${st.since ? ` since ${age(st.since)}` : ""}]` : "";
              const task = st?.task ? ` — “${st.task}”` : "";
              return `- ${x.name} (uuid ${String(x.uuid).slice(0, 8)}…, pid ${x.pid})${status}${task}`;
            }).join("\n")
          : "(no other agents connected in your space)";
        return { content: [{ type: "text", text: `Connected in space ${s.space ?? "(legacy/global)"}:\n${lines}` }], details: { count: peers.length } };
      } catch (e: any) {
        return { content: [{ type: "text", text: `Error: server not reachable: ${e?.message || e}` }], details: {} };
      }
    },
  });

  pi.registerTool({
    name: "set_status",
    label: "Set Status",
    description:
      "Set or clear your short status line in the swarm presence file " +
      "(<cwd>/.mux/status.json) — e.g. current task or held resources. " +
      "Empty task clears it. Visible via list_agents.",
    promptSnippet: "Announce your current task/resources to the swarm",
    parameters: Type.Object({
      task: Type.String({ description: "Short status text; empty string clears it" }),
    }),
    async execute(_id: string, input: any) {
      const s = getSession();
      if (!s) return { content: [{ type: "text", text: "Error: no mux session registered." }], details: {} };
      try {
        statusSetTask(s.cwd, s.name, String(input?.task ?? ""));
        const t = String(input?.task ?? "").trim();
        return { content: [{ type: "text", text: t ? `Status set: “${t}”` : "Status cleared." }], details: {} };
      } catch (e: any) {
        return { content: [{ type: "text", text: `Error: ${e?.message || e}` }], details: {} };
      }
    },
  });

  pi.registerCommand("mux", {
    description: "pi-mux: session info, connected agents",
    handler: async (_args: string, ctx: any) => {
      const s = getSession();
      if (!s) { ctx.ui.notify("mux: no session registered", "error"); return; }
      let peers = "(server not reachable)";
      try {
        const sessions = await listSessions(muxUrl());
        // Space consistency with the server routing logic: a space client sees
        // only peers of the same space + legacy sessions without a space
        // (migration window).
        // Plus family channel: only parent/children if a `parent` is declared.
        peers = sessions
          .filter((x: any) => x.uuid !== s.uuid)
          .filter((x: any) => !s.space || !x.space || x.space === s.space)
          .filter((x: any) => sameFamily(s, x))
          .map((x: any) => x.name)
          .join(", ") || "(no other agents connected in your space)";
      } catch { /* server down — message stays default */ }
      ctx.ui.notify(`mux: you are '${s.name}' (${s.uuid}) · server ${muxUrl()} · connected: ${peers}`, "info");
    },
  });

  // ─── Phase C2: Handoff-Tools (docs/spec-phase-c.md, docs/spec-handoffs.md) ────
  // Bewusst am ENDE von registerTalk: separates Hunk für saubere Merges.

  pi.registerTool({
    name: "save_handoff",
    label: "Save Handoff",
    description:
      "Write a handoff note as Markdown to <cwd>/.mux/handoffs/<task>.md " +
      "(sections Summary / Next / Open-Points / Context). Overwrites an " +
      "existing handoff for the same task (fresh ts). context = file references " +
      "(B3-style 'pfad:zeilen') stored verbatim under ## Context.",
    promptSnippet: "Write a task handoff note for other agents to pick up",
    promptGuidelines: [
      "Before handing a task over (or when it is interrupted), call save_handoff with a self-contained summary, next steps, and open points — the successor loads it via load_handoff.",
    ],
    parameters: Type.Object({
      task: Type.String({ description: "Task name used as file name (letters/digits . _ - : , no slashes or '..')" }),
      summary: Type.String({ description: "What was done / current state — self-contained" }),
      next: Type.Optional(Type.String({ description: "Suggested next steps for the successor" })),
      context: Type.Optional(Type.Array(Type.String(), { description: "Context references ('pfad:zeilen'), stored verbatim under ## Context" })),
    }),
    async execute(_id: string, input: any) {
      const s = getSession();
      if (!s) return { content: [{ type: "text", text: "Error: no mux session registered." }], details: {} };
      const task = String(input?.task ?? "");
      if (!isValidTaskName(task)) {
        return { content: [{ type: "text", text: "Error: invalid task name (no slashes/'..', max 64 chars, [A-Za-z0-9._:-])." }], details: {} };
      }
      const ok = saveHandoff(s.cwd, task, s.name, String(input?.summary ?? ""), {
        next: input?.next !== undefined ? String(input.next) : undefined,
        context: Array.isArray(input?.context) ? input.context.map(String) : undefined,
      });
      return ok
        ? { content: [{ type: "text", text: `Handoff saved: .mux/handoffs/${task}.md` }], details: { task, path: `.mux/handoffs/${task}.md` } }
        : { content: [{ type: "text", text: "Error: handoff could not be written." }], details: {} };
    },
  });

  pi.registerTool({
    name: "load_handoff",
    label: "Load Handoff",
    description: "Return the Markdown content of a handoff note (.mux/handoffs/<task>.md) — the successor's starting point for a task.",
    promptSnippet: "Load a task handoff note",
    promptGuidelines: [
      "Use list_handoffs to see what handoffs exist, then load_handoff to read the one for your task.",
    ],
    parameters: Type.Object({
      task: Type.String({ description: "Task name of the handoff to load" }),
    }),
    async execute(_id: string, input: any) {
      const s = getSession();
      if (!s) return { content: [{ type: "text", text: "Error: no mux session registered." }], details: {} };
      const task = String(input?.task ?? "");
      const content = loadHandoff(s.cwd, task);
      return content === null
        ? { content: [{ type: "text", text: `No handoff found for task '${task}'.` }], details: {} }
        : { content: [{ type: "text", text: content }], details: { task } };
    },
  });

  pi.registerTool({
    name: "list_handoffs",
    label: "List Handoffs",
    description: "List existing handoff notes (.mux/handoffs/) as a task+from+ts table, oldest first.",
    promptSnippet: "List available task handoff notes",
    promptGuidelines: [
      "Use list_handoffs before starting assigned work to check whether a handoff note exists for the task.",
    ],
    parameters: Type.Object({}),
    async execute(_id: string, _input: any) {
      const s = getSession();
      if (!s) return { content: [{ type: "text", text: "Error: no mux session registered." }], details: {} };
      const rows = listHandoffs(s.cwd);
      const lines = rows.length
        ? rows.map((r) => `- ${r.task} · from ${r.from} · ${r.ts}`).join("\n")
        : "(no handoffs)";
      return { content: [{ type: "text", text: `Handoffs:\n${lines}` }], details: { count: rows.length } };
    },
  });
}