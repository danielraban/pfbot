import assert from "node:assert/strict";
import test from "node:test";
import { closedPositions } from "./auto-log.ts";

test("closedPositions: buy + add + trim + exit as one position, newest first, failed buys left out", () => {
  const rows = [
    { kind: "buy", at: 1, mint: "A", symbol: "AAA", rule: "snipe", ok: true, spentSol: 0.25, note: "bought" },
    { kind: "buy", at: 2, mint: "A", symbol: "AAA", rule: "snipe", ok: true, spentSol: 0.25, add: true, note: "bought" },
    { at: 3, mint: "A", symbol: "AAA", reason: "copy trim", pct: 20, pnlSol: 0.05, ok: true, peakPct: 30 },
    { at: 4, mint: "A", symbol: "AAA", reason: "trailing stop", pct: 10, pnlSol: 0.05, ok: true, peakPct: 40 },
    { kind: "closed", at: 5, mint: "A" },
    { kind: "buy", at: 6, mint: "B", symbol: "BBB", rule: "trend", ok: false, note: "failed on chain" },
    { kind: "closed", at: 7, mint: "B" },
    { at: 8, mint: "C", symbol: "CCC", reason: "stop loss", pct: -12, pnlSol: -0.03, ok: true },
    { kind: "closed", at: 9, mint: "C" },
    // "closed" written just before its sell row.
    { kind: "buy", at: 10, mint: "D", symbol: "DDD", rule: "snipe", ok: true, spentSol: 0.25, note: "bought" },
    { kind: "closed", at: 11, mint: "D" },
    { at: 11, mint: "D", symbol: "DDD", reason: "manual sell", pct: 67, pnlSol: 0.17, ok: true },
  ];
  const text = rows.map((r) => JSON.stringify(r)).join("\n") + "\n{torn";
  const got = closedPositions(text, 10);
  assert.deepEqual(got.map((p) => p.mint), ["D", "C", "A"]);
  assert.equal(got[0]!.reason, "manual sell");
  const a = got[2]!;
  assert.equal(a.spentSol, 0.5);
  assert.equal(Number(a.pnlSol.toFixed(3)), 0.1);
  assert.equal(Math.round(a.pct!), 20);
  assert.equal(a.reason, "trailing stop");
  assert.equal(a.peakPct, 40);
  assert.equal(a.openedAt, 1);
  // Buy older than the tail: spend unknown, % from the last sell.
  assert.equal(got[1]!.openedAt, null);
  assert.equal(got[1]!.pct, -12);
  assert.equal(closedPositions(text, 1).length, 1);
});

test("closedPositions: a sell logged after the close joins that position, not the next buy of the coin", () => {
  const rows = [
    { kind: "buy", at: 1, mint: "E", symbol: "EEE", rule: "snipe", ok: true, spentSol: 0.25, note: "bought" },
    { at: 2, mint: "E", symbol: "EEE", reason: "manual sell", pct: 20, pnlSol: 0.05, ok: true },
    { kind: "closed", at: 2, mint: "E" },
    // The leftover after Sell all, booked after the close.
    { at: 3, mint: "E", symbol: "EEE", reason: "manual sell", pct: 20, pnlSol: 0.01, ok: true },
    { kind: "buy", at: 4, mint: "E", symbol: "EEE", rule: "snipe", ok: true, spentSol: 0.25, note: "bought" },
    { at: 5, mint: "E", symbol: "EEE", reason: "stop loss", pct: -10, pnlSol: -0.025, ok: true },
    { kind: "closed", at: 5, mint: "E" },
  ];
  const got = closedPositions(rows.map((r) => JSON.stringify(r)).join("\n"), 10);
  assert.equal(got.length, 2);
  assert.equal(got[0]!.reason, "stop loss");
  assert.equal(Number(got[0]!.pnlSol.toFixed(3)), -0.025);
  assert.equal(Number(got[1]!.pnlSol.toFixed(3)), 0.06);
  assert.equal(Math.round(got[1]!.pct!), 24);
});
