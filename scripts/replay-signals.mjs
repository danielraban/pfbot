// Replays two exit/entry ideas against recorded copy price paths before either one trades: 1. 2. Confluence:
// copies of coins other watched wallets bought within 120 s, vs coins one wallet bought alone. Run: node
// scripts/replay-signals.mjs [minBagPct=25]
import { readFileSync, existsSync } from "node:fs";

const rd = (f) => (existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }) : []);
const minBag = Number(process.argv[2] ?? 25);
const LAG_MS = 1300; // our sell lands about this long after we see the trade
const COST = 2.5; // pump fee both ways plus slippage, %
const STOP = Number(process.env.COPY_STOP_LOSS_PCT ?? 50);
const TP = Number(process.env.COPY_TAKE_PROFIT_PCT ?? 300);

const paths = rd("data/paths.jsonl").filter((p) => p.rule === "copy" && p.points?.length > 5 && p.points.every(([, c]) => c > 0));
const sells = rd("data/big-sells.jsonl");
const rows = rd("data/auto.jsonl");

// The live exits on one path, with an optional forced exit time (ms after the path's start).
function sim(p, exitMs = Infinity) {
  const [t0, base] = p.points[0];
  for (const [ms, cap] of p.points) {
    const v = (cap / base - 1) * 100;
    if (ms - t0 >= exitMs) return v - COST;
    if (ms - t0 >= 5000 && v <= -STOP) return -STOP - 1.5 - COST;
    if (v >= TP) return TP - COST;
  }
  return (p.points.at(-1)[1] / base - 1) * 100 - COST;
}
const stats = (a) => {
  if (!a.length) return "n=0";
  const s = [...a].sort((x, y) => x - y);
  return `n=${s.length} mean ${(s.reduce((x, y) => x + y, 0) / s.length).toFixed(1)}% med ${s[s.length >> 1].toFixed(1)}% win ${((100 * s.filter((x) => x > 0).length) / s.length).toFixed(0)}%`;
};

console.log(`Big sells (bag share >= ${minBag}%, stop ${STOP}%, take profit ${TP}%): ${sells.length} rows logged`);
for (const role of ["dev", "top", "any"]) {
  const base = [], alt = [];
  for (const p of paths) {
    const first = sells.find((r) => r.mint === p.mint && r.at >= p.at && r.at <= p.until && (role === "any" || r.role === role) && (r.bagPct ?? 0) >= minBag && r.trader !== p.wallet);
    if (!first) continue;
    base.push(sim(p));
    alt.push(sim(p, first.at + LAG_MS - p.at));
  }
  console.log(`  ${role.padEnd(4)} live exits: ${stats(base)}`);
  console.log(`  ${role.padEnd(4)} + exit on its sell: ${stats(alt)}`);
}

// Confluence: who bought each coin when (watched wallets' paper buys, our copies' source wallets).
const buys = new Map();
const add = (m, w, t) => (buys.get(m) ?? buys.set(m, []).get(m)).push({ w, t });
for (const r of rows) {
  if (r.kind === "paperCopy") add(r.mint, r.wallet, r.at - r.holdSec * 1000);
  if (r.kind === "buy" && r.rule === "copy" && r.copiedFrom) add(r.mint, r.copiedFrom, r.startedAt ?? r.at);
}
const groups = {};
for (const p of paths.filter((p) => p.bought)) {
  const w = rows.find((r) => r.kind === "buy" && r.ok && r.mint === p.mint)?.copiedFrom;
  const others = new Set((buys.get(p.mint) ?? []).filter((x) => x.w !== w && x.t <= p.at + 2000 && p.at - x.t <= 120_000).map((x) => x.w)).size;
  (groups[others === 0 ? "alone" : others === 1 ? "+1 wallet" : "+2 wallets"] ??= []).push(sim(p));
}
console.log("Confluence (bought copies, live exits):");
for (const [k, a] of Object.entries(groups)) console.log(`  ${k.padEnd(10)} ${stats(a)}`);
