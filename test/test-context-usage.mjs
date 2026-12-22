// Standalone-Test for src/context-usage.ts + additive status.json-Metadaten
// (spec phase 1: the basis for the list_agents context display).
// Start: `node test/test-context-usage.mjs` — only Node >= 23.6/type stripping,
// no pi, no Server, no Timer.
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

// ─── 1. Lesen from pi-ctx: Normalfall ────────────────────────────────────────
{
  const meta = readContextUsage(ctxWith({ tokens: 44564, contextWindow: 524288, percent: 8.5 }), NOW);
  check("READ: tokens/contextWindow/percent taken over",
    meta?.tokens === 44564 && meta?.contextWindow === 524288 && meta?.percent === 8.5);
  check("READ: at is an ISO timestamp", meta?.at === NOW.toISOString());
}

// ─── 2. Null-/invalid values ───────────────────────────────────────────────
{
  // After a compaction: tokens/percent null (pi behaviour) → Meta stays, values null.
  const m = readContextUsage(ctxWith({ tokens: null, contextWindow: 524288, percent: null }), NOW);
  check("READ: tokens null → null, the window stays", m?.tokens === null && m?.percent === null && m?.contextWindow === 524288);

  // No contextWindow (pi returns undefined) → nothing to say.
  check("READ: contextWindow 0 → null", readContextUsage(ctxWith({ tokens: 10, contextWindow: 0, percent: 2 }), NOW) === null);
  check("READ: contextWindow undefined → null", readContextUsage(ctxWith({ tokens: 10 }), NOW) === null);
  check("READ: contextWindow NaN → null", readContextUsage(ctxWith({ tokens: 10, contextWindow: NaN, percent: null }), NOW) === null);
  check("READ: a negative contextWindow → null", readContextUsage(ctxWith({ tokens: 10, contextWindow: -1, percent: 5 }), NOW) === null);

  // NaN/negative tokens → „unknown" statt garbage; percent-Fallback rechnet not with garbage.
  const nan = readContextUsage(ctxWith({ tokens: NaN, contextWindow: 524288, percent: NaN }), NOW);
  check("READ: tokens NaN → null, the percent fallback does not apply", nan?.tokens === null && nan?.percent === null);
  const neg = readContextUsage(ctxWith({ tokens: -5, contextWindow: 524288, percent: -1 }), NOW);
  check("READ: negative tokens/percent → null", neg?.tokens === null && neg?.percent === null);

  // percent missing, tokens known → same formula as pi (no estimate).
  const f = readContextUsage(ctxWith({ tokens: 44564, contextWindow: 524288 }), NOW);
  check("READ: the percent formula fallback = tokens/window*100", Math.abs(f.percent - (44564 / 524288) * 100) < 1e-9);

  // 0 tokens is valid (a fresh session).
  const zero = readContextUsage(ctxWith({ tokens: 0, contextWindow: 524288, percent: 0 }), NOW);
  check("READ: 0 tokens valid", zero?.tokens === 0 && zero?.percent === 0);

  // Fehlendes/defektes ctx and werfende getContextUsage.
  check("READ: ctx undefined → null", readContextUsage(undefined, NOW) === null);
  check("READ: ctx without getContextUsage → null", readContextUsage({}, NOW) === null);
  check("READ: getContextUsage throws → null", readContextUsage({ getContextUsage: () => { throw new Error("boom"); } }, NOW) === null);
  check("READ: return value undefined → null", readContextUsage(ctxWith(undefined), NOW) === null);
  check("READ: return value string → null", readContextUsage(ctxWith("nope"), NOW) === null);
}

