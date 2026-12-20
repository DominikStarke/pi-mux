/**
 * pi-mux telegram — Integration in die pi-Session (Extension-Lebenszyklus).
 *
 * Eine kleine, testbare Hilfe um den Poller (src/telegram/runtime.ts →
 * ensurePoller) aus einer pi-Session heraus zu starten:
 *
 *   - startet NUR bei explizitem Opt-in `TELEGRAM_POLL=1` — ohne das bleibt die
 *     Integration völlig still (kein Warning, kein Notify, kein Starteraufruf);
 *   - wird vom Aufrufer (src/index.ts) NACH erfolgreichem ensureServer aufgerufen —
 *     der Poller liefert Nachrichten über die Server-Ingress-Route ein, ohne
 *     laufenden Server ist die Zustellung wirkungslos;
 *   - Fehler UND Exceptions werden als Warning-Text zurückgegeben (nie werfen),
 *     der Token ist dabei immer redigiert;
 *   - der Starter ist injizierbar (`ensureImpl`) — Tests brauchen weder Node-Child
 *     noch Locks noch echte Umgebungsvariablen.
 *
 * Lebensdauer wie der mux-Server: workspace-weit, detached, überlebt
 * session_shutdown — gestoppt wird hier NICHTS (kein Stop/Kill).
 */
import { ensurePoller } from "./runtime.ts";
import { redactSecret } from "./shared.ts";

export type PollerStartOutcome = {
  /** true = Poller-Spawn angestoßen (oder bereits laufend). */
  ok: boolean;
  /** true = nichts getan, weil das Opt-in fehlt (Aufrufer bleibt komplett still). */
  skipped?: boolean;
  /** Warning-Text für ctx.ui.notify — niemals leer, niemals mit dem Token. */
  warning?: string;
};

export type PollerStartOptions = {
  /** Env-Wert für TELEGRAM_POLL (Default: process.env.TELEGRAM_POLL). */
  poll?: string;
  /** Bot-Token (Default: process.env.TELEGRAM_BOT_TOKEN) — nur für Tests/Override. */
  token?: string;
  /** Injizierbarer Starter (Default: ensurePoller aus runtime.ts). */
  ensureImpl?: (cwd: string) => { ok: boolean; spawned?: boolean; already?: boolean; error?: string };
};

/**
 * Poller-startversuch für eine Session. Wirft NIE.
 * Rückgabe deterministisch: {ok:false, skipped:true} bei Opt-out, sonst
 * {ok, warning?}. Ein `already` (lebender Holder) ist kein Fehler.
 */
export function startTelegramPoller(cwd: string, opts?: PollerStartOptions): PollerStartOutcome {
  const token = opts?.token ?? process.env.TELEGRAM_BOT_TOKEN;
  const poll = opts?.poll ?? process.env.TELEGRAM_POLL;
  const ensure = opts?.ensureImpl ?? ensurePoller;

  // Opt-out: komplett still — kein Starteraufruf, keine Meldung.
  if (poll !== "1") return { ok: false, skipped: true };

  // Opt-in ohne Token ist eine unvollständige Konfiguration → Warning.
  if (!token) return { ok: false, warning: "TELEGRAM_POLL=1 gesetzt, aber TELEGRAM_BOT_TOKEN fehlt — Poller nicht gestartet." };

  let res: { ok: boolean; spawned?: boolean; already?: boolean; error?: string };
  try {
    res = ensure(cwd);
  } catch (e: any) {
    return { ok: false, warning: redactSecret(token, `Poller-Start fehlgeschlagen: ${e?.message || e}`) };
  }
  // Nur ein ausdrücklich wahres `ok` ist Erfolg: undefined/null/false (kaputter
  // Starter, falsche Signatur) sind ein Fehler, nicht stilles Scheitern.
  if (res?.ok === true) return { ok: true };
  return { ok: false, warning: redactSecret(token, String(res?.error || "Poller-Start fehlgeschlagen (unbekannter Fehler)")) };
}