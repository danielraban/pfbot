import assert from "node:assert/strict";
import test from "node:test";
import { EXITS, exitsFor, replaySkips, replayTimeStops, simExit, skipCategory, stats, type PathRow } from "./replay.ts";

// SOL at $100: a 50 SOL cap is $5k (small), 200 SOL is $20k (big).
const path = (mint: string, base: number, moves: [number, number][], bought = false, at = 1_000_000): PathRow => ({
  mint, at, rule: "copy", bought, solUsd: 100, points: [[0, base], ...moves.map(([ms, pct]) => [ms, base * (1 + pct / 100)] as [number, number])],
});

test("small caps sell at the 30 s stop, big caps hold to 10 min, the stop loss cuts first", () => {
  const exits = { smallStopSec: 30, bigCapUsd: 15_000, bigHoldSec: 600, stopPct: 35, costPct: 3 };
  assert.equal(Math.round(simExit(path("a", 50, [[10_000, 20], [31_000, 10], [300_000, -50]]).points, 100, exits)!), 7);
  assert.equal(Math.round(simExit(path("b", 200, [[31_000, 10], [601_000, 40]]).points, 100, exits)!), 37);
  assert.equal(simExit(path("c", 50, [[5_000, -40]]).points, 100, exits), -38);
});

test("cap limit 0: every copy takes the small stop; big hold 0: big caps have no time stop", () => {
  const exits = { smallStopSec: 30, bigCapUsd: 0, bigHoldSec: 600, stopPct: 35, costPct: 3 };
  assert.equal(Math.round(simExit(path("b", 200, [[31_000, 10], [601_000, 40]]).points, 100, exits)!), 7, "a $20k copy sells at 30 s");
  const noBigStop = { ...exits, bigCapUsd: 15_000, bigHoldSec: 0 };
  assert.equal(Math.round(simExit(path("b", 200, [[31_000, 10], [601_000, 40]]).points, 100, noBigStop)!), 37, "held to the last tick");
  const noSmallStop = { ...exits, bigCapUsd: 15_000, smallStopSec: 0 };
  assert.equal(Math.round(simExit(path("a", 50, [[31_000, 10], [300_000, 25]]).points, 100, noSmallStop)!), 22, "COPY_TIME_STOP_SEC=0: no time stop");
  const perWallet = { ...noSmallStop, walletStops: { W: 30, N: 0 } };
  assert.equal(Math.round(simExit(path("a", 50, [[31_000, 10], [300_000, 25]]).points, 100, exitsFor(perWallet, "W"))!), 7, "the wallet's own 30 s stop");
  assert.equal(Math.round(simExit(path("b", 200, [[31_000, 10], [601_000, 40], [700_000, 50]]).points, 100, exitsFor({ ...perWallet, bigHoldSec: 600 }, "N"))!), 47, "no own stop: no big-cap stop either");
});

test("skip notes map to the rule that made them", () => {
  assert.equal(skipCategory("skipped X: it already holds it (an add, not its first buy)"), "wallet already held / later buy");
  assert.equal(skipCategory("price ran too far past the copied wallet's (cap 6.60e-7 SOL/token, now 6.78e-7): not sent"), "price ran past the wallet (gap)");
  assert.equal(skipCategory("skipped X: cap $3,209 at the wallet's price (copies only coins at $5,000+)"), "under the min cap");
  assert.equal(skipCategory("something new"), "other");
});

test("skips join their paths within 2 min; gap refusals split by how far past", () => {
  const paths = [path("g1", 50, [[31_000, 20]]), path("g2", 50, [[31_000, -10]]), path("far", 50, [[31_000, 5]], false, 9_000_000), path("bought", 50, [[31_000, 99]], true)];
  const skips = [
    { mint: "g1", at: 1_030_000, reason: "price ran too far past the copied wallet's (cap 1.00e-7 SOL/token, now 1.05e-7): not sent" },
    { mint: "g2", at: 1_000_000, reason: "price ran too far past the copied wallet's (cap 1.00e-7 SOL/token, now 1.20e-7): not sent" },
    { mint: "far", at: 1_000_000, reason: "price ran too far past the copied wallet's (cap 1e-7 SOL/token, now 1e-7)" },
  ];
  const r = replaySkips(paths, skips, EXITS);
  assert.deepEqual(r.byReason["price ran past the wallet (gap)"], { n: 2, avgPct: 2, medianPct: 2, winPct: 50 });
  assert.equal(r.byGap["12-20%"]?.n, 1); // 1.05 x 1.08 = +13.4%
  assert.equal(r.byGap["20-40%"]?.n, 1); // 1.20 x 1.08 = +29.6%
});

test("time-stop replay: bought copies under and over the cap limit, by hold length", () => {
  const r = replayTimeStops([path("s", 50, [[31_000, 10], [61_000, -20], [90_000, -20]], true)], EXITS, 0, [30, 60]);
  assert.equal(r["<$15,000"]?.["30s"]?.avgPct, 7);
  assert.equal(r["<$15,000"]?.["60s"]?.avgPct, -23);
  const trailOnly = { ...path("t", 50, [[31_000, 10], [61_000, -20], [90_000, -20]], true), wallet: "T" };
  assert.deepEqual(replayTimeStops([trailOnly], { ...EXITS, walletStops: { T: 0 } }, 0, [30]), {}, "no-time-stop wallets left out");
  assert.equal(stats([]), null);
});
