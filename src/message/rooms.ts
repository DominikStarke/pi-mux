/**
 * pi-mux message — rooms (Phase C1): Membership-Dateien + Ziel-Expansion.
 * Extracted 1:1 from the former monolithic src/message.ts (Phase 1).
 *
 * Membership DAUERHAFT in <cwd>/.mux/rooms/<name>.json = { members: [...] }.
 * Sending happens through client expansion: #room targets are expanded
 * LOCALLY into a targets[] array; the server fans out per target through
 * resolveTarget
 * (Space/Familie greifen) — Server bleibt zustandslos.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const ROOM_NAME_RE = /^[\w][\w.-]*$/; // no slashes/special characters (file name)

function roomFile(cwd: string, room: string): string {
  return path.join(cwd, ".mux", "rooms", `${room}.json`);
}

/** Raum beitreten: append+dedup in <cwd>/.mux/rooms/<name>.json, atomic
 *  merge-write, never throws (auto-join must never fail the start). */
export function joinRooms(cwd: string, name: string, rooms: string[]): void {
  if (!name || !Array.isArray(rooms)) return;
  for (const room of rooms) {
    const r = String(room ?? "").trim();
    if (!r || !ROOM_NAME_RE.test(r)) continue; // skip invalid names
    try {
      const file = roomFile(cwd, r);
      let members: string[] = [];
      try { const doc = JSON.parse(fs.readFileSync(file, "utf8")); if (Array.isArray(doc?.members)) members = doc.members.map(String); } catch { /* leer */ }
if (members.includes(name)) continue; // dedup — nothing to do
      members.push(name);
      members.sort();
      const tmp = `${file}.tmp`;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify({ members }, null, 2) + "\n");
      fs.renameSync(tmp, file); // atomic
    } catch { /* nie werfen */ }
  }
}

/** Resolve a #room target: members from <cwd>/.mux/rooms/<room>.json, without
 *  the sender itself. Pure (fs only) — errors as { ok:false, error }.
 *  An unknown room (file missing/empty) → the error "unknown room #name". */
export function expandRoomTarget(cwd: string, room: string, selfName: string): { ok: true; members: string[] } | { ok: false; error: string } {
  const r = String(room ?? "").trim();
  if (!ROOM_NAME_RE.test(r)) return { ok: false, error: `invalid room name '#${room}'` };
  let members: string[] = [];
  try { const doc = JSON.parse(fs.readFileSync(roomFile(cwd, r), "utf8")); if (Array.isArray(doc?.members)) members = doc.members.map(String); } catch { /* fehlt */ }
  members = members.filter((m) => m && m !== selfName);
  if (members.length === 0) return { ok: false, error: `unknown room #${r} (no members or empty file)` };
  return { ok: true, members };
}
