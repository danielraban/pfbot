import test from "node:test";
import assert from "node:assert/strict";
import { exitReason, resolvedCopyExits } from "./cost.ts";
import { capLimit, formatUsd } from "./format.ts";
import { copyPlan, deckBuying, exitWarnings } from "./setup-deck.ts";

const s = { copyStopLossPct: 100, copyTakeProfitPct: 0, copyTrail: false, copyTrailStartPct: 20, copyTrailGivebackPct: 10, trailGivebackPct: 12, copyTimeStopMaxCapUsd: 15_000, copyBigCapMaxSec: 600 };
const w = (wallet: string, x = {}, exits = resolvedCopyExits(s, undefined, undefined)) => ({ wallet, copy: true, exits, ...x });

test("resolvedCopyExits: a wallet's own trail beats a take profit, as exitReason does", () => {
  const x = resolvedCopyExits({ ...s, copyTakeProfitPct: 50 }, { trailStartPct: 30, trailGivebackPct: 15 }, undefined);
  assert.equal(x.takeProfitPct, null);
  assert.deepEqual(x.trail, { startPct: 30, givebackPct: 15 });
  assert.equal(exitReason(60, 0, { stopLossPct: 100, takeProfitPct: 50, trailStartPct: 30, trailGivebackPct: 15, timeStopSec: 0, timeStopMinPct: 0 }, 60), null, "no sale at +60 on that trail");
});

test("resolvedCopyExits: take profit replaces the shared trail, and keeps the main giveback for a wallet's trail", () => {
  assert.equal(resolvedCopyExits({ ...s, copyTrail: true, copyTakeProfitPct: 50 }, undefined, undefined).trail, null);
  assert.equal(resolvedCopyExits({ ...s, copyTakeProfitPct: 50 }, { trailStartPct: 30 }, undefined).trail?.givebackPct, 12);
  assert.equal(resolvedCopyExits({ ...s, copyTrail: true }, { trailStartPct: 0 }, undefined).trail, null, "0 = no trail for it");
});

test("resolvedCopyExits: cap tiers", () => {
  assert.deepEqual([resolvedCopyExits(s, undefined, 30).timeStopSec, resolvedCopyExits(s, undefined, 30).bigCapTimeStopSec], [30, 600]);
  assert.equal(resolvedCopyExits({ ...s, copyBigCapMaxSec: 0 }, undefined, 30).bigCapTimeStopSec, null);
  assert.equal(resolvedCopyExits({ ...s, copyTimeStopMaxCapUsd: 0 }, undefined, 30).bigCapTimeStopSec, 30, "cap rule off: every copy");
  assert.equal(resolvedCopyExits(s, undefined, undefined).bigCapTimeStopSec, null);
});

test("copyPlan: pads say how many wallets have an exit, and warnings read the right way round", () => {
  const p = copyPlan([w("aaaaaaaaaa", { name: "dior" }), w("bbbbbbbbbb", {}, resolvedCopyExits(s, undefined, 45)), w("cccccccccc", {}, resolvedCopyExits(s, { trailStartPct: 30, trailGivebackPct: 15 }, undefined))]);
  assert.deepEqual(p.bare, ["dior"]);
  assert.equal(p.stop, null, "−100% never fires");
  assert.equal(p.timeStop, "45s / 600s (1/3)");
  assert.equal(p.trail, "+30%/−15% (1/3)");
  assert.deepEqual(exitWarnings(p), [{ text: "1 of 3 copied wallets has no stop, take profit, trail or time stop: nothing sells their copies on price or time.", wallets: ["dior"] }]);
  assert.match(exitWarnings(copyPlan([w("a"), w("b")]))[0].text, /^No copied wallet has a stop/);
  assert.deepEqual(exitWarnings(copyPlan([w("a", {}, resolvedCopyExits({ ...s, copyStopLossPct: 40 }, undefined, undefined))])), []);
});

test("copyPlan: a time stop big copies do not get is warned about", () => {
  const p = copyPlan([w("a", {}, resolvedCopyExits({ ...s, copyBigCapMaxSec: 0 }, undefined, 30))]);
  assert.deepEqual([p.bare, p.bareBigCap], [[], ["a"]]);
  assert.equal(p.timeStop, "30s / none");
  assert.match(exitWarnings(p)[0].text, /no exit for copies over the time stop cap/);
  const both = exitWarnings(copyPlan([w("bare"), w("big", {}, resolvedCopyExits({ ...s, copyBigCapMaxSec: 0 }, undefined, 30))]));
  assert.deepEqual(both.map((x) => x.wallets), [["bare"], ["big"]], "each warning names only its own wallets");
});

test("copyPlan: counts and per-wallet gaps", () => {
  const p = copyPlan([w("a", { paused: "streak", maxGapPct: 25 }), w("d", { maxGapPct: 40 }), w("b", { copy: false }), w("c", { disabled: true })]);
  assert.deepEqual([p.copied, p.active, p.watching, p.paused], [2, 1, 1, 1]);
  assert.equal(p.gap, "≤ 25%, ≤ 40%");
});

test("deckBuying: a limit on everything stops copies", () => {
  const ok = { autoBuy: true, live: true, lossToday: 0, maxDailyLossSol: 5, sizeProblem: null, open: 0, maxOpen: 3, copyAdds: false };
  assert.deepEqual(deckBuying(ok), { head: null, copy: null, heldOnly: false, open: 0 });
  for (const [x, head] of [[{ autoBuy: false }, "Exits only"], [{ live: false }, "Quotes only"], [{ lossToday: 5 }, "Loss limit"]] as const) {
    const b = deckBuying({ ...ok, ...x });
    assert.deepEqual([b.head, b.copy], [head, head]);
  }
});

test("deckBuying: AUTO_BUY_SOL's size stops copies, and MAX_OPEN stops new coins only", () => {
  const ok = { autoBuy: true, live: true, lossToday: 0, maxDailyLossSol: 5, sizeProblem: null, open: 3, maxOpen: 3, copyAdds: false };
  const size = deckBuying({ ...ok, open: 0, sizeProblem: "too big" });
  assert.deepEqual([size.head, size.copy], ["Copy size error", "size error"]);
  const full = deckBuying(ok);
  assert.deepEqual([full.head, full.copy, full.heldOnly], ["Full", "full", true], "no adds on: nothing can buy");
  const adds = deckBuying({ ...ok, copyAdds: true });
  assert.deepEqual([adds.head, adds.copy], ["Full · adds only", null], "copy adds still go out");
});

test("formatUsd and capLimit", () => {
  assert.equal(formatUsd(22_000), "$22k");
  assert.equal(formatUsd(1_500), "$1.5k");
  assert.equal(formatUsd(1_500_000), "$1.5m");
  assert.equal(formatUsd(999_950), "$1.0m");
  assert.equal(capLimit(15_500), "$15.5k", "a limit is not rounded away");
  assert.equal(capLimit(22_000), "$22k");
  assert.equal(capLimit(999_950), "$1m");
});
