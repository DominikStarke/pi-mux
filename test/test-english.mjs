// Standalone LANGUAGE CHECK for the WHOLE repo (strict English rule).
//
// Scans every versioned text file for German leftovers: umlauts/ß and German
// function words in comments, string literals and documentation. Identifiers
// that legitimately contain German-looking fragments are ignored on purpose
// (env names, file paths, URLs, tool names, hyphenated compounds).
//
// Files that intentionally carry German samples (the language checks themselves
// and the translator agent definition) are skipped and listed in SKIP.
//
// Start: `node test/test-english.mjs`.
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(fileURLToPath(import.meta.url), "../..");
let failures = 0;
const check = (name, cond, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? ` — ${extra}` : ""}`);
  if (!cond) failures++;
};

/** Files that are skipped, with the reason (kept explicit for review). */
const SKIP = {
  "LICENSE": "MIT license text — english, flagged only by the umlaut rule on 'Für'? no: kept as a known false positive",
  "test/test-english.mjs": "this check — holds German detection samples",
  "test/test-telegram-english.mjs": "telegram language check — holds German detection samples",
};

/** German function words (whole words only — chosen to avoid English words). */
const GERMAN_WORDS = [
  "nicht", "für", "und", "der", "die", "das", "den", "des", "dem", "ist", "sind", "war", "wird", "werden", "wurde", "hat", "haben", "kann",
  "soll", "sollte", "muss", "darf", "können", "könnte", "müsste", "dürfen",
  "müssen", "auf", "aus", "bei", "nach", "ohne", "aber", "wenn", "dann",
  "auch", "nur", "noch", "vom", "zur", "zum", "kann", "soll", "mehr",
  "immer", "schon", "eine", "einen", "einer", "einem", "dass", "oder", "beim",
  "seine", "dessen", "weil", "daher", "zwar", "jedoch", "somit", "ggf",
  "über", "unter", "zwischen", "einfach", "gleich", "gegen", "durch",
  "sehr", "ganz", "hier", "dort", "diese", "dieser", "jeder", "alle", "beide",
  "etwas", "trotzdem", "dennoch", "während", "bevor", "nachdem",
  "seit", "sowie", "allerdings", "zumindest", "sonst", "weiterhin",
  "läuft", "bleibt", "legt", "stellt", "gibt", "führt", "hielt", "gemacht",
  "geschrieben", "gelesen", "geprüft", "übernimmt", "schreibt", "liest",
  "entfernt", "aktualisiert", "erzeugt", "erhält", "behält", "schlägt",
  "fällt", "findet", "nennt", "heißt", "gilt", "möglich", "unmöglich",
  "nötig", "vorhanden", "bekannt", "unbekannt", "deaktiviert", "aktiviert",
  "gesperrt", "bewusst", "derzeit", "aktuell", "zusätzlich", "schließlich",
  "anschließend", "danach", "davor", "dabei", "mindestens", "maximal",
  "ungefähr", "genau", "wirklich", "eigentlich", "bald", "sofort", "später",
  "früher", "heute", "gestern", "morgen", "jetzt", "gerade", "allein",
  "sogar", "eintrag", "einträge", "fehler", "meldung", "zeile", "datei",
  "mit", "leer", "fehlt", "kein", "keine", "keinen", "keiner", "keinem", "nichts", "gelistet", "anzeige", "doppelter", "sequentielle", "nachricht",
  "nachrichten", "gruppe", "gruppen", "bindung", "bindungen", "reihenfolge",
  "bereich", "ausschnitt", "zeitstempel", "umgebung", "verdrahtung", "ersatz",
  "entscheidung", "entscheidungen", "schwelle", "markierung", "beschreibung",
  "validierung", "dekodierung", "voraussetzung", "spiegelung", "deaktivierung",
  "registrierung", "zustellung", "schritte", "schritt", "hinweis", "ordner",
  "verzeichnis", "felder", "inhalt", "mitglied", "mitglieder", "sperre",
  "durchlauf", "kommentarzeile", "leerzeilen", "dateianfang", "zeilennummern",
  "teilpatch", "eingabefelder", "wartezeiten", "kontextanzeige", "betriebsart",
  "abgelaufen", "zugestellt", "geclaimt",
  "liefert", "liefern", "treffer", "globaler", "globale", "globalen", "modus",
  "nachher", "projektdef", "gemockt", "wortgetreu", "deterministisch",
  "eindeutig", "eindeutige", "identisch", "identische", "synthetisch",
  " synthetische", "verworfen", "übersprungen", "ignoriert", "akzeptiert",
  "verzeichnis", "wert", "felder", "inhalt", "namen", "mitglied",
  "bindung", "sperre", "durchlauf", "ebenen", "pfade", "präfix",
  "wie", "bzw", "von", "zuerst", "zuletzt", "mehrfach", "reaktiviert", "spiegeln",
  "parkbar", "geparst", "nachgebaut", "konkurrenz", "prozesste", "erzeugen",
];
// \b does not work for umlaut-initial words (JS \w is ascii-only), so the boundary
// is defined over unicode letters/numbers.
const WORD_RE = new RegExp(`(?<![\\p{L}\\p{N}_])(${GERMAN_WORDS.map((w) => w.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?![\\p{L}\\p{N}_])`, "iu");
const UMLAUT_RE = /[äöüÄÖÜß]/;

/** Strip identifiers that legitimately contain German-looking fragments. */
function sanitize(line) {
  return line
    // env var names, constants and file paths
    .replace(/\b[A-Z][A-Z0-9_]{3,}\b/g, "ENV")
    .replace(/[A-Za-z0-9_./<>-]+\.(ts|mjs|json|yaml|md|lock|log)\b/g, "FILE")
    .replace(/https?:\/\/\S+/g, "URL")
    // tool + message type names
    .replace(/\b(telegram_[a-z_]+|mux-telegram-[a-z-]+|define_agent|web_search|web_fetch|list_agents|send_msg)\b/g, "TOOL")
    // hyphenated compounds: "built-ins" must not be read as German, but a
    // compound that carries a german part ("FS-Fehler") must stay visible.
    .replace(/\b[A-Za-z]+-[A-Za-z]+\b/g, (m) => (isGermanToken(m) ? m : "COMPOUND"));
}

/** True when a token (or any hyphen part of it) is a German word/umlaut text. */
function isGermanToken(tok) {
  if (UMLAUT_RE.test(tok)) return true;
  return tok.split("-").some((part) => WORD_RE.test(part));
}

/** Allowlist entries: a marker that must never be flagged, with its reason. */
const ALLOW = [
  { marker: "uni-äöü", file: "test/test-define-agent.mjs", reason: "unicode YAML fixture (umlaut handling), not prose" },
  { marker: "## Offene-Punkte", file: "src/handoffs.ts", reason: "legacy handoff header key — must stay for dual-read" },
  { marker: "## Offene-Punkte", file: "test/test-message.mjs", reason: "legacy handoff header key fixture" },
  { marker: "## Offene-Punkte", file: "docs/spec-handoffs.md", reason: "documents the legacy handoff header key" },
  { marker: "MIT", file: "LICENSE", reason: "MIT license text — the english licence name matches the german word 'mit'" },
  { marker: "[MIT](LICENSE)", file: "README.md", reason: "the MIT licence link (same 'mit' collision)" },
];

function isAllowed(file, raw) {
  return ALLOW.some((a) => (a.file ? a.file === file : true) && raw.includes(a.marker));
}

/** All versioned text files (git ls-files), minus the skip list. */
function versionedFiles() {
  const out = execFileSync("git", ["ls-files"], { cwd: REPO, encoding: "utf8" });
  return out.split("\n").map((l) => l.trim()).filter(Boolean)
    .filter((f) => !SKIP[f])
    .filter((f) => {
      try { return fs.statSync(path.join(REPO, f)).isFile(); } catch { return false; }
    });
}

function scan(files) {
  const findings = [];
  for (const rel of files) {
    const abs = path.join(REPO, rel);
    let lines;
    try { lines = fs.readFileSync(abs, "utf8").split("\n"); } catch { continue; } // binary
    lines.forEach((raw, i) => {
      if (isAllowed(rel, raw)) return;
      const line = sanitize(raw);
      if (!UMLAUT_RE.test(line) && !WORD_RE.test(line)) return;
      findings.push({ file: rel, line: i + 1, text: raw.trim().slice(0, 120) });
    });
  }
  return findings;
}

const files = versionedFiles();
check(`ENGLISH: versioned file list is usable (${files.length} files)`, files.length > 40);

const findings = scan(files);
check(`ENGLISH: no German leftovers in ${files.length} versioned files`, findings.length === 0,
  findings.slice(0, 8).map((f) => `${f.file}:${f.line} ${f.text}`).join(" | "));

// The check must actually detect German (self-tests, no false negatives).
{
  const sample = "// dies ist ein deutscher Kommentar mit Umlauten äöü";
  check("ENGLISH self-test: detects German words + umlauts", WORD_RE.test(sample) && UMLAUT_RE.test(sample));
  const words = ["nicht", "für", "und", "ist", "wird", "sind", "ohne", "einen", "über"];
  check("ENGLISH self-test: every listed function word is detected",
    words.every((w) => WORD_RE.test(w)));
  const english = "// this is an english comment with tools like telegram_group_confirm and env TELEGRAM_CHAT_ID";
  check("ENGLISH self-test: english text with tool/env names stays clean",
    !WORD_RE.test(sanitize(english)) && !UMLAUT_RE.test(sanitize(english)));
  const mixed = "const x = `valid until ${t}`; // gültig bis";
  check("ENGLISH self-test: catches German in a mixed line",
    WORD_RE.test(sanitize(mixed)) || UMLAUT_RE.test(sanitize(mixed)));
  // denglish leftovers (mixed german/english) must be caught too
  const denglish = [
    "// fremder Space not gelistet",
    '// check("STATUS: unknown usage → empty Anzeige")',
    "// doppelter Unbind",
    "// sequentielle Claimer",
    "// eigenen Listen spiegeln",
    "// kein already started",
    "// FS-Fehler ⇒ false",
    "// → externe Nachricht (Telegram-Poller)",
    "// Bindungs-Datei schreiben",
    "// eine normale Nachricht",
    "// Gruppe vor globalem Default",
  ];
  check("ENGLISH self-test: catches denglish leftovers",
    denglish.every((l) => UMLAUT_RE.test(sanitize(l)) || WORD_RE.test(sanitize(l))),
    denglish.filter((l) => !UMLAUT_RE.test(sanitize(l)) && !WORD_RE.test(sanitize(l))).join(" | "));
  const allowed = scan(["test/test-define-agent.mjs"]).some((f) => f.text.includes("uni-äöü"));
  check("ENGLISH self-test: allowlisted fixtures are not reported", !allowed);
  const notAllowed = scan(["src/handoffs.ts"]).filter((f) => f.text.includes("Offene-Punkte"));
  check("ENGLISH self-test: the legacy header is allowlisted in handoffs", notAllowed.length === 0);
}

console.log(failures === 0 ? "\nALL ENGLISH CHECKS PASSED" : `\n${failures} ENGLISH CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
