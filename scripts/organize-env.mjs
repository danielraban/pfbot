#!/usr/bin/env node
// Rewrites .env into commented sections, keeping every value you set. Settings you have not set are
// listed commented out with their default, so nothing is missing. Keys the code does not read are kept
// at the bottom. A backup is written first. Prints key names only, never values.
//
//   node scripts/organize-env.mjs          # rewrite .env (backup: .env.bak-<time>)
//   node scripts/organize-env.mjs --check  # only list what is set, unset and unknown
//   node scripts/organize-env.mjs --set MAX_OPEN=3 --set COPY_MAX_GAP_PCT=8   # change values, then rewrite
//   node scripts/organize-env.mjs --prune  # rewrite .env without the keys the code does not read (backup first)
//   node scripts/organize-env.mjs --example  # rebuild .env.example from the catalog: every setting commented at its default
import { chmodSync, copyFileSync, readFileSync, writeFileSync } from "node:fs";

// --file <path> works on another file (tests); default .env in the current folder.
// --example: .env.example, built from the catalog alone. Its old contents are never read, so no one's values or keys
// leak into the template (an organized .env copied over it shipped AUTO_GRAD=1 and a watched dev's wallet, 2026-11-01).
const example = process.argv.includes("--example");
const fileArg = process.argv.indexOf("--file");
const FILE = fileArg > 0 ? process.argv[fileArg + 1] : example ? ".env.example" : ".env";

import { OBSOLETE, SECTIONS } from "./env-catalog.mjs";

const check = process.argv.includes("--check");
const prune = process.argv.includes("--prune");
const text = example ? "" : readFileSync(FILE, "utf8");
const values = new Map();
const dupes = [];
for (const line of text.split(/\r?\n/)) {
  const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
  if (!m) continue;
  // dotenv keeps the first one: so does this.
  if (values.has(m[1])) dupes.push(m[1]);
  else values.set(m[1], m[2]);
}

const known = new Set(SECTIONS.flatMap(([, keys]) => keys.map(([k]) => k)));

// --set KEY=VALUE (repeatable): only keys the code reads, so a typo stops here instead of being saved unused.
const sets = process.argv.flatMap((a, i) => (a === "--set" ? [process.argv[i + 1] ?? ""] : []));
for (const pair of sets) {
  const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(pair);
  if (!m || !known.has(m[1])) {
    console.error(`--set ${pair.split("=")[0]}: not a setting the code reads (or not KEY=VALUE). Nothing written.`);
    process.exit(1);
  }
  values.set(m[1], m[2]);
}
if (sets.length) console.log(`changed: ${sets.map((p) => p.split("=")[0]).join(" ")}`);
const set = [...values.keys()].filter((k) => known.has(k));
const unset = [...known].filter((k) => !values.has(k));
const unknown = [...values.keys()].filter((k) => !known.has(k));

console.log(`set (${set.length}): ${set.join(" ")}`);
console.log(`unset, default applies (${unset.length}): ${unset.join(" ")}`);
if (unknown.length) console.log(`not read by the code (${unknown.length}): ${unknown.map((k) => (OBSOLETE[k] ? `${k} (${OBSOLETE[k]})` : k)).join(" ")}`);
if (dupes.length) console.log(`set twice, the first one counts: ${[...new Set(dupes)].join(" ")}`);
if (check) process.exit(0); // --check never writes, even with --set

const out = example
  ? [
      "# pfbot settings template. Copy it, then fill in the keys:   cp .env.example .env",
      "# Never commit .env or share it: it holds your wallet key.",
      "# Safe defaults: nothing is sent (PUMP_LIVE=0) and auto trading is off. Every line is commented at its default;",
      "# uncomment one to change it. Rebuilt by: node scripts/organize-env.mjs --example",
      "",
    ]
  : ["# pfbot settings. Organized by scripts/organize-env.mjs.", "# A commented line shows the default; uncomment it to change it. Restart the dev server after any change.", ""];
for (const [title, keys] of SECTIONS) {
  out.push(`# ── ${title} ${"─".repeat(Math.max(3, 70 - title.length))}`);
  for (const [key, def, note] of keys) {
    out.push(`# ${note}`);
    out.push(values.has(key) ? `${key}=${values.get(key)}` : `# ${key}=${def}`);
  }
  out.push("");
}
if (unknown.length && !prune) {
  out.push("# ── Not read by the code (kept so nothing is lost; safe to delete) ──");
  for (const key of unknown) {
    if (OBSOLETE[key]) out.push(`# ${key}: ${OBSOLETE[key]}`);
    out.push(`${key}=${values.get(key)}`);
  }
  out.push("");
}

if (example) {
  writeFileSync(FILE, out.join("\n"));
  console.log(`\nwrote ${FILE} from scripts/env-catalog.mjs (no values)`);
  process.exit(0);
}
const backup = `${FILE}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
copyFileSync(FILE, backup);
writeFileSync(FILE, out.join("\n"));
// Both hold your keys: owner-only (writeFileSync's mode applies only to a new file).
chmodSync(FILE, 0o600);
chmodSync(backup, 0o600);
if (prune && unknown.length) console.log(`\nremoved ${unknown.length} keys the code does not read`);
console.log(`\nrewrote ${FILE}; old file saved as ${backup} (delete it once you are happy: it holds your keys)`);
