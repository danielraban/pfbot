import assert from "node:assert/strict";
import test from "node:test";
import { addPoint, deskShare, exitSlippage, fakeJump, isRent, pctKnown, pctNow, POINT_MS, reasonKind, ruleExits } from "./auto-pure.ts";
import { PUMP_SUPPLY } from "./cost.ts";
import type { Engine, Position } from "./auto-engine";
import type { settings } from "./env";

type S = ReturnType<typeof settings>;
const pos = (p: Partial<Position>) => ({ mint: "M", entry: 1e-7, pct: null, ...p }) as Position;
const eng = (trail: { t: number; sol: number }[] = []) => ({ trails: new Map([["M", trail]]) }) as unknown as Engine;

test("isRent: only rent-exempt minimums of 128+ bytes", () => {
  assert.equal(isRent(128 * 6960), true);
  assert.equal(isRent(293 * 6960), true);
  assert.equal(isRent(127 * 6960), false);
  assert.equal(isRent(128 * 6960 + 1), false);
  assert.equal(isRent(0), false);
});

test("reasonKind drops numbers and signs, keeps ranges", () => {
  assert.equal(reasonKind("4 holders"), "N holders");
  assert.equal(reasonKind("7 holders"), "N holders");
  assert.equal(reasonKind("not climbing: +1.5%"), reasonKind("not climbing: -0.2%"));
  assert.equal(reasonKind("age 1.5-3 min"), "age N-N min");
});

test("ruleExits: copy takes the copy exits, other rules none", () => {
  const s = { copyStopLossPct: 40, copyTakeProfitPct: 0, copyTrail: true, copyTrailStartPct: 20, copyTrailGivebackPct: 10 } as S;
  assert.deepEqual(ruleExits(s, "copy"), { stopLossPct: 40, trailStartPct: 20, trailGivebackPct: 10, takeProfitPct: Infinity, timeStopSec: 0 });
  assert.deepEqual(ruleExits({ ...s, copyTakeProfitPct: 50 }, "copy"), { stopLossPct: 40, trailStartPct: 0, takeProfitPct: 50, timeStopSec: 0 });
  assert.deepEqual(ruleExits(s, "launch"), {});
});

test("ruleExits: a desk buy with a stop sells only at its stop", () => {
  assert.deepEqual(ruleExits({ handStopLossPct: 50 } as S, "hand"), { stopLossPct: 50, takeProfitPct: Infinity, trailStartPct: 0, timeStopSec: 0 });
});

test("pctKnown/pctNow: pos.pct first, else last cap tick, else null / 0", () => {
  assert.equal(pctKnown(eng(), pos({ pct: 12 })), 12);
  const cap = 1e-7 * PUMP_SUPPLY * 1.5; // 50% over entry
  assert.ok(Math.abs(pctKnown(eng([{ t: 1, sol: 1 }, { t: 2, sol: cap }]), pos({}))! - 50) < 1e-9);
  assert.equal(pctKnown(eng(), pos({})), null);
  assert.equal(pctNow(eng(), pos({})), 0);
  assert.equal(pctNow(eng(), pos({ pct: -30 })), -30);
});

test("deskShare: our share of a desk sell, null when unknown", () => {
  const p = pos({ entry: 0.001 });
  // Sold 1000 tokens for 2 SOL, 500 of them ours: 1 SOL back on 0.5 SOL cost.
  assert.deepEqual(deskShare(p, { sol: "2", tokens: "1000" }, 500), { pnlSol: 0.5, pct: 100 });
  assert.deepEqual(deskShare(p, { tokens: "1000" }, 500), { pnlSol: null, pct: null });
  assert.deepEqual(deskShare(p, { sol: "2", tokens: "0" }, 500), { pnlSol: null, pct: null });
  assert.deepEqual(deskShare(p, { sol: "2", tokens: "1000" }, 0), { pnlSol: null, pct: null });
  assert.deepEqual(deskShare(pos({ entry: 0 }), { sol: "2", tokens: "1000" }, 500), { pnlSol: 1, pct: null });
});

test("addPoint: keeps each window's low and high, so a short wick survives", () => {
  const pts: [number, number][] = [];
  addPoint(pts, 0, 105);
  addPoint(pts, 120, 55); // wick
  addPoint(pts, 480, 103);
  addPoint(pts, 490, 160); // spike
  addPoint(pts, 499, 100);
  assert.deepEqual(pts, [[120, 55], [490, 160]]);
  addPoint(pts, 500, 101);
  addPoint(pts, 900, 99);
  addPoint(pts, 950, 100);
  assert.deepEqual(pts, [[120, 55], [490, 160], [500, 101], [900, 99]]);
  for (let t = 1000; t < 600_000; t += 10) addPoint(pts, t, 100 + (t % 70));
  assert.ok(pts.length <= (600_000 / POINT_MS) * 2);
});

test("fakeJump: only a big upward tick soon after the last one is held back", () => {
  assert.equal(fakeJump(100, 2_100, 2_000), true, "21x in 2 s");
  assert.equal(fakeJump(100, 1_900, 2_000), false, "19x is trusted");
  assert.equal(fakeJump(100, 5_000, 20_000), false, "after a long gap a big move can be real");
  assert.equal(fakeJump(100, 1, 1_000), false, "drops always go through");
  assert.equal(fakeJump(undefined, 5_000, 0), false, "no earlier tick: nothing to compare");
});

test("exitSlippage: a losing exit widens after each slippage fail, never under the setting", () => {
  assert.equal(exitSlippage(800, 0), 800);
  assert.equal(exitSlippage(800, 1), 2_000);
  assert.equal(exitSlippage(800, 2), 4_000);
  assert.equal(exitSlippage(800, 9), 4_000);
  assert.equal(exitSlippage(3_000, 1), 3_000, "a setting wider than the step stays");
});
