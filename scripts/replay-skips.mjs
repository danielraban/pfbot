// Prices every skipped copy from GMGN candles, so a rule is judged on all its skips and not only the few with a recorded
// path. Bought copies go through the same replay first: if it does not match their real results, do not trust the rest.
// Candles cached in data/skip-candles.json. No Helius. The GMGN key is shared with live reads, so calls are throttled.
// Run: node --experimental-strip-types scripts/replay-skips.mjs [days=5]
import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { EXITS, simExit, skipCategory, stats } from "../lib/replay.ts";

const exec = promisify(execFile);
const CACHE = "data/skip-candles.json";
const GAP_MS = 1_500; // 40 calls a minute
const HOLD_MS = 12 * 60_000;
const RULES = ["price ran past the wallet (gap)", "probe under the min wallet buy", "wallet already held / later buy"];
const days = Number(process.argv[2] ?? 5);
const since = Date.now() - days * 86_400_000;

const jsonl = (f) => readFileSync(f, "utf8").split("\n").flatMap((l) => { try { return l ? [JSON.parse(l)] : []; } catch { return []; } });
const log = jsonl("data/auto.jsonl");
const names = existsSync("data/wallet-names.json") ? JSON.parse(readFileSync("data/wallet-names.json", "utf8")) : {};
const solPrices = jsonl("data/paths.jsonl").map((p) => [p.at, p.solUsd]);
const solUsdAt = (at) => solPrices.reduce((best, row) => (Math.abs(row[0] - at) < Math.abs(best[0] - at) ? row : best), solPrices[0])[1];
const median = (xs) => [...xs].sort((a, b) => a - b)[xs.length >> 1] ?? 0;

// What a real copy paid over the wallet: the entry a skipped copy would have had.
const buys = log.filter((r) => r.kind === "buy" && r.rule === "copy" && r.ok && !r.add && r.at >= since && r.tokens > 0 && r.spentSol > 0);
const usualGap = median(buys.map((r) => r.gapAvgPct).filter((v) => typeof v === "number"));

const seen = new Set();
const rows = [];
for (const s of [...jsonl("data/copy-skips.jsonl"), ...log.filter((r) => r.kind === "buy" && r.rule === "copy" && r.ok === false).map((r) => ({ at: r.at, mint: r.mint, wallet: r.copiedFrom, reason: r.note ?? "" }))]) {
  const rule = skipCategory(s.reason);
  const key = `${rule}:${s.wallet}:${s.mint}`;
  if (s.at < since || !RULES.includes(rule) || seen.has(key)) continue;
  seen.add(key);
  const now = /now ([\d.e+-]+)\)/.exec(s.reason); // a gap refusal says the price we would have paid
  const entry = now ? Number(now[1]) : (s.price ?? 0) * (1 + usualGap / 100);
  const paid = s.solPaid ?? Number(/paid ([\d.]+) SOL/.exec(s.reason)?.[1] ?? NaN);
  if (entry > 0) rows.push({ rule, wallet: s.wallet, mint: s.mint, at: s.at, entry, paid });
}
const real = buys.map((r) => ({ mint: r.mint, at: r.at, entry: r.spentSol / r.tokens, pnl: log.filter((x) => x.mint === r.mint && x.reason && typeof x.pnlSol === "number" && x.ok).reduce((a, x) => a + x.pnlSol, 0), spent: r.spentSol }));

const cache = existsSync(CACHE) ? JSON.parse(readFileSync(CACHE, "utf8")) : {};
const windows = new Map();
for (const r of [...rows, ...real]) {
  const w = windows.get(r.mint) ?? { from: r.at, to: r.at };
  windows.set(r.mint, { from: Math.min(w.from, r.at), to: Math.max(w.to, r.at) });
}
const todo = [...windows].filter(([mint]) => !cache[mint]);
console.log(`${rows.length} skips, ${real.length} bought copies, ${windows.size} coins, ${todo.length} to fetch (usual gap ${usualGap}%)`);
for (const [i, [mint, w]] of todo.entries()) {
  const args = ["market", "kline", "--chain", "sol", "--address", mint, "--resolution", "30s", "--from", String(Math.floor(w.from / 1000) - 60), "--to", String(Math.ceil((w.to + HOLD_MS) / 1000)), "--raw"];
  try {
    const { stdout } = await exec("gmgn-cli", args, { timeout: 15_000, maxBuffer: 16 * 1024 * 1024 });
    cache[mint] = (JSON.parse(stdout).list ?? []).map((c) => [c.time, Number(c.low), Number(c.close)]);
  } catch (err) {
    if (/429/.test(String(err?.stderr ?? err))) { console.log("GMGN 429: stopping, the cache keeps what came back"); break; }
    cache[mint] = [];
  }
  if (i % 25 === 0) { writeFileSync(CACHE, JSON.stringify(cache)); console.log(`${i + 1}/${todo.length}`); }
  await new Promise((r) => setTimeout(r, GAP_MS));
}
writeFileSync(CACHE, JSON.stringify(cache));

