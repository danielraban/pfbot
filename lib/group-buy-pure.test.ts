import assert from "node:assert/strict";
import test from "node:test";
import { curveQuoteIn, groupLamports, overCap, poolQuoteKept, sellSummary, walletsProblem } from "./group-buy-pure.ts";

test("walletsProblem: count, duplicates and unknown wallets are refused", () => {
  const ours = ["a", "b", "c", "d", "e", "f"];
  assert.equal(walletsProblem(["a", "b"], ours, 2), null);
  assert.match(walletsProblem(["a"], ours, 2) ?? "", /2 to 5/);
  assert.equal(walletsProblem(["a"], ours, 1), null);
  assert.match(walletsProblem(ours, ours, 2) ?? "", /2 to 5/);
  assert.match(walletsProblem(["a", "a"], ours, 2) ?? "", /twice/);
  assert.match(walletsProblem(["a", "bot"], ours, 2) ?? "", /active extra/);
});

test("groupLamports: the cap is on the total, not per wallet", () => {
  assert.deepEqual(groupLamports(["0.1", " 0.4 "], "0.5"), [100_000_000n, 400_000_000n]);
  assert.throws(() => groupLamports(["0.3", "0.3"], "0.5"), /total is above/);
  assert.throws(() => groupLamports(["0.1", "0"], "0.5"), /above 0/);
  assert.throws(() => groupLamports(["0.1", "x"], "0.5"));
});

test("curveQuoteIn: buys in a row match one big buy", () => {
  // A fresh pump curve: 1.073B tokens (6 decimals) against 30 SOL.
  const T = 1_073_000_000_000_000n;
  const Q = 30_000_000_000n;
  const buy = (t: bigint, q: bigint, sol: bigint) => (sol * t) / (q + sol);
  let t = T;
  let q = Q;
  let got = 0n;
  for (const sol of [500_000_000n, 1_000_000_000n, 250_000_000n]) {
    const out = buy(t, q, sol);
    q += curveQuoteIn(t, q, out);
    t -= out;
    got += out;
  }
  const once = buy(T, Q, 1_750_000_000n);
  const gap = got > once ? got - once : once - got;
  assert.ok(gap < once / 1_000_000n, `${got} vs ${once}`);
});

test("poolQuoteKept: the LP fee stays in the pool", () => {
  assert.equal(poolQuoteKept(1_000_000n, 20n), 1_002_000n);
  assert.equal(poolQuoteKept(1_000_000n, 0n), 1_000_000n);
});

test("overCap: agrees with groupLamports at exactly the cap", () => {
  for (const [sols, max] of [[["0.2", "0.2", "0.2"], "0.6"], [["0.1", "0.2"], "0.3"]] as const) {
    assert.equal(overCap([...sols], max), false);
    assert.doesNotThrow(() => groupLamports([...sols], max));
  }
  assert.equal(overCap(["0.1", "0.200000001"], "0.3"), true);
  assert.equal(overCap(["", "x", "0.3"], "0.3"), false);
});

test("sellSummary: pending is not sold, a quote sold nothing", () => {
  const sold = { ok: true, sent: true };
  assert.equal(sellSummary(true, [sold, sold]), "Sold from 2 of 2");
  assert.match(sellSummary(true, [sold, { ok: true, sent: true, pending: true }, { ok: false }]), /^Sold from 1 of 3; 1 may still land/);
  assert.match(sellSummary(false, [{ ok: true, sent: false }]), /nothing sent/);
});
