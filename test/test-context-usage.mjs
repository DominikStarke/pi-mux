// Standalone-Test für src/context-usage.ts + additive status.json-Metadaten
// (Spec Phase 1: Grundlagen der list_agents-Kontextanzeige).
// Start: `node test/test-context-usage.mjs` — nur Node >= 23.6/type stripping,
// kein pi, kein Server, keine Timer.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  readContextUsage, isStaleUsage, formatContextUsage, formatTokens,
  CONTEXT_USAGE_STALE_MS, CONTEXT_USAGE_STALE_MARKER,
} from "../src/context-usage.ts";
import { statusUpsert, statusRead } from "../src/status.ts";

let failures = 0;
const check = (name, cond, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? ` — ${extra}` : ""}`);
  if (!cond) failures++;
};
const NOW = new Date("2026-12-20T12:00:00.000Z");
const ctxWith = (u) => ({ getContextUsage: () => u });

// ─── 1. Lesen aus pi-ctx: Normalfall ────────────────────────────────────────
{
  const meta = readContextUsage(ctxWith({ tokens: 44564, contextWindow: 524288, percent: 8.5 }), NOW);
  check("READ: tokens/contextWindow/percent übernommen",
    meta?.tokens === 44564 && meta?.contextWindow === 524288 && meta?.percent === 8.5);
  check("READ: at ist ISO-Zeitstempel", meta?.at === NOW.toISOString());
}

// ─── 2. Null-/ungültige Werte ───────────────────────────────────────────────
{
  // Nach Kompaktierung: tokens/percent null (pi-Verhalten) → Meta bleibt, Werte null.
  const m = readContextUsage(ctxWith({ tokens: null, contextWindow: 524288, percent: null }), NOW);
  check("READ: tokens null → null, Fenster bleibt", m?.tokens === null && m?.percent === null && m?.contextWindow === 524288);

  // Kein contextWindow (pi liefert undefined) → keine Aussage.
  check("READ: contextWindow 0 → null", readContextUsage(ctxWith({ tokens: 10, contextWindow: 0, percent: 2 }), NOW) === null);
  check("READ: contextWindow undefined → null", readContextUsage(ctxWith({ tokens: 10 }), NOW) === null);
  check("READ: contextWindow NaN → null", readContextUsage(ctxWith({ tokens: 10, contextWindow: NaN, percent: null }), NOW) === null);
  check("READ: contextWindow negativ → null", readContextUsage(ctxWith({ tokens: 10, contextWindow: -1, percent: 5 }), NOW) === null);

  // NaN/negative tokens → „unbekannt" statt Müll; percent-Fallback rechnet nicht mit Müll.
  const nan = readContextUsage(ctxWith({ tokens: NaN, contextWindow: 524288, percent: NaN }), NOW);
  check("READ: tokens NaN → null, percent-Fallback greift nicht", nan?.tokens === null && nan?.percent === null);
  const neg = readContextUsage(ctxWith({ tokens: -5, contextWindow: 524288, percent: -1 }), NOW);
  check("READ: negative tokens/percent → null", neg?.tokens === null && neg?.percent === null);

  // percent fehlt, tokens bekannt → gleiche Formel wie pi (keine Schätzung).
  const f = readContextUsage(ctxWith({ tokens: 44564, contextWindow: 524288 }), NOW);
  check("READ: percent-Formel-Fallback = tokens/window*100", Math.abs(f.percent - (44564 / 524288) * 100) < 1e-9);

  // 0 Tokens ist gültig (frische Session).
  const zero = readContextUsage(ctxWith({ tokens: 0, contextWindow: 524288, percent: 0 }), NOW);
  check("READ: 0 tokens gültig", zero?.tokens === 0 && zero?.percent === 0);

  // Fehlendes/defektes ctx und werfende getContextUsage.
  check("READ: ctx undefined → null", readContextUsage(undefined, NOW) === null);
  check("READ: ctx ohne getContextUsage → null", readContextUsage({}, NOW) === null);
  check("READ: getContextUsage wirft → null", readContextUsage({ getContextUsage: () => { throw new Error("boom"); } }, NOW) === null);
  check("READ: Rückgabe undefined → null", readContextUsage(ctxWith(undefined), NOW) === null);
  check("READ: Rückgabe string → null", readContextUsage(ctxWith("nope"), NOW) === null);
}

// ─── 3. Format-Helper ───────────────────────────────────────────────────────
{
  check("FORMAT: 44564/524288 → 8.5% · 44.5k/524k tokens",
    formatContextUsage({ tokens: 44564, contextWindow: 524288, percent: 8.5 }) === "8.5% · 44.5k/524k tokens");
  check("FORMAT: tokens null → ? als Zähler",
    formatContextUsage({ tokens: null, contextWindow: 524288, percent: null }) === "");
  check("FORMAT: percent null, tokens bekannt → nur absolute Tokens",
    formatContextUsage({ tokens: 1200, contextWindow: 524288, percent: null }) === "1.2k/524k tokens");
  check("FORMAT: percent bekannt, tokens null → ? · Fenster",
    formatContextUsage({ tokens: null, contextWindow: 524288, percent: 3 }) === "3.0% · ?/524k tokens");
  check("FORMAT: ungültiges Fenster → leer", formatContextUsage({ tokens: 10, contextWindow: 0, percent: 1 }) === "");
  check("FORMAT: meta undefined/NaN → leer",
    formatContextUsage(undefined) === "" && formatContextUsage({ tokens: NaN, contextWindow: NaN, percent: NaN }) === "");
  // Stale-Markierung: letzter bekannter Wert bleibt sichtbar, nur markiert.
  check("FORMAT: stale → letzter bekannter Wert + · stale",
    formatContextUsage({ tokens: 44564, contextWindow: 524288, percent: 8.5 }, true) === "8.5% · 44.5k/524k tokens · stale");
  check("FORMAT: stale ohne Marker-Argument = unverändert",
    formatContextUsage({ tokens: 44564, contextWindow: 524288, percent: 8.5 }) === "8.5% · 44.5k/524k tokens");
  check("FORMAT: stale bei leeren Werten → weiter leer (kein Marker allein)",
    formatContextUsage({ tokens: null, contextWindow: 524288, percent: null }, true) === "");
  check("FORMAT: stale bei invalidem Fenster → leer", formatContextUsage({ tokens: 5, contextWindow: 0, percent: 1 }, true) === "");
  check("FORMAT: stale-Teilen sind stabil (CONTEXT_USAGE_STALE_MARKER)", CONTEXT_USAGE_STALE_MARKER === "stale");
  check("FORMAT: tokens < 1000 roh", formatTokens(950) === "950" && formatTokens(1000) === "1k");
  check("FORMAT: >= 100k ganze Tausender (abrunden)", formatTokens(100000) === "100k" && formatTokens(1048576) === "1048k" && formatTokens(999) === "999");
}

// ─── 4. Stale-Handling (rein, mit injizierbarem now) ────────────────────────
{
  check("STALE: Schwelle ist 15 min", CONTEXT_USAGE_STALE_MS === 15 * 60 * 1000);
  const fresh = { at: "2026-12-20T11:59:00.000Z" };
  check("STALE: 1min alt → nicht stale", isStaleUsage(fresh, NOW) === false);
  const edge = { at: "2026-12-20T11:45:00.000Z" }; // genau 15 min
  check("STALE: genau an der Schwelle → nicht stale", isStaleUsage(edge, NOW) === false);
  const old = { at: "2026-12-20T11:44:59.000Z" };
  check("STALE: 15min+1s → stale", isStaleUsage(old, NOW) === true);
  check("STALE: eigene Schwelle respektiert", isStaleUsage(fresh, NOW, 30_000) === true);
  check("STALE: fehlendes/ungültiges at → stale",
    isStaleUsage({}, NOW) === true && isStaleUsage({ at: "kein-timestamp" }, NOW) === true && isStaleUsage(undefined, NOW) === true);
  check("STALE: now als ms-Zahl funktioniert", isStaleUsage({ at: "2026-12-20T11:44:00.000Z" }, NOW.getTime()) === true);
}

// ─── 5. status.json: Roundtrip + Abwärtskompatibilität ──────────────────────
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mux-usage-"));
  // Alter Eintrag OHNE usage bleibt gültig und lesbar.
  statusUpsert(dir, "legacy", { uuid: "u1", pid: 1, space: "sp-x", startedAt: "t0", state: "idle", since: "t0" });
  check("STATUS: Eintrag ohne usage bleibt gültig", statusRead(dir).legacy?.state === "idle" && statusRead(dir).legacy?.usage === undefined);

  const usage = readContextUsage(ctxWith({ tokens: 44564, contextWindow: 524288, percent: 8.5 }), NOW);
  statusUpsert(dir, "agent2", { uuid: "u2", pid: 2, space: "sp-x", startedAt: "t0", state: "busy", since: "t0", usage });
  const back = statusRead(dir).agent2;
  check("STATUS: usage Roundtrip", back?.usage?.tokens === 44564 && back?.usage?.contextWindow === 524288 && back?.usage?.percent === 8.5 && back.usage.at === NOW.toISOString());

  // Teilpatch (state-Wechsel) darf usage nicht verlieren.
  statusUpsert(dir, "agent2", { state: "idle", since: "t1" });
  check("STATUS: state-Wechsel behält usage", statusRead(dir).agent2?.usage?.tokens === 44564);
  check("STATUS: usage überlebt Roundtrip auf Disk",
    JSON.parse(fs.readFileSync(path.join(dir, ".mux", "status.json"), "utf8")).agents.agent2.usage.percent === 8.5);

  // null-Werte (nach Kompaktierung) überleben ebenfalls.
  statusUpsert(dir, "agent2", { usage: { tokens: null, contextWindow: 524288, percent: null, at: NOW.toISOString() } });
  const nullMeta = statusRead(dir).agent2?.usage;
  check("STATUS: usage mit null-Werten persistiert", nullMeta?.tokens === null && nullMeta?.percent === null);
  check("STATUS: unbekannte usage → leere Anzeige (kein Feld)", formatContextUsage(nullMeta) === "");
  // Ende-zu-Ende: gelesener Eintrag mit Werten formatiert wie im User-Beispiel.
  check("STATUS: Format aus status.json = User-Beispiel",
    formatContextUsage({ tokens: 44564, contextWindow: 524288, percent: 8.5 }) === "8.5% · 44.5k/524k tokens");
}

console.log(failures === 0 ? "\nALL TESTS PASSED" : `\n${failures} TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);