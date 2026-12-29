// Finds wallets whose keys are in secrets/backups/ or secrets/keys.jsonl but not in secrets/wallets.json, opens each with
// WALLETS_PASSPHRASE to prove it is readable, and (with --write) adds them back in one locked, verified save.
// Run: node --experimental-strip-types --env-file=.env scripts/restore-keys.mjs [--write] [--dropped]
// --dropped also restores keys whose save failed (never in the store, but possibly funded).
import { checkKeys, restoreMissing } from "../lib/accounts.ts";

const write = process.argv.includes("--write");
const { restored, unreadable, dropped, corrupt } = await restoreMissing(write, process.argv.includes("--dropped"));
if (corrupt) console.log(`secrets/wallets.json would not parse: moved to ${corrupt} (kept, not deleted). Names and archived flags now come from backups and the key log.`);
if (!restored.length && !unreadable.length) console.log("Nothing missing: every backed-up key is in secrets/wallets.json.");
for (const p of restored) console.log(`${write ? "restored" : "missing (run with --write to restore)"}: ${p}`);
for (const p of unreadable) console.log(`UNREADABLE with this passphrase: ${p}`);
for (const p of dropped) console.log(`from a failed save, never in the store (add --dropped to restore if it was funded): ${p}`);
const problems = await checkKeys();
console.log(problems.length ? `Key check: ${problems.join("; ")}` : "Key check: every key opens.");
// Non-zero when anything is still wrong, so a wrapper never takes a failed restore for a good one.
if (problems.length || unreadable.length || (restored.length && !write)) process.exitCode = 1;
