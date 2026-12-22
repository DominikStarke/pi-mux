// Standalone LANGUAGE CHECK for the telegram integration (strict English rule).
// Scans the telegram source files and the telegram documentation for German
// leftovers: umlauts/ß and common German function words inside comments and
// user-facing strings. Env names, paths and tool names are ignored on purpose.
// Start: `node test/test-telegram-english.mjs`.
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(fileURLToPath(import.meta.url), "../..");
let failures = 0;
const check = (name, cond, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? ` — ${extra}` : ""}`);
  if (!cond) failures++;
};

// Files in scope (telegram integration + telegram docs).
const SRC_DIR = path.join(REPO, "src", "telegram");
const srcFiles = fs.readdirSync(SRC_DIR).filter((f) => f.endsWith(".ts")).sort().map((f) => path.join(SRC_DIR, f));
const scope = [
  ...srcFiles,
  path.join(REPO, "src", "tools", "telegram.ts"),
  path.join(REPO, "docs", "spec-telegram.md"),
  path.join(REPO, "docs", "spec-telegram-groups.md"),
  path.join(REPO, "docs", "telegram-setup.md"),
];

/** German function words (whole words only — no English false positives). */
const GERMAN_WORDS = ["nicht", "für", "und", "der", "die", "das", "den", "des", "dem", "ist", "sind", "war", "wird", "werden", "auf", "aus", "bei", "nach", "ohne", "aber", "wenn", "dann", "auch", "nur", "vom", "zur", "zum", "ins", "kann", "soll", "mehr", "immer", "schon", "eine", "einen", "einer", "einem", "dass", "oder", "beim", "seine", "dessen", "weil", "daher", "zwar", "jedoch", "somit", "ggf", "über", "unter", "zwischen"];
// \b does not work for umlaut-initial words (JS \w is ascii-only), so the boundary
// is defined over unicode letters/numbers.
const WORD_RE = new RegExp(`(?<![\\p{L}\\p{N}_])(${GERMAN_WORDS.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?![\\p{L}\\p{N}_])`, "iu");
const UMLAUT_RE = /[äöüÄÖÜß]/;

/** Strip identifiers that legitimately contain German-looking fragments. */
function sanitize(line) {
  return line
    // env var names and file paths
    .replace(/\b[A-Z][A-Z0-9_]{3,}\b/g, "ENV")
    .replace(/[A-Za-z0-9_./<>-]+\.(ts|mjs|json|yaml|md|lock|log)\b/g, "FILE")
    .replace(/https?:\/\/\S+/g, "URL")
    // tool + message type names
    .replace(/\b(telegram_[a-z_]+|mux-telegram-[a-z-]+)\b/g, "TOOL")
    // hyphenated compounds ("built-ins" would otherwise contain "ins")
    .replace(/\b[A-Za-z]+-[A-Za-z]+\b/g, "COMPOUND");
}

const findings = [];
for (const file of scope) {
  const lines = fs.readFileSync(file, "utf8").split("\n");
  lines.forEach((raw, i) => {
    const line = sanitize(raw);
    if (!UMLAUT_RE.test(line) && !WORD_RE.test(line)) return;
    findings.push({ file: path.relative(REPO, file), line: i + 1, text: raw.trim().slice(0, 120) });
  });
}
check(`LANGUAGE: no German leftovers in ${scope.length} telegram files`, findings.length === 0,
  findings.slice(0, 6).map((f) => `${f.file}:${f.line} ${f.text}`).join(" | "));

// The check must actually detect German (self-test, no false negatives).
{
  const sample = "// dies ist ein deutscher Kommentar mit Umlauten äöü";
  check("LANGUAGE self-test: detects German words + umlauts", WORD_RE.test(sample) && UMLAUT_RE.test(sample));
  const english = "// this is an english comment with tools like telegram_group_confirm and env TELEGRAM_CHAT_ID";
  check("LANGUAGE self-test: english text with tool/env names stays clean",
    !WORD_RE.test(sanitize(english)) && !UMLAUT_RE.test(sanitize(english)));
  const mixed = "const x = `valid until ${t}`; // gültig bis";
  check("LANGUAGE self-test: catches German in a mixed line", WORD_RE.test(sanitize(mixed)) || UMLAUT_RE.test(sanitize(mixed)));
}

console.log(failures === 0 ? "\nALL LANGUAGE CHECKS PASSED" : `\n${failures} LANGUAGE CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);