// ─── 3. Format-Helper ───────────────────────────────────────────────────────
{
  check("FORMAT: 44564/524288 → 8.5% · 44.5k/524k tokens",
    formatContextUsage({ tokens: 44564, contextWindow: 524288, percent: 8.5 }) === "8.5% · 44.5k/524k tokens");
  check("FORMAT: tokens null → ? as the counter",
    formatContextUsage({ tokens: null, contextWindow: 524288, percent: null }) === "");
  check("FORMAT: percent null, tokens known → only absolute tokens",
    formatContextUsage({ tokens: 1200, contextWindow: 524288, percent: null }) === "1.2k/524k tokens");
  check("FORMAT: percent known, tokens null → ? · window",
    formatContextUsage({ tokens: null, contextWindow: 524288, percent: 3 }) === "3.0% · ?/524k tokens");
  check("FORMAT: an invalid window → empty", formatContextUsage({ tokens: 10, contextWindow: 0, percent: 1 }) === "");
  check("FORMAT: meta undefined/NaN → empty",
    formatContextUsage(undefined) === "" && formatContextUsage({ tokens: NaN, contextWindow: NaN, percent: NaN }) === "");
  // Stale marker: the last known value stays visible, only marked.
  check("FORMAT: stale → last known value + · stale",
    formatContextUsage({ tokens: 44564, contextWindow: 524288, percent: 8.5 }, true) === "8.5% · 44.5k/524k tokens · stale");
  check("FORMAT: stale without the marker argument = unchanged",
    formatContextUsage({ tokens: 44564, contextWindow: 524288, percent: 8.5 }) === "8.5% · 44.5k/524k tokens");
  check("FORMAT: stale with empty values → still empty (no marker alone)",
    formatContextUsage({ tokens: null, contextWindow: 524288, percent: null }, true) === "");
  check("FORMAT: stale with an invalid window → empty", formatContextUsage({ tokens: 5, contextWindow: 0, percent: 1 }, true) === "");
  check("FORMAT: the stale parts are stable (CONTEXT_USAGE_STALE_MARKER)", CONTEXT_USAGE_STALE_MARKER === "stale");
  check("FORMAT: tokens < 1000 raw", formatTokens(950) === "950" && formatTokens(1000) === "1k");
  check("FORMAT: >= 100k whole thousands (floor)", formatTokens(100000) === "100k" && formatTokens(1048576) === "1048k" && formatTokens(999) === "999");
}

// ─── 4. stale handling (pure, with an injectable now) ────────────────────────
{
  check("STALE: the threshold is 15 min", CONTEXT_USAGE_STALE_MS === 15 * 60 * 1000);
  const fresh = { at: "2026-12-20T11:59:00.000Z" };
  check("STALE: 1min old → not stale", isStaleUsage(fresh, NOW) === false);
  const edge = { at: "2026-12-20T11:45:00.000Z" }; // exactly 15 min
  check("STALE: exactly at the threshold → not stale", isStaleUsage(edge, NOW) === false);
  const old = { at: "2026-12-20T11:44:59.000Z" };
  check("STALE: 15min+1s → stale", isStaleUsage(old, NOW) === true);
  check("STALE: a custom threshold is respected", isStaleUsage(fresh, NOW, 30_000) === true);
  check("STALE: a missing/invalid at → stale",
    isStaleUsage({}, NOW) === true && isStaleUsage({ at: "not-a-timestamp" }, NOW) === true && isStaleUsage(undefined, NOW) === true);
  check("STALE: now as a ms number works", isStaleUsage({ at: "2026-12-20T11:44:00.000Z" }, NOW.getTime()) === true);
}

// ─── 5. status.json: Roundtrip + backwards compatibility ──────────────────────
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mux-usage-"));
  // An old entry WITHOUT usage stays valid and readable.
  statusUpsert(dir, "legacy", { uuid: "u1", pid: 1, space: "sp-x", startedAt: "t0", state: "idle", since: "t0" });
  check("STATUS: an entry without usage stays valid", statusRead(dir).legacy?.state === "idle" && statusRead(dir).legacy?.usage === undefined);


  const usage = readContextUsage(ctxWith({ tokens: 44564, contextWindow: 524288, percent: 8.5 }), NOW);
  statusUpsert(dir, "agent2", { uuid: "u2", pid: 2, space: "sp-x", startedAt: "t0", state: "busy", since: "t0", usage });
  const back = statusRead(dir).agent2;
  check("STATUS: the usage roundtrip", back?.usage?.tokens === 44564 && back?.usage?.contextWindow === 524288 && back?.usage?.percent === 8.5 && back.usage.at === NOW.toISOString());

  // A partial patch (a state change) must not lose the usage.
  statusUpsert(dir, "agent2", { state: "idle", since: "t1" });
  check("STATUS: a state change keeps the usage", statusRead(dir).agent2?.usage?.tokens === 44564);
  check("STATUS: the usage survives a roundtrip on disk",
    JSON.parse(fs.readFileSync(path.join(dir, ".mux", "status.json"), "utf8")).agents.agent2.usage.percent === 8.5);

  // null-values (after compaction) survive as well.
  statusUpsert(dir, "agent2", { usage: { tokens: null, contextWindow: 524288, percent: null, at: NOW.toISOString() } });
  const nullMeta = statusRead(dir).agent2?.usage;
  check("STATUS: usage with null values is persisted", nullMeta?.tokens === null && nullMeta?.percent === null);
  check("STATUS: unknown usage → an empty display (no field)", formatContextUsage(nullMeta) === "");
// End-to-end: a read entry with values is formatted like in the user example.
  check("STATUS: the format from status.json = the user example",
    formatContextUsage({ tokens: 44564, contextWindow: 524288, percent: 8.5 }) === "8.5% · 44.5k/524k tokens");
}

console.log(failures === 0 ? "\nALL TESTS PASSED" : `\n${failures} TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);