/**
 * pi-mux telegram — Integration in die pi-Session (Extension-Lebenszyklus).
 *
 * A small, testable helper to start the poller (src/telegram/runtime.ts →
 * ensurePoller) from a pi session:
 *
 *   - starts ONLY with the explicit opt-in `TELEGRAM_POLL=1` — without it the
 *     integration stays completely silent (no warning, no notify, no starter call);
 *   - is called by the caller (src/index.ts) AFTER a successful ensureServer —
 *     the poller delivers messages through the server ingress route, without a
 *     running server delivery has no effect;
 *   - errors AND exceptions are returned as warning text (never thrown), the
 *     token is always redacted;
 *   - the starter is injectable (`ensureImpl`) — tests need neither a node child
 *     nor locks nor real environment variables.
 *
 * Lifetime like the mux server: workspace-wide, detached, survives
 * session_shutdown — nothing is stopped here (no stop/kill).
 */
import { ensurePoller } from "./runtime.ts";
import { redactSecret } from "./shared.ts";
import { pairingWidgetState, type WidgetState } from "./autopair.ts";
import { groupOnboardingState, readGroupBinding, syncWorkspaceClaims, type GroupOnboardingState } from "./group.ts";
import { checkGroupHealth, type GroupHealth } from "./router.ts";

export type PollerStartOutcome = {
  /** true = a poller spawn was triggered (or one is already running). */
  ok: boolean;
  /** true = nothing done because the opt-in is missing (the caller stays silent). */
  skipped?: boolean;
  /** Warning text for ctx.ui.notify — never empty, never containing the token. */
  warning?: string;
};

export type PollerStartOptions = {
  /** Env value for TELEGRAM_POLL (default: process.env.TELEGRAM_POLL). */
  poll?: string;
  /** Bot token (default: process.env.TELEGRAM_BOT_TOKEN) — for tests/overrides only. */
  token?: string;
  /** Injectable starter (default: ensurePoller from runtime.ts). */
  ensureImpl?: (cwd: string) => { ok: boolean; spawned?: boolean; already?: boolean; error?: string };
};

/**
 * Poller start attempt for one session. NEVER throws.
 * Deterministic result: {ok:false, skipped:true} on opt-out, otherwise
 * {ok, warning?}. An `already` (live holder) is not an error.
 */
export function startTelegramPoller(cwd: string, opts?: PollerStartOptions): PollerStartOutcome {
  const token = opts?.token ?? process.env.TELEGRAM_BOT_TOKEN;
  const poll = opts?.poll ?? process.env.TELEGRAM_POLL;
  const ensure = opts?.ensureImpl ?? ensurePoller;

  // Opt-out: komplett still — kein Starteraufruf, keine Meldung.
  if (poll !== "1") return { ok: false, skipped: true };

  // Opt-in without a token is an incomplete configuration → warning.
  if (!token) return { ok: false, warning: "TELEGRAM_POLL=1 is set but TELEGRAM_BOT_TOKEN is missing — poller not started." };

  let res: { ok: boolean; spawned?: boolean; already?: boolean; error?: string };
  try {
    res = ensure(cwd);
  } catch (e: any) {
    return { ok: false, warning: redactSecret(token, `Poller-Start fehlgeschlagen: ${e?.message || e}`) };
  }
  // Only an explicitly true `ok` counts as success: undefined/null/false (broken
  // starter, wrong signature) is an error, not a silent failure.
  if (res?.ok === true) return { ok: true };
  return { ok: false, warning: redactSecret(token, String(res?.error || "Poller-Start fehlgeschlagen (unbekannter Fehler)")) };
}

/** Lifecycle cleanup on repeated session_start (/new, /reload): dispose the
 *  previous pairing listener and clear the old widget through the NEW ctx before
 *  runTelegramSessionSteps runs — otherwise listener leaks/stale widgets on
 *  opt-out or agent changes. Never throws. */
export function clearTelegramWidget(prevDispose: (() => void) | null, setPairingWidget?: (lines: string[] | undefined) => void): void {
  try { prevDispose?.(); } catch { /* listener already gone */ }
  try { setPairingWidget?.(undefined); } catch { /* Widget optional */ }
}

// ─── Session-Schritte: Server → Poller → Auto-Pairing (+ pi-Widget) ───────────

export type SessionStepsOpts = {
  /** Name of the current agent (for the ROUTE_TO check). */
  agentName?: string;
  /** true if the agent declares a parent (auto pairing only for parent-less targets). */
  hasParent?: boolean;
  /** Zielagent-Name (Default process.env.TELEGRAM_ROUTE_TO || "orchestrator"). */
  routeTo?: string;
  /** TELEGRAM_POLL-Wert (Default process.env). */
  poll?: string;
  /** TELEGRAM_AUTO_PAIR-Wert (Default process.env) — "0" = Opt-out. */
  autoPair?: string;
  /** TELEGRAM_GROUP_MODE value (default process.env) — "0" = group mode off
   *  (rollback: private auto pairing as before, no group onboarding). */
  groupMode?: string;
  /** Bot-Token (Default process.env.TELEGRAM_BOT_TOKEN). */
  token?: string;
  /** Server availability (default: true — the caller already checked ensureServer). */
  ensureServerImpl?: () => Promise<boolean> | boolean;
  /** Poller start (default startTelegramPoller) — injectable for tests. */
  pollerImpl?: (cwd: string) => PollerStartOutcome;
  /** Widget state (default pairingWidgetState) — injectable for tests. */
  widgetStateImpl?: (cwd: string) => Promise<WidgetState>;
  /** getUsername-Injection (Tests: kein echtes getMe). */
  getUsername?: () => Promise<string | null>;
  /** Global directory for registry/claims (default: globalLockDir). */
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
  /** Workspace group: health (binding exists) or onboarding state. */
  group?: { ran: boolean; skipped?: string; chatId?: string; health?: GroupHealth; state?: GroupOnboardingState };
};

