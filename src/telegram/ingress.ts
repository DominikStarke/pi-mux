/**
 * pi-mux telegram — Ingress-Handler (Factory).
 *
 * Externe Telegram-Nachrichten (vom Poller, loopback) direkt in die bestehende
 * Delivery-Pipeline: resolveTarget MIT Space- + Family-Filter (wirksam — ein Ziel
 * mit `parent` wird mit 403 blockiert, nie still), Offline → Outbox, klare
 * Fehler statt stiller Drops. Dedup liegt beim Client (seen-ring) — Redelivery
 * nutzt dieselbe id.
 *
 * bewusst dependency-injiziert (conns/knownPeers/resolveTarget/… vom Server),
 * damit server.ts klein bleibt und der Handler standalone testbar ist.
 */

export type IngressDeps = {
  conns: Map<string, any>;
  knownPeers: Map<string, any>;
  resolveTarget: (to: string, from: string, space?: string, parent?: string, uuid?: string) => any[];
  resolveOffline: (to: string, from: string, space?: string, parent?: string) => string[];
  enqueue: (uuid: string, msg: any, space?: string) => void;
  json: (res: any, status: number, body: unknown) => void;
  readBody: (req: any) => Promise<string>;
};

export function createTelegramIngressHandler(deps: IngressDeps) {
  const { conns, resolveTarget, resolveOffline, enqueue, json, readBody } = deps;

  return async function handleIngress(req: any, res: any): Promise<void> {
    let body: any;
    try { body = JSON.parse(await readBody(req)); }
    catch { return json(res, 400, { ok: false, error: "invalid JSON body" }); }

    const id = String(body?.id ?? "");
    const to = String(body?.to ?? "").trim();
    const text = String(body?.text ?? "");
    const space = body?.space ? String(body.space) : undefined;
    const tg = body?.telegram && typeof body.telegram === "object" ? body.telegram : null;
    const chatId = tg?.chat_id != null ? String(tg.chat_id) : null;

    // Payload-Validierung: klare Fehler statt stiller Drops.
    if (!id) return json(res, 400, { ok: false, error: "id required (tg-<update_id>)" });
    if (!to) return json(res, 400, { ok: false, error: "to (target agent name/uuid) required" });
    if (!text) return json(res, 400, { ok: false, error: "text required" });
    if (!chatId) return json(res, 400, { ok: false, error: "telegram.chat_id required" });

    const msg = {
      id, ts: body?.ts || new Date().toISOString(), from: "telegram", to,
      text,
      telegram: {
        chat_id: chatId,
        message_id: tg?.message_id != null ? String(tg.message_id) : null,
        ...(tg?.sender ? { sender: tg.sender } : {}),
        is_channel_post: !!tg?.is_channel_post,
        ...(tg?.reply_to_message_id != null ? { reply_to_message_id: String(tg.reply_to_message_id) } : {}),
      },
    };

    // Zielauflösung MIT Space- + Family-Filter (externer Absender hat kein
    // parent → familyOk lässt nur elternlose Ziele durch, wie gewünscht).
    const targets = resolveTarget(to, "telegram-ingress", space, undefined, undefined)
      .filter((c: any) => c.name !== "telegram" && c.name !== "telegram-ingress");

    if (targets.length > 1) {
      return json(res, 409, {
        ok: false,
        error: `Target '${to}' is ambiguous (${targets.map((c: any) => c.name).join(", ")}).`,
        candidates: targets.map((c: any) => ({ name: c.name, uuid: c.uuid })),
      });
    }
    if (targets.length === 0) {
      // Space-Kandidaten mit identischem Namen prüfen: existiert der Name in
      // diesem Space, aber der Family-Filter blockt ihn → 403 (deutlicher als
      // 404 „not connected").
      const t = to.toLowerCase();
      const spaceHit = [...conns.values()].some(
        (c: any) => (!space || !c.space || c.space === space)
          && (c.name.toLowerCase() === t || c.uuid === to || c.name.toLowerCase().startsWith(t)),
      );
      if (spaceHit) {
        return json(res, 403, {
          ok: false,
          error: `Family-Filter blockiert externe Zustellung an '${to}' (Ziel deklariert parent) — externe Nachrichten erreichen nur elternlose Ziele.`,
        });
      }
      const offline = resolveOffline(to, "telegram-ingress", space, undefined);
      if (offline.length > 0) {
        for (const uuid of offline) enqueue(uuid, msg, deps.knownPeers.get(uuid)?.space);
        return json(res, 200, { ok: true, id, delivered: [], queued: true });
      }
      return json(res, 404, { ok: false, error: `Target '${to}' not connected/known in space ${space ?? "(none)"}.` });
    }

    const target = targets[0];
    let parked = false;
    try {
      target.res.write(`data: ${JSON.stringify({ ...msg, queued: false })}\n\n`);
    } catch {
      enqueue(target.uuid, msg, target.space);
      parked = true;
    }
    json(res, 200, { ok: true, id, delivered: parked ? [] : [target.uuid], queued: parked });
  };
}
