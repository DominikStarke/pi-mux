/**
 * pi-mux message — rooms (Phase C1): Membership-Dateien + Ziel-Expansion.
 * Extracted 1:1 from the former monolithic src/message.ts (Phase 1).
 *
 * Membership DAUERHAFT in <cwd>/.mux/rooms/<name>.json = { members: [...] }.
 * Versand erfolgt per Client-Expansion: #room-Ziele werden LOKAL in ein
 * targets[]-Array-expanded; der Server fannt pro Ziel durch resolveTarget
 * (Space/Familie greifen) — Server bleibt zustandslos.
 */
import * as fs from "node:fs";
import * as path from "node:path";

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
