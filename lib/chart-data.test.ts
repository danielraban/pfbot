import test from "node:test";
import assert from "node:assert/strict";
import { keptTrades, pnlCurve, positionLines, PULSE_MS, tradeCopied } from "./chart-data.ts";

test("positionLines: entry, peak and stop from the entry cap", () => {
  assert.deepEqual(positionLines(100, 50, 25), [
    { key: "entry", label: "entry", v: 100 },
    { key: "peak", label: "peak +50%", v: 150 },
    { key: "stop", label: "stop −25%", v: 75 },
  ]);
});

test("positionLines: no entry means no lines, and no stop means no stop line", () => {
  assert.deepEqual(positionLines(null, 50, 25), []);
  assert.deepEqual(positionLines(100, null, null).map((l) => l.key), ["entry"]);
  assert.deepEqual(positionLines(100, -5, null).map((l) => l.key), ["entry"], "never above entry: no peak line");
});

test("pnlCurve: oldest first, running total", () => {
  const got = pnlCurve([{ closedAt: 2, mint: "b", symbol: "B", pnlSol: -0.5 }, { closedAt: 1, mint: "a", symbol: "A", pnlSol: 1 }]);
  assert.deepEqual(got.map((p) => [p.symbol, p.sol]), [["A", 1], ["B", 0.5]]);
});

test("tradeCopied: a copy and a rechecked copy, not a skip", () => {
  assert.equal(tradeCopied("copied: 0.1 SOL"), true);
  assert.equal(tradeCopied("rechecked X after 5 s at $22k: copied: ok"), true);
  assert.equal(tradeCopied("skipped X: bought before"), false);
  assert.equal(tradeCopied(undefined), false);
});

test("keptTrades: last 20, plus the window, up to max", () => {
  const now = 1e9;
  const list = (n: number, gap: number) => Array.from({ length: n }, (_, i) => ({ at: now - i * gap }));
  assert.equal(keptTrades(list(30, 3_600_000), now).length, 20, "old trades: only the last 20");
  assert.equal(keptTrades(list(60, 60_000), now).length, 60, "an hour stays for trades1h");
  assert.equal(keptTrades(list(300, 1000), now).length, 200);
  assert.equal(keptTrades(list(60, 60_000), now, PULSE_MS, 100).length, 20, "the desk gets the pulse window");
  assert.equal(keptTrades(list(150, 1000), now, PULSE_MS, 100).length, 100);
});


test("positionLines: a take profit line above entry", () => {
  assert.deepEqual(positionLines(100, null, 50, 100).at(-1), { key: "tp", label: "take +100%", v: 200 });
});