/** A skip as a path in SOL cap: entry at 0, then each later candle's low and close. Null if the candles do not reach it. */
function result(r) {
  const solUsd = solUsdAt(r.at);
  const points = [[0, r.entry * 1e9]];
  for (const [time, low, close] of cache[r.mint] ?? []) {
    if (time + 30_000 <= r.at || time > r.at + HOLD_MS) continue;
    const ms = Math.max(1, time - r.at);
    // The entry's own candle: its low can be from before the wallet's buy, and would fire the stop at once.
    if (time > r.at) points.push([ms, (low / solUsd) * 1e9]);
    points.push([ms + 29_000, (close / solUsd) * 1e9]);
  }
  if (points.length < 3 || points[1][1] > points[0][1] * 5 || points[1][1] < points[0][1] / 5) return null; // not the same price: another pool or quote
  return simExit(points, solUsd, EXITS);
}

const line = (xs) => {
  const s = stats(xs);
  if (!s) return "n 0";
  const sorted = [...xs].sort((a, b) => a - b);
  const exTop = xs.length > 1 ? sorted.slice(0, -1).reduce((a, b) => a + b, 0) / (xs.length - 1) : 0;
  return `n ${s.n}  won ${s.winPct}%  avg ${s.avgPct}%  median ${s.medianPct}%  without top ${exTop.toFixed(1)}%`;
};

const check = real.map((r) => ({ sim: result(r), real: (r.pnl / r.spent) * 100 })).filter((r) => r.sim != null);
console.log(`\nCHECK bought copies, ${check.length} of ${real.length} priced`);
console.log(`  candle replay: ${line(check.map((r) => r.sim))}`);
console.log(`  real result:   ${line(check.map((r) => r.real))}`);

const priced = rows.map((r) => ({ ...r, pct: result(r) })).filter((r) => r.pct != null);
const mid = since + (Date.now() - since) / 2;
const band = (sol) => (!(sol >= 0) ? "unknown" : sol < 0.25 ? "<0.25 SOL" : sol < 1 ? "0.25-1 SOL" : sol < 5 ? "1-5 SOL" : "5+ SOL");
const group = (list, keyOf) => {
  const out = new Map();
  for (const r of list) out.set(keyOf(r), [...(out.get(keyOf(r)) ?? []), r]);
  return [...out].sort((a, b) => b[1].length - a[1].length);
};
for (const rule of RULES) {
  const list = priced.filter((r) => r.rule === rule);
  console.log(`\n${rule}: ${list.length} of ${rows.filter((r) => r.rule === rule).length} priced\n  all: ${line(list.map((r) => r.pct))}`);
  for (const [k, v] of group(list, (r) => band(r.paid))) console.log(`  ${k}: ${line(v.map((r) => r.pct))}`);
  for (const [w, v] of group(list, (r) => r.wallet).slice(0, 10)) {
    const xs = v.map((r) => r.pct);
    const sum = (ys) => ys.reduce((a, b) => a + b, 0);
    const halves = [v.filter((r) => r.at < mid), v.filter((r) => r.at >= mid)].map((h) => sum(h.map((r) => r.pct)));
    const s = stats(xs);
    const exTop = (sum(xs) - Math.max(...xs)) / Math.max(1, xs.length - 1);
    const pass = xs.length >= 15 && exTop > 0 && s.medianPct > 0 && halves.every((h) => h > 0);
    console.log(`  ${names[w] ?? w?.slice(0, 6)}: ${line(xs)}  halves ${halves.map((h) => Math.round(h)).join(" / ")}${pass ? "  PASS" : ""}`);
  }
}
