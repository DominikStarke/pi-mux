/**
 * Kontextauslastung (Spec Phase 1 — Grundlagen für die list_agents-Anzeige).
 *
 * Datenquelle ist AUSSCHLIESSLICH pi's eigene API `ctx.getContextUsage()`:
 *   ContextUsage = { tokens: number | null; contextWindow: number; percent: number | null }
 * (pi 1.10, dist/core/extensions/types.d.ts). Nach einer Kompaktierung sind
 * tokens/percent bis zur nächsten LLM-Antwort `null` — dieser Fall ist hier
 * first-class und wird NIEMALS durch eigene Schätzungen ersetzt.
 *
 * Reine Helpers + Validierung, niemals werfen, keine Timer/Handler, keine
 * Integration in index.ts/message.ts (Phase 1 bleibt bewusst isoliert).
 */

/** Additiver, abwärtskompatibler Status-Metadaten-Block (in `.mux/status.json`). */
export type ContextUsageMeta = {
  /** Geschätzte Kontext-Tokens laut pi; null = unbekannt (z.B. nach Kompaktierung). */
  tokens: number | null;
  /** Kontextfenster des Modells dieses Agenten (nicht global hart!). */
  contextWindow: number;
  /** Anteil in Prozent (0..100+); null = unbekannt. */
  percent: number | null;
  /** ISO-Zeitstempel des Lesens — Basis für Stale-Erkennung. */
  at: string;
};

/** Standard-Altersgrenze: ab hier gilt ein published Wert als veraltet. */
export const CONTEXT_USAGE_STALE_MS = 15 * 60 * 1000; // 15 min

/** Finite, nicht-negative Zahl (0 ist erlaubt). */
function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

/**
 * `tokens` prüfen: null bleibt null, sonst finite >= 0.
 * Ungültige Werte (NaN, negativ, String, …) ⇒ null („unbekannt").
 */
function tokensOf(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  return num(v);
}

/**
 * `contextWindow` prüfen: nur finite > 0 ist gültig — sonst gibt es kein
 * sinnvolles Fenster und damit kein percent (pi liefert dann selbst undefined).
 */
function windowOf(v: unknown): number | null {
  const n = num(v);
  return n !== null && n > 0 ? n : null;
}

/** `percent` prüfen: finite >= 0; sonst null. */
function percentOf(v: unknown): number | null {
  return num(v);
}

/**
 * Aus einem pi-`ctx` (ExtensionContext / ExtensionToolContext) die
 * Kontextauslastung lesen und validieren.
 *
 * Robust gegen: ctx undefined/null, fehlende/werfende `getContextUsage`,
 * undefined-Rückgabe, fehlende Felder, NaN/negative Werte.
 * Rückgabe: validiertes Meta ODER null (＝ nixpublished werden).
 */
export function readContextUsage(ctx: any, now: Date = new Date()): ContextUsageMeta | null {
  try {
    if (!ctx || typeof ctx.getContextUsage !== "function") return null;
    const u: any = ctx.getContextUsage();
    if (!u || typeof u !== "object") return null;
    const contextWindow = windowOf(u.contextWindow);
    if (contextWindow === null) return null; // kein Fenster ⇒ keine Aussage möglich
    const tokens = tokensOf(u.tokens);
    const percent = percentOf(u.percent);
    return {
      tokens,
      contextWindow,
      // Fallback nur wenn pi kein percent liefert, tokens aber bekannt sind:
      // dieselbe Formel wie in pi (percent = tokens/contextWindow*100) —
      // KEINE eigene Schätzung.
      percent: percent !== null ? percent : tokens !== null ? (tokens / contextWindow) * 100 : null,
      at: now.toISOString(),
    };
  } catch {
    return null; // Präsenz/Metadaten dürfen den Betrieb nie kippen
  }
}

/**
 * Ist ein published Wert älter als maxAgeMs (Default 15 min)? Reiner Vergleich
 * über den `now`-Parameter ⇒ deterministisch testbar.
 * Unbekanntes/ungültiges `at` ⇒ true. Der Aufrufer entscheidet, was damit
 * passiert: `formatContextUsage(meta, true)` MARKIERT den letzten bekannten Wert
 * (` · stale`) statt ihn zu verwerfen — ein idle Agent behält seine Anzeige.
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
 * Kompakte Token-Anzeige: < 1000 ⇒ „950", < 100000 ⇒ eine Nachkommastelle
 * („44.5k"), ab 100000 ⇒ ganze Tausender („524k").
 * Bewusst ABRUNDEN (nicht aufrunden): die Anzeige soll nie mehr Auslastung
 * zeigen als tatsächlich verwendet (44564 → „44.5k", nicht „44.6k").
 */
export function formatTokens(n: number): string {
  if (n < 1000) return String(Math.floor(n));
  if (n < 100000) {
    const s = (Math.floor(n / 100) / 10).toFixed(1);
    return `${s.endsWith(".0") ? s.slice(0, -2) : s}k`;
  }
  return `${Math.floor(n / 1000)}k`;
}

/** Marker für einen abgelaufenen (letzten,bekannten) Wert in der Anzeige. */
export const CONTEXT_USAGE_STALE_MARKER = "stale";

/**
 * Anzeige-Helper: `8.5% · 44.5k/524k tokens` — mit `stale: true` zusätzlich
 * ` · stale` (also `8.5% · 44.5k/524k tokens · stale`).
 *
 * Rules (best effort, wirft nie):
 *  - percent unbekannt (null/NaN) ⇒ nur absolute Tokens, falls bekannt.
 *  - tokens unbekannt (null) ⇒ „?" als Zähler, Fenster bleibt sichtbar.
 *  - kein gültiges contextWindow ⇒ "" (Aufrufer lässt das Feld dann weg).
 *  - negatives/NaN/undefined ⇒ "".
 *  - Ein leerer Rückgabewert bekommt KEINEN stale-Marker (es gibt nichts zu zeigen).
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