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
import { pairingWidgetState, type WidgetState } from "./autopair.ts";
import { groupOnboardingState, readGroupBinding, syncWorkspaceClaims, type GroupOnboardingState } from "./group.ts";
import { checkGroupHealth, type GroupHealth } from "./router.ts";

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
  /** TELEGRAM_GROUP_MODE-Wert (Default process.env) — "0" = Group-Mode aus
   *  (Rollback: privates Auto-Pairing wie bisher, kein Gruppen-Onboarding). */
  groupMode?: string;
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
  /** Globales Verzeichnis für Registry/Claims (Default: globalLockDir). */
  globalDir?: string;
  /** Gruppen-Onboarding-State (Tests injizieren). */
  groupStateImpl?: (cwd: string) => Promise<GroupOnboardingState> | GroupOnboardingState;
  /** Reload-Health der Gruppen-Bindung (Tests injizieren). */
  healthImpl?: (cwd: string) => GroupHealth;
  notify?: (msg: string, type?: "info" | "warning" | "error") => void;
};

export type SessionStepsResult = {
  poller?: PollerStartOutcome;
  autoPair?: { ran: boolean; skipped?: string; state?: WidgetState };
  /** Workspace-Gruppe: Health (Bindung vorhanden) oder Onboarding-State. */
  group?: { ran: boolean; skipped?: string; chatId?: string; health?: GroupHealth; state?: GroupOnboardingState };
};

/**
 * Telegram-Session-Schritte in REIHENFOLGE Server → Router → Workspace-Gruppe
 * (Health bei bestehender Bindung, sonst Start-Group-Onboarding) → privates
 * Auto-Pairing. Group-Mode ist Default: das private Auto-Pairing wird dadurch
 * unterdrückt (kein duales Onboarding) und läuft nur mit
 * TELEGRAM_GROUP_MODE=0 (dokumentierter Rollback).
 * Wirft NIE; Fehler werden als Warning gemeldet (Token redigiert). Auto-Pairing
 * läuft nur wenn: Server ok, Poller aktiv (TELEGRAM_POLL=1), TELEGRAM_AUTO_PAIR≠0,
 * Agent ist das ROUTE_TO-Ziel (Default orchestrator), Agent hat kein parent und
 * kein bestätigter Workspace-Chat existiert. Der State wird zurückgegeben —
 * die Anzeige erfolgt als Chat-Nachricht im Aufrufer (index.ts + chat.ts),
 * NICHT als Widget und OHNE Listener.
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

  // Gate für die Telegram-Onboarding-Schritte: Poller aktiv, Token, elternloses
  // ROUTE_TO-Ziel (wie beim privaten Auto-Pairing).
  const onboardOk = poller.ok === true && !poller.skipped && !!token
    && (opts.agentName ?? "") === routeTo && !opts.hasParent;
  const onboardSkip = poller.skipped || poller.ok !== true ? "poller-nicht-aktiv"
    : !token ? "kein-token"
    : (opts.agentName ?? "") !== routeTo ? "falscher-agent" : "parent-deklariert";
  // Group-Mode ist DEFAULT: privates Auto-Pairing bleibt nur im expliziten
  // Legacy-Modus (TELEGRAM_GROUP_MODE=0) sichtbar — kein duales Onboarding.
  const groupMode = String(opts.groupMode ?? process.env.TELEGRAM_GROUP_MODE ?? "1") !== "0";

  // 3) Workspace-Gruppe: bestehende Bindung ⇒ Reload-Health (kein stiller
  //    Legacy-Fallback), sonst Onboarding-Link als Chat-Nachricht.
  if (!groupMode) {
    out.group = { ran: false, skipped: "group-mode-off" };
  } else if (!onboardOk) {
    out.group = { ran: false, skipped: onboardSkip };
  } else {
    try {
      syncWorkspaceClaims(cwd, { dir: opts.globalDir }); // Routing-Zustand aus Workspace-Dateien spiegeln
      const binding = readGroupBinding(cwd);
      if (binding) {
        const health = (opts.healthImpl ?? ((c: string) => checkGroupHealth(c, { dir: opts.globalDir })))(cwd);
        out.group = { ran: true, chatId: binding.chatId, health };
        if (!health.ok) notify(`mux: Telegram-Gruppe ${health.status}: ${health.detail ?? ""}`, "warning");
      } else {
        const state = await (opts.groupStateImpl ?? ((c: string) => groupOnboardingState(c, { dir: opts.globalDir, token })))(cwd);
        out.group = { ran: true, state };
      }
    } catch (e: any) {
      out.group = { ran: false, skipped: "fehler" };
      notify(redactSecret(token!, `Gruppen-Onboarding fehlgeschlagen: ${String(e?.message ?? e)}`), "warning");
    }
  }

  // 4) Auto-Pairing (privater Chat) — nur NACH erfolgreichem Poller-Start, nur für
  //    das elternlose ROUTE_TO-Ziel und NICHT mehr, wenn die Gruppe gebunden ist.
  try {
    if (!onboardOk) { out.autoPair = { ran: false, skipped: onboardSkip }; return out; }
    if (autoPairEnv === "0") { out.autoPair = { ran: false, skipped: "opt-out" }; return out; }
    if (groupMode) { out.autoPair = { ran: false, skipped: "group-mode" }; return out; }
    if (readGroupBinding(cwd)) { out.autoPair = { ran: false, skipped: "gruppe-gebunden" }; return out; }

    const widgetState = opts.widgetStateImpl ?? ((c: string) => pairingWidgetState(c, { token, getUsername: opts.getUsername }));
    const state = await widgetState(cwd);
    out.autoPair = { ran: true, state };
    // Hinweis: KEIN Widget-Listener mehr — die Anzeige erfolgt als Chat-
    // Nachricht (src/telegram/chat.ts) im Aufrufer (index.ts); Confirm läuft
    // ohne Listener über den Pairing-Flow selbst.
  } catch (e: any) {
    out.autoPair = { ran: false, skipped: "fehler" };
    notify(redactSecret(token, `Auto-Pairing fehlgeschlagen: ${String(e?.message || e)}`), "warning");
  }
  return out;
}