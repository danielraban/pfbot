// Where a copy's time goes, from data/auto.jsonl only: no RPC, no credits. Stage times, the gate's slow tail and the entry
// gap by slots behind. Run: node scripts/copy-latency.mjs [days=14]   Self-check: node scripts/copy-latency.mjs --check
import { readFileSync } from "node:fs";

const pct = (xs, q) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * q))] : null);
const STAGES = ["gateMs", "prepMs", "sendMs", "landMs"];
const num = (x) => (typeof x === "number" ? x : null);

/** Seen to sent: what our own code spent. */
export const sentMs = (t) => (t.gateMs ?? 0) + (t.prepMs ?? 0) + (t.sendMs ?? 0);
export function report(rows) {
  const line = (name, xs) => `${name.padEnd(22)} n ${String(xs.length).padStart(4)}  p50 ${String(pct(xs, 0.5)).padStart(5)}  p90 ${String(pct(xs, 0.9)).padStart(5)}`;
  const out = [];
  for (const k of STAGES) out.push(line(k, rows.map((r) => num(r.timing[k])).filter((x) => x != null)));
  const sent = rows.map((r) => sentMs(r.timing));
  out.push(line("seen to sent", sent), `over 1300 ms: ${sent.filter((x) => x > 1300).length} of ${sent.length}`, "", "gate bands:");
  for (const [name, lo, hi] of [["under 300", 0, 300], ["300-900", 300, 900], ["900+", 900, Infinity]]) {
    const band = rows.filter((r) => r.timing.gateMs >= lo && r.timing.gateMs < hi);
    const slots = band.map((r) => num(r.timing.slotsAfter)).filter((x) => x != null);
    out.push(`  ${name}: ${band.length}${slots.length ? `, slots behind p50 ${pct(slots, 0.5)}` : ""}`);
  }
  const gaps = {};
  for (const r of rows) if (r.gapAvgPct != null && r.timing.slotsAfter != null) (gaps[Math.min(r.timing.slotsAfter, 6)] ??= []).push(r.gapAvgPct);
  out.push("", "entry gap over the wallet, % by slots behind:");
  for (const [k, xs] of Object.entries(gaps)) out.push(`  ${line(`${k} slots`, xs)}`);
  return out.join("\n");
}

if (process.argv[2] === "--check") {
  const t = { gateMs: 1200, prepMs: 100, sendMs: 20 };
  if (sentMs(t) !== 1320) throw new Error("stage maths");
  if (!report([{ timing: t }]).includes("over 1300 ms: 1 of 1")) throw new Error("report");
  console.log("ok");
} else {
  const since = Date.now() - Number(process.argv[2] ?? 14) * 86_400_000;
  const rows = readFileSync("data/auto.jsonl", "utf8").split("\n").flatMap((l) => {
    try {
      const o = l ? JSON.parse(l) : null;
      return o?.kind === "buy" && o.rule === "copy" && o.ok && o.timing && !o.add && o.at >= since ? [o] : [];
    } catch {
      return [];
    }
  });
  console.log(report(rows));
}
