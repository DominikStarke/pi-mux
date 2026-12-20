/**
 * pi-mux message — HTTP client: send / sessions / ack.
 * Extracted 1:1 from the former monolithic src/message.ts (Phase 1).
 */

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
