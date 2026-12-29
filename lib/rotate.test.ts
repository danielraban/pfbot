import assert from "node:assert/strict";
import test from "node:test";
import { notFlat, PENDING_LAND_MS, runSteps, type Steps } from "./rotate-steps.ts";

test("notFlat: open positions and fresh buys block, old pending marks do not", () => {
  const now = 1_000_000;
  assert.match(notFlat(2, false, false, [], now) ?? "", /2 positions open/);
  assert.match(notFlat(0, false, false, [now - 1_000], now) ?? "", /may still land/);
  assert.equal(notFlat(0, false, false, [now - PENDING_LAND_MS - 1], now), null);
  assert.equal(notFlat(0, false, false, [], now), null);
  assert.match(notFlat(0, true, false, [], now) ?? "", /buy is going out/);
  assert.match(notFlat(0, false, true, [], now) ?? "", /may still land/);
});

function steps(over: Partial<Steps>, calls: string[]): Steps {
  return {
    create: async () => (calls.push("create"), "NEW"),
    fund: async () => (calls.push("fund"), { ok: true }),
    funded: async () => (calls.push("funded"), true),
    flat: async () => (calls.push("flat"), null),
    switchTo: async () => void calls.push("switch"),
    sweepOld: async () => (calls.push("sweep"), { ok: true }),
    log: () => undefined,
    ...over,
  };
}

test("runSteps: fund, see it, switch, then sweep", async () => {
  const calls: string[] = [];
  const r = await runSteps(steps({}, calls));
  assert.deepEqual(calls, ["create", "fund", "funded", "flat", "switch", "sweep"]);
  assert.equal(r.ok, true);
});

test("runSteps: a failed or unseen funding, or a bot not flat after it, never switches, and is not retried", async () => {
  for (const over of [{ fund: async () => ({ ok: false, error: "x" }) }, { funded: async () => false }, { flat: async () => "1 position open" }] as Partial<Steps>[]) {
    const calls: string[] = [];
    const r = await runSteps(steps(over, calls));
    assert.ok(!calls.includes("switch") && !calls.includes("sweep"));
    assert.deepEqual([r.ok, r.retry], [false, false]);
  }
});

test("runSteps: coins left in the old wallet are named", async () => {
  const r = await runSteps(steps({ sweepOld: async () => ({ ok: true, note: "sent 0.1 SOL; left 1 coin in it (AbCdEf)" }) }, []));
  assert.match(r.note, /old wallet: .*left 1 coin/);
});

test("runSteps: a failed sweep still counts as rotated, and says so", async () => {
  const r = await runSteps(steps({ sweepOld: async () => ({ ok: false, error: "still holds 1 coin" }) }, []));
  assert.equal(r.ok, true);
  assert.match(r.note, /sweep it on the Accounts tab/);
});

test("runSteps: a sweep that throws after the switch still counts as rotated", async () => {
  const r = await runSteps(steps({ sweepOld: async () => { throw new Error("rpc down"); } }, []));
  assert.equal(r.ok, true);
  assert.match(r.note, /bot now trades NEW; sweeping the old wallet failed \(rpc down\)/);
});
