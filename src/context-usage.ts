/**
 * Context usage (spec phase 1 — the basis for the list_agents display).
 *
 * The data source is EXCLUSIVELY pi's own API `ctx.getContextUsage()`:
 *   ContextUsage = { tokens: number | null; contextWindow: number; percent: number | null }
 * (pi 1.10, dist/core/extensions/types.d.ts). After a compaction, tokens/percent
 * are `null` until the next LLM answer — this case is first-class here and is
 * NEVER replaced by our own estimates.
 *
 * Pure helpers + validation, never throwing, no timers/handlers, no integration
 * in index.ts/message.ts (phase 1 stays deliberately isolated).
 */

  /** Additive, backwards-compatible status metadata block (in `.mux/status.json`). */
export type ContextUsageMeta = {
  /** Estimated context tokens according to pi; null = unknown (e.g. after a compaction). */
  tokens: number | null;
  /** Context window of this agent's model (not globally fixed!). */
  contextWindow: number;
  /** Share in percent (0..100+); null = unknown. */
  percent: number | null;
  /** ISO timestamp of the read — the basis for stale detection. */
  at: string;
};

/** Default staleness threshold: from here on a published value counts as stale. */
export const CONTEXT_USAGE_STALE_MS = 15 * 60 * 1000; // 15 min

  /** Finite, non-negative number (0 is allowed). */
function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

/**
 * Validate `tokens`: null stays null, otherwise finite >= 0.
 * Invalid values (NaN, negative, string, …) ⇒ null ("unknown").
 */
function tokensOf(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  return num(v);
}

/**
 * Validate `contextWindow`: only finite > 0 is valid — otherwise there is no
 * meaningful window and therefore no percent (pi itself returns undefined).
 */
function windowOf(v: unknown): number | null {
  const n = num(v);
  return n !== null && n > 0 ? n : null;
}

  /** Validate `percent`: finite >= 0; otherwise null. */
function percentOf(v: unknown): number | null {
  return num(v);
}

/**
 * Read and validate the context usage from a pi `ctx`
 * (ExtensionContext / ExtensionToolContext).
 *
 * Robust against: ctx undefined/null, a missing/throwing `getContextUsage`,
 * undefined returns, missing fields, NaN/negative values.
 * Returns: validated meta OR null (= publish nothing).
 */
export function readContextUsage(ctx: any, now: Date = new Date()): ContextUsageMeta | null {
  try {
    if (!ctx || typeof ctx.getContextUsage !== "function") return null;
    const u: any = ctx.getContextUsage();
    if (!u || typeof u !== "object") return null;
    const contextWindow = windowOf(u.contextWindow);
  if (contextWindow === null) return null; // no window ⇒ nothing to say
    const tokens = tokensOf(u.tokens);
    const percent = percentOf(u.percent);
    return {
      tokens,
      contextWindow,
    // Fallback only when pi returns no percent but tokens are known:
      // dieselbe Formel wie in pi (percent = tokens/contextWindow*100) —
    // NO own estimate.
      percent: percent !== null ? percent : tokens !== null ? (tokens / contextWindow) * 100 : null,
      at: now.toISOString(),
    };
  } catch {
    return null; // presence/metadata must never break the runtime
  }
}

/**
 * Is a published value older than maxAgeMs (default 15 min)? A pure comparison
 * through the `now` parameter ⇒ deterministically testable.
 * Unknown/invalid `at` ⇒ true. The caller decides what happens with it:
 * `formatContextUsage(meta, true)` MARKS the last known value (` · stale`)
 * instead of dropping it — an idle agent keeps its display.
 */
export function isStaleUsage(meta: any, now: Date | number = new Date(), maxAgeMs: number = CONTEXT_USAGE_STALE_MS): boolean {
  try {
    if (!meta || typeof meta !== "object" || typeof meta.at !== "string") return true;
    const t = Date.parse(meta.at);
    if (!Number.isFinite(t)) return true;
    const nowMs = typeof now === "number" ? now : now.getTime();
    if (!Number.isFinite(nowMs)) return true;
    return nowMs - t > maxAgeMs;
  } catch {
    return true;
  }
}

/**
 * Compact token display: < 1000 ⇒ "950", < 100000 ⇒ one decimal place
 * ("44.5k"), from 100000 ⇒ whole thousands ("524k").
 * Deliberately FLOORING (not rounding up): the display must never show more
 * usage than actually used (44564 → "44.5k", not "44.6k").
 */
export function formatTokens(n: number): string {
  if (n < 1000) return String(Math.floor(n));
  if (n < 100000) {
    const s = (Math.floor(n / 100) / 10).toFixed(1);
    return `${s.endsWith(".0") ? s.slice(0, -2) : s}k`;
  }
  return `${Math.floor(n / 1000)}k`;
}

  /** Marker for a stale (last known) value in the display. */
export const CONTEXT_USAGE_STALE_MARKER = "stale";

/**
 * Display helper: `8.5% · 44.5k/524k tokens` — with `stale: true` additionally
 * ` · stale` (also `8.5% · 44.5k/524k tokens · stale`).
 *
 * Rules (best effort, wirft nie):
 *  - percent unknown (null/NaN) ⇒ only absolute tokens, when known.
 *  - tokens unknown (null) ⇒ "?" as the counter, the window stays visible.
 *  - no valid contextWindow ⇒ "" (the caller then omits the field).
 *  - negatives/NaN/undefined ⇒ "".
 *  - An empty return value gets NO stale marker (there is nothing to show).
 */
export function formatContextUsage(meta: any, stale: boolean = false): string {
  try {
    if (!meta || typeof meta !== "object") return "";
    const contextWindow = windowOf(meta.contextWindow);
    if (contextWindow === null) return "";
    const tokens = tokensOf(meta.tokens);
    const percent = percentOf(meta.percent);
    const window = formatTokens(contextWindow);
    let s: string;
    if (percent !== null && tokens !== null) s = `${percent.toFixed(1)}% · ${formatTokens(tokens)}/${window} tokens`;
    else if (percent !== null) s = `${percent.toFixed(1)}% · ?/${window} tokens`;
    else if (tokens !== null) s = `${formatTokens(tokens)}/${window} tokens`;
    else return "";
    return stale ? `${s} · ${CONTEXT_USAGE_STALE_MARKER}` : s;
  } catch {
    return "";
  }
}