/**
 * Telegram-Session-Schritte in REIHENFOLGE Server → Router → Workspace-Gruppe
 * (health when a binding exists, otherwise start-group onboarding) → private
 * auto pairing. Group mode is the default: the private auto pairing is thereby
 * suppressed (no dual onboarding) and only runs with
 * TELEGRAM_GROUP_MODE=0 (documented rollback).
 * NEVER throws; errors are reported as warnings (token redacted). Auto pairing
 * only runs when: server ok, poller active (TELEGRAM_POLL=1), TELEGRAM_AUTO_PAIR≠0,
 * the agent is the ROUTE_TO target (default orchestrator), the agent has no
 * parent and no confirmed workspace chat exists. The state is returned —
 * the display happens as a chat message in the caller (index.ts + chat.ts),
 * NOT as a widget and WITHOUT a listener.
 */
export async function runTelegramSessionSteps(cwd: string, opts: SessionStepsOpts = {}): Promise<SessionStepsResult> {
  const token = opts.token ?? process.env.TELEGRAM_BOT_TOKEN;
  const routeTo = opts.routeTo ?? process.env.TELEGRAM_ROUTE_TO ?? "orchestrator";
  const autoPairEnv = opts.autoPair ?? process.env.TELEGRAM_AUTO_PAIR;
  const notify = opts.notify ?? (() => {});
  const out: SessionStepsResult = {};

  // 1) Server — without it ingress delivery has no effect.
  let serverOk = true;
  try { serverOk = (await (opts.ensureServerImpl ?? (async () => true))()) === true; } catch { serverOk = false; }
  if (!serverOk) {
    out.autoPair = { ran: false, skipped: "server-unreachable" };
    return out;
  }

  // 2) Poller (bestehendes Verhalten: Opt-out → komplett still).
  const poller = (opts.pollerImpl ?? startTelegramPoller)(cwd);
  out.poller = poller;
  if (poller.warning) notify(poller.warning, "warning");

  // Gate for the telegram onboarding steps: poller active, token, parent-less
  // ROUTE_TO target (like the private auto pairing).
  const onboardOk = poller.ok === true && !poller.skipped && !!token
    && (opts.agentName ?? "") === routeTo && !opts.hasParent;
  const onboardSkip = poller.skipped || poller.ok !== true ? "poller-inactive"
    : !token ? "no-token"
    : (opts.agentName ?? "") !== routeTo ? "wrong-agent" : "parent-declared";
  // Group mode is the DEFAULT: the private auto pairing stays visible only in the
  // explicit legacy mode (TELEGRAM_GROUP_MODE=0) — no dual onboarding.
  const groupMode = String(opts.groupMode ?? process.env.TELEGRAM_GROUP_MODE ?? "1") !== "0";

  // 3) Workspace group: existing binding ⇒ reload health (no silent legacy
  //    fallback), otherwise the onboarding link as a chat message.
  if (!groupMode) {
    out.group = { ran: false, skipped: "group-mode-off" };
  } else if (!onboardOk) {
    out.group = { ran: false, skipped: onboardSkip };
  } else {
    try {
      syncWorkspaceClaims(cwd, { dir: opts.globalDir }); // mirror the routing state from the workspace files
      const binding = readGroupBinding(cwd);
      if (binding) {
        const health = (opts.healthImpl ?? ((c: string) => checkGroupHealth(c, { dir: opts.globalDir })))(cwd);
        out.group = { ran: true, chatId: binding.chatId, health };
        if (!health.ok) notify(`mux: Telegram group ${health.status}: ${health.detail ?? ""}`, "warning");
      } else {
        const state = await (opts.groupStateImpl ?? ((c: string) => groupOnboardingState(c, { dir: opts.globalDir, token })))(cwd);
        out.group = { ran: true, state };
      }
    } catch (e: any) {
      out.group = { ran: false, skipped: "error" };
      notify(redactSecret(token!, `Group onboarding failed: ${String(e?.message ?? e)}`), "warning");
    }
  }

  // 4) Auto pairing (private chat) — only AFTER a successful poller start, only
  //    for the parent-less ROUTE_TO target and no longer when a group is bound.
  try {
    if (!onboardOk) { out.autoPair = { ran: false, skipped: onboardSkip }; return out; }
    if (autoPairEnv === "0") { out.autoPair = { ran: false, skipped: "opt-out" }; return out; }
    if (groupMode) { out.autoPair = { ran: false, skipped: "group-mode" }; return out; }
    if (readGroupBinding(cwd)) { out.autoPair = { ran: false, skipped: "group-bound" }; return out; }

    const widgetState = opts.widgetStateImpl ?? ((c: string) => pairingWidgetState(c, { token, getUsername: opts.getUsername }));
    const state = await widgetState(cwd);
    out.autoPair = { ran: true, state };
    // Note: NO widget listener anymore — the display is a chat message
    // (src/telegram/chat.ts) in the caller (index.ts); confirmation runs without
    // a listener through the pairing flow itself.
  } catch (e: any) {
    out.autoPair = { ran: false, skipped: "error" };
    notify(redactSecret(token, `Auto pairing failed: ${String(e?.message || e)}`), "warning");
  }
  return out;
}