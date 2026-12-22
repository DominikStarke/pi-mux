/**
 * pi-mux telegram — Ingress-Handler (Factory).
 *
 * External Telegram messages (from the poller, loopback) go straight into the
 * existing delivery pipeline: resolveTarget WITH space + family filter (effective
 * — a target with `parent` is blocked with 403, never silently), offline →
 * outbox, clear errors instead of silent drops. Dedup lives at the client
 * (seen ring) — redelivery reuses the same id.
 *
 * deliberately dependency-injected (conns/knownPeers/resolveTarget/… from the
 * server) so server.ts stays small and the handler is testable standalone.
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

    // Target resolution WITH space + family filter (the external sender has no
    // parent → familyOk only lets parent-less targets through, as intended).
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
      // Check the space candidates with the same name: if the name exists in
      // this space but the family filter blocks it → 403 (clearer than
      // 404 „not connected").
      const t = to.toLowerCase();
      const spaceHit = [...conns.values()].some(
        (c: any) => (!space || !c.space || c.space === space)
          && (c.name.toLowerCase() === t || c.uuid === to || c.name.toLowerCase().startsWith(t)),
      );
      if (spaceHit) {
        return json(res, 403, {
          ok: false,
          error: `Family filter blocks external delivery to '${to}' (the target declares parent) — external messages only reach parent-less targets.`,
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
