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
import { redactSecret, onPairingChanged } from "./shared.ts";
import { pairingWidgetState, pairingWidgetLines, type WidgetState } from "./autopair.ts";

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

/** Lifecycle-Räumarbeit bei wiederholtem session_start (/new, /reload): vorherigen
 *  Pairing-Listener disposen und das alte Widget über den NEUEN ctx löschen,
 *  bevor runTelegramSessionSteps läuft — sonst Listener-Leak/stale Widget bei
 *  Opt-out oder Agentenwechsel. Wirft nie. */
export function clearTelegramWidget(prevDispose: (() => void) | null, setPairingWidget?: (lines: string[] | undefined) => void): void {
  try { prevDispose?.(); } catch { /* Listener schon weg */ }
  try { setPairingWidget?.(undefined); } catch { /* Widget optional */ }
}

// ─── Session-Schritte: Server → Poller → Auto-Pairing (+ pi-Widget) ───────────

export type SessionStepsOpts = {
  /** Name des aktuellen Agenten (für ROUTE_TO-Prüfung). */
  agentName?: string;
  /** true falls der Agent ein parent deklariert (Auto-Pairing nur für elternlose Zielagenten). */
  hasParent?: boolean;
  /** Zielagent-Name (Default process.env.TELEGRAM_ROUTE_TO || "orchestrator"). */
  routeTo?: string;
  /** TELEGRAM_POLL-Wert (Default process.env). */
  poll?: string;
  /** TELEGRAM_AUTO_PAIR-Wert (Default process.env) — "0" = Opt-out. */
  autoPair?: string;
  /** Bot-Token (Default process.env.TELEGRAM_BOT_TOKEN). */
  token?: string;
  /** Server-Verfügbarkeit (Default: true — der Aufrufer hat ensureServer schon geprüft). */
  ensureServerImpl?: () => Promise<boolean> | boolean;
  /** Poller-Start (Default startTelegramPoller) — injizierbar für Tests. */
  pollerImpl?: (cwd: string) => PollerStartOutcome;
  /** Widget-Zustand (Default pairingWidgetState) — injizierbar für Tests. */
  widgetStateImpl?: (cwd: string) => Promise<WidgetState>;
  /** getUsername-Injection (Tests: kein echtes getMe). */
  getUsername?: () => Promise<string | null>;
  notify?: (msg: string, type?: "info" | "warning" | "error") => void;
  setPairingWidget?: (lines: string[] | undefined) => void;
};

export type SessionStepsResult = {
  poller?: PollerStartOutcome;
  autoPair?: { ran: boolean; skipped?: string; state?: WidgetState };
  /** Unsubscribe des Pairing-Listeners (session_shutdown). */
  dispose?: () => void;
};

/**
 * Telegram-Session-Schritte in REIHENFOLGE Server → Poller → Auto-Pairing.
 * Wirft NIE; Fehler werden als Warning gemeldet (Token redigiert). Auto-Pairing
 * läuft nur wenn: Server ok, Poller aktiv (TELEGRAM_POLL=1), TELEGRAM_AUTO_PAIR≠0,
 * Agent ist das ROUTE_TO-Ziel (Default orchestrator), Agent hat kein parent und
 * kein bestätigter Workspace-Chat existiert. Das pi-Widget wird NICHT als
 * Modellnachricht gesendet, sondern via setPairingWidget (string[]/undefined)
 * gepflegt; bei Bestätigung (emitPairingChanged) wird es neu gerendert/cleared.
 */
export async function runTelegramSessionSteps(cwd: string, opts: SessionStepsOpts = {}): Promise<SessionStepsResult> {
  const token = opts.token ?? process.env.TELEGRAM_BOT_TOKEN;
  const routeTo = opts.routeTo ?? process.env.TELEGRAM_ROUTE_TO ?? "orchestrator";
  const autoPairEnv = opts.autoPair ?? process.env.TELEGRAM_AUTO_PAIR;
  const notify = opts.notify ?? (() => {});
  const out: SessionStepsResult = {};

  // 1) Server — ohne ihn wäre die Ingress-Zustellung wirkungslos.
  let serverOk = true;
  try { serverOk = (await (opts.ensureServerImpl ?? (async () => true))()) === true; } catch { serverOk = false; }
  if (!serverOk) {
    out.autoPair = { ran: false, skipped: "server-nicht-erreichbar" };
    return out;
  }

  // 2) Poller (bestehendes Verhalten: Opt-out → komplett still).
  const poller = (opts.pollerImpl ?? startTelegramPoller)(cwd);
  out.poller = poller;
  if (poller.warning) notify(poller.warning, "warning");

  // 3) Auto-Pairing — nur NACH erfolgreichem Poller-Start und nur für das
  //    elternlose ROUTE_TO-Ziel; niemals session_start kippen, Token nie loggen.
  try {
    if (poller.skipped || poller.ok !== true) { out.autoPair = { ran: false, skipped: "poller-nicht-aktiv" }; return out; }
    if (autoPairEnv === "0") { out.autoPair = { ran: false, skipped: "opt-out" }; return out; }
    if (!token) { out.autoPair = { ran: false, skipped: "kein-token" }; return out; }
    if ((opts.agentName ?? "") !== routeTo) { out.autoPair = { ran: false, skipped: "falscher-agent" }; return out; }
    if (opts.hasParent) { out.autoPair = { ran: false, skipped: "parent-deklariert" }; return out; }

    const widgetState = opts.widgetStateImpl ?? ((c: string) => pairingWidgetState(c, { token, getUsername: opts.getUsername }));
    const render = async () => {
      const state = await widgetState(cwd);
      opts.setPairingWidget?.(pairingWidgetLines(state));
      return state;
    };
    const state = await render();
    out.autoPair = { ran: true, state };
    // Bestätigung (Tool im selben Prozess) → Widget neu rendern/clear.
    out.dispose = onPairingChanged(() => { render().catch(() => {}); });
  } catch (e: any) {
    out.autoPair = { ran: false, skipped: "fehler" };
    notify(redactSecret(token, `Auto-Pairing fehlgeschlagen: ${String(e?.message || e)}`), "warning");
  }
  return out;
}