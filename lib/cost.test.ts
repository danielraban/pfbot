import assert from "node:assert/strict";
import test from "node:test";
import { avgEntrySol, buyFill, capSizedSol, stablesPaid, changePct, copyBuySol, copyTimeStopSec, exitReason, fillCapUsd, fillsSinceFlat, freeTrimDue, heldExits, heldFloorHit, peakLogDue, runnerStep, timeHoldDue, type TxView } from "./cost.ts";
import { graceStop, orderTriggered, redExitDue, sellFate, sellFill, sellRaw } from "./cost.ts";

const ME = "me";
const MINT = "mint";
const ATA = "ata";

function tx(meSol: [number, number], ataSol: [number, number], tok: [string | null, string]): TxView {
  return {
    keys: [ME, ATA, "curve"],
    pre: [meSol[0], ataSol[0], 0],
    post: [meSol[1], ataSol[1], 0],
    preTok: tok[0] == null ? [] : [{ owner: ME, mint: MINT, amount: tok[0], decimals: 6 }],
    postTok: [{ owner: ME, mint: MINT, amount: tok[1], decimals: 6 }],
  };
}

test("a first buy leaves the token-account rent out of the entry price", () => {
  // Paid 0.02 SOL + 0.001 tip + fees + 0.00203928 rent; got 700k tokens.
  const fill = buyFill(tx([1_000_000_000, 976_905_720], [0, 2_039_280], [null, "700000000000"]), ME, MINT, ATA);
  assert.deepEqual(fill, { lamports: 21_055_000, tokens: 700_000 });
});

test("a sell's fill adds back the fee and tip and nets out the token account's rent and old wSOL", () => {
  // Sold 700k tokens: the pool paid 1.3 SOL, the tx cost 0.000055 fee + 0.001 tip, closing the account refunded its rent.
  const sold = tx([1_000_000_000, 2_300_000_000 - 55_000 - 1_000_000 + 2_039_280], [2_039_280, 0], ["700000000000", "0"]);
  sold.preTok[0]!.index = 1;
  assert.deepEqual(sellFill(sold, ME, MINT, 55_000, 1_000_000), { lamports: 1_300_000_000, tokens: 700_000 });
  // Same sale, and it also unwrapped 0.5 SOL of wSOL the wallet already held (account 2 closed): still 1.3 SOL.
  const unwrapped = { ...sold, keys: [ME, ATA, "wsol"], pre: [sold.pre[0]!, 2_039_280, 502_039_280], post: [sold.post[0]! + 502_039_280, 0, 0], preTok: [...sold.preTok, { owner: ME, mint: "So11111111111111111111111111111111111111112", amount: "500000000", decimals: 9, index: 2 }] };
  assert.deepEqual(sellFill(unwrapped, ME, MINT, 55_000, 1_000_000), { lamports: 1_300_000_000, tokens: 700_000 });
  // A buy is not a sell.
  assert.equal(sellFill(tx([1_000_000_000, 976_905_720], [0, 2_039_280], [null, "700000000000"]), ME, MINT, 5_000, 0), null);
});

test("a sell, or tokens arriving with no SOL spent, is not a buy", () => {
  assert.equal(buyFill(tx([1_000_000_000, 1_019_000_000], [2_039_280, 2_039_280], ["700000000000", "0"]), ME, MINT, ATA), null);
  assert.equal(buyFill(tx([1_000_000_000, 1_000_000_000], [0, 0], ["0", "5000000"]), ME, MINT, ATA), null);
});

test("entry is averaged across buys, and the change follows market cap", () => {
  const entry = avgEntrySol([
    { lamports: 20_000_000, tokens: 700_000 },
    { lamports: 20_000_000, tokens: 300_000 },
  ]);
  assert.equal(entry, 0.04 / 1_000_000);
  // 0.04 SOL per 1M tokens is a 40 SOL cap;
  assert.equal(changePct(entry, 50)?.toFixed(1), "25.0");
  assert.equal(changePct(entry, 30)?.toFixed(1), "-25.0");
  assert.equal(changePct(null, 50), null);
  assert.equal(avgEntrySol([]), null);
});

test("graceStop: wider stop for the first seconds, then the normal one; never tighter", () => {
  assert.equal(graceStop(7.5, 5_000, 15, 25), 25);
  assert.equal(graceStop(7.5, 15_000, 15, 25), 7.5);
  assert.equal(graceStop(7.5, 5_000, 0, 25), 7.5); // off
  assert.equal(graceStop(30, 5_000, 15, 25), 30); // the rule's own stop is already wider
  assert.equal(graceStop(20, 4_000, 5, Infinity), Infinity); // a copy's grace: no stop at all
  assert.equal(graceStop(20, 5_000, 5, Infinity), 20);
});

test("exits: take profit, stop loss, no time stop", () => {
  const r = { takeProfitPct: 50, stopLossPct: 5, timeStopSec: 60, timeStopMinPct: 10, trailStartPct: 0, trailGivebackPct: 20 };
  assert.equal(exitReason(55, 5_000, r), "take profit");
  assert.equal(exitReason(-6, 5_000, r), "stop loss");
  assert.equal(exitReason(3, 30_000, r), null); // too early for the time stop
  assert.equal(exitReason(3, 61_000, r), null); // no time stop (removed 2026-11-18)
  assert.equal(exitReason(12, 61_000, r), null); // rising: let it run toward take profit
  assert.equal(exitReason(null, 61_000, r), null); // no trade since the buy: still held
  assert.equal(exitReason(null, 5_000, r), null);
  assert.equal(exitReason(3, 600_000, { ...r, timeStopSec: 0 }), null); // off
});

test("entry only counts buys since the wallet last sold out", () => {
  const cheap = { lamports: 10_000_000, tokens: 1_000_000 };
  const dear = { lamports: 30_000_000, tokens: 1_000_000 };
  // Newest first: re-buy at 3x, then a sell-all, then the first cheap buy.
  const rows = [
    { fill: dear, heldAfter: 1_000_000 },
    { fill: null, heldAfter: 0 },
    { fill: cheap, heldAfter: 1_000_000 },
  ];
  assert.deepEqual(fillsSinceFlat(rows), [dear]);
  assert.deepEqual(fillsSinceFlat([{ fill: dear, heldAfter: 2_000_000 }, { fill: null, heldAfter: 500_000 }, { fill: cheap, heldAfter: 1_000_000 }]), [dear, cheap]);
});

test("trailing take profit rides a runner and sells on the giveback from its peak", () => {
  const r = { takeProfitPct: 50, stopLossPct: 10, timeStopSec: 60, timeStopMinPct: 5, trailStartPct: 30, trailGivebackPct: 20 };
  assert.equal(exitReason(60, 5_000, r, 60), null); // fixed +50% is off while trailing
  assert.equal(exitReason(600, 5_000, r, 641), null); // MAGAGIRL: 7.41x peak, now 7.0x: within 20%
  assert.equal(exitReason(490, 5_000, r, 641), "trailing stop"); // 5.9x is under 7.41 * 0.8 = 5.93x
  assert.equal(exitReason(20, 90_000, r, 35), null); // armed: no time stop at +20% after 90s
  assert.equal(exitReason(7, 90_000, r, 35), "trailing stop"); // 1.07 <= 1.35 * 0.8
  assert.equal(exitReason(3, 90_000, r, 10), null); // never armed: no time stop either
  assert.equal(exitReason(-12, 5_000, r, 8), "stop loss");
});

test("a bot sell takes only the bot's own tokens, never the hand-bought rest", () => {
  // Wallet holds 300 (6 decimals): the bot bought 100, you bought 200 by hand.
  const balance = 300_000_000n;
  assert.equal(sellRaw(balance, 6, 1, 100), 100_000_000n); // full exit: the bot's 100 only
  assert.equal(sellRaw(balance, 6, 0.3, 100), 30_000_000n); // a 30% trim of the bot's share
  assert.equal(sellRaw(50_000_000n, 6, 1, 100), 50_000_000n); // never more than the wallet holds
  assert.equal(sellRaw(balance, 6, 1, 0), null); // owns none: sell nothing
  assert.equal(sellRaw(balance, 6, 1), balance); // untracked older buy: whole balance, as before
});

test("a pending sell is resold only once it failed or its blockhash ran out unseen", () => {
  assert.equal(sellFate({ err: null, confirmationStatus: "confirmed" }, false), "landed");
  assert.equal(sellFate({ err: null, confirmationStatus: "finalized" }, true), "landed");
  assert.equal(sellFate({ err: { InstructionError: [0, "x"] }, confirmationStatus: "confirmed" }, false), "dropped");
  assert.equal(sellFate({ err: null, confirmationStatus: "processed" }, true), "waiting");
  assert.equal(sellFate(null, false), "waiting");
  assert.equal(sellFate(null, true), "dropped");
});

test("runnerStep: trim at the time stop, never a second sell while trimming, stop loss always through", () => {
  const base = { share: 0.3, forced: false, walletLeft: false, runnerAgeMs: 0, maxMs: 600_000 };
  // Off, or no exit due: nothing.
  assert.deepEqual(runnerStep({ ...base, state: "none", share: 0, reason: "time stop" }), { act: "exit", reason: "time stop" });
  assert.deepEqual(runnerStep({ ...base, state: "none", reason: null }), { act: "none" });
  // Time stop or take profit: trim. A stop loss: sell it all.
  assert.deepEqual(runnerStep({ ...base, state: "none", reason: "time stop" }), { act: "trim" });
  assert.deepEqual(runnerStep({ ...base, state: "none", reason: "take profit" }), { act: "trim" });
  assert.deepEqual(runnerStep({ ...base, state: "none", reason: "stop loss" }), { act: "exit", reason: "stop loss" });
  // The wallet already sold: no runner, sell it all.
  assert.deepEqual(runnerStep({ ...base, state: "none", reason: "time stop", walletLeft: true }), { act: "exit", reason: "time stop" });
  // Trimming (HA479B): the wallet's time stop seen meanwhile must not sell the runner; a crash still does.
  assert.deepEqual(runnerStep({ ...base, state: "trimming", reason: "time stop" }), { act: "wait" });
  assert.deepEqual(runnerStep({ ...base, state: "trimming", reason: null }), { act: "wait" });
  assert.deepEqual(runnerStep({ ...base, state: "trimming", reason: "stop loss" }), { act: "exit", reason: "stop loss" });
  // On: its stop, the wallet's first sell, or the time cap.
  assert.deepEqual(runnerStep({ ...base, state: "on", reason: null }), { act: "none" });
  assert.deepEqual(runnerStep({ ...base, state: "on", reason: "stop loss" }), { act: "exit", reason: "stop loss" });
  assert.deepEqual(runnerStep({ ...base, state: "on", reason: null, walletLeft: true }), { act: "exit", reason: "copy exit" });
  assert.deepEqual(runnerStep({ ...base, state: "on", reason: null, runnerAgeMs: 600_000 }), { act: "none" });
  // Failed: the normal exit, never another trim.
  assert.deepEqual(runnerStep({ ...base, state: "failed", reason: "time stop" }), { act: "exit", reason: "time stop" });
});


test("held copy: running at the stop is held, then only the trail and stop loss sell it", () => {
  assert.equal(timeHoldDue(30, 30), true);
  assert.equal(timeHoldDue(29.9, 30), false);
  assert.equal(timeHoldDue(null, 30), false, "no price yet");
  assert.equal(timeHoldDue(80, 0), false, "off");
  const held = { takeProfitPct: Infinity, stopLossPct: 50, timeStopSec: 0, timeStopMinPct: 0, trailStartPct: 30, trailGivebackPct: 50 };
  assert.equal(exitReason(60, 600_000, held, 60), null, "no take profit at +60");
  assert.equal(exitReason(100, 600_000, held, 300), "trailing stop", "gave back half of 4x");
  assert.equal(exitReason(-10, 600_000, held, 5), null, "a hand hold under the trail start waits");
  assert.equal(exitReason(-50, 600_000, held, 5), "stop loss");
  assert.equal(heldFloorHit(0, 35, 30), true, "back at entry after the trail start");
  assert.equal(heldFloorHit(1, 35, 30), false);
  assert.equal(heldFloorHit(-10, 5, 30), false, "a hand hold that never reached the start waits for the stop loss");
  assert.equal(heldFloorHit(null, 35, 30), false);
  assert.equal(heldFloorHit(0, 0, 0), false, "no trail, no entry floor");
  const hs = { copyHoldPct: 30, copyHoldGivebackPct: 50, copyFreeAtPct: 20, copyTrail: true, copyTakeProfitPct: 0 };
  assert.deepEqual(heldExits(hs, true), { takeProfitPct: Infinity, trailStartPct: 20, trailGivebackPct: 50, timeStopSec: 0 }, "freed: armed from the free trim");
  assert.equal(heldExits({ ...hs, copyTrail: false }, true).trailStartPct, 0, "copy trail off: no held trail");
  assert.equal(heldExits({ ...hs, copyTrail: false, copyTakeProfitPct: 150 }, false).takeProfitPct, 150, "trail off keeps the copy take profit");
  assert.deepEqual(heldExits({ ...hs, copyTrail: false, copyTakeProfitPct: 150 }, true), { takeProfitPct: Infinity, trailStartPct: 0, timeStopSec: 0, floorPct: 20 }, "trail off, freed: no take profit, sold back at entry");
  assert.equal(heldFloorHit(0, 120, 20), true, "the freed half back at entry");
  assert.equal(heldExits({ ...hs, copyTrail: false, copyFreeAtPct: 0 }, true).takeProfitPct, Infinity, "free trim off: as before");
  assert.equal(heldExits({ ...hs, copyTrail: false }, false, 20).trailStartPct, 30, "a wallet's own trail still holds on a trail");
  assert.equal(heldExits(hs, false, 0).trailStartPct, 0, "a wallet trail of 0 turns it off");
  assert.equal(peakLogDue(120, 100), true, "2.2x is 10% over 2x");
  assert.equal(peakLogDue(119, 100), false);
  assert.equal(peakLogDue(null, 100), false);
});

test("copy time stop: the wallet's under the cap or unknown, the big-cap hold at or over it", () => {
  assert.equal(copyTimeStopSec(5_000, 10, 15_000, 600), 10);
  assert.equal(copyTimeStopSec(null, 10, 15_000, 600), 10, "cap unknown: as before");
  assert.equal(copyTimeStopSec(15_000, 10, 15_000, 600), 600);
  assert.equal(copyTimeStopSec(40_000, undefined, 15_000, 600), undefined, "a wallet with no time stop (trail rider) keeps none");
  assert.equal(copyTimeStopSec(40_000, 10, 15_000, 0), undefined, "big-cap max hold off: no time stop");
  assert.equal(copyTimeStopSec(40_000, 10, 0, 600), 10, "cap rule off: every copy gets the wallet's");
  assert.equal(copyTimeStopSec(5_000, undefined, 15_000, 600), undefined);
});

test("fill cap: the wallet's cap plus our gap picks the big-cap hold; a bad gap keeps the wallet's", () => {
  const cap = fillCapUsd(14_046, 21.65);
  assert.ok(Math.abs(cap - 17_087) < 1);
  assert.equal(copyTimeStopSec(cap, 15, 15_000, 600), 600);
  assert.equal(fillCapUsd(14_046, Number.NaN), 14_046);
  assert.equal(fillCapUsd(14_046, Number.POSITIVE_INFINITY), 14_046);
});

test("copyBuySol: a share of the wallet's buy, capped; off or unknown falls back to AUTO_BUY_SOL", () => {
  assert.equal(copyBuySol(3, 40, 2), "1.200");
  assert.equal(copyBuySol(10, 40, 2), "2.000");
  assert.equal(copyBuySol(3, 0, 2), undefined);
  assert.equal(copyBuySol(null, 40, 2), undefined);
  assert.equal(copyBuySol(0, 40, 2), undefined);
  assert.equal(copyBuySol(0.04, 1, 2), "0.001");
  assert.equal(copyBuySol(10, 40, 0.0505), "0.050");
});

test("copyBuySol: COPY_BIG_BUY_SOL caps the % share; with the % off, buys at COPY_BIG_BUY_AT_SOL+ get it", () => {
  const big = { atSol: 8, sol: 3 };
  assert.equal(copyBuySol(8, 0, 5, big), "3.000");
  assert.equal(copyBuySol(25, 40, 5, big), "3.000", "the big size caps the % share");
  assert.equal(copyBuySol(10, 10, 5, big), "1.000", "a % share under the big size stays");
  assert.equal(copyBuySol(7.9, 0, 5, big), undefined, "exactly the setting");
  assert.equal(copyBuySol(7.9, 40, 5, big), "3.000", "capped below the threshold too: never more than a bigger buy's");
  assert.equal(copyBuySol(5, 40, 5, big), "2.000");
  assert.equal(copyBuySol(7.5, 0, 5, big), undefined);
  assert.equal(copyBuySol(9, 0, 5, { atSol: 8, sol: 0.0004 }), "0.001", "never a zero-SOL buy");
  assert.equal(copyBuySol(3, 40, 5, big), "1.200");
  assert.equal(copyBuySol(null, 0, 5, big), undefined);
  assert.equal(copyBuySol(9, 0, 2, big), "2.000");
  assert.equal(copyBuySol(9, 0, 5, { atSol: 0, sol: 3 }), undefined);
  assert.equal(copyBuySol(9, 0, 5, { atSol: 8, sol: 0 }), undefined);
});

test("freeTrimDue: once, at the gain, only when on", () => {
  assert.equal(freeTrimDue(99, 100, false), false);
  assert.equal(freeTrimDue(100, 100, false), true);
  assert.equal(freeTrimDue(150, 100, true), false);
  assert.equal(freeTrimDue(150, 0, false), false);
  assert.equal(freeTrimDue(null, 100, false), false);
});

test("a pump.fun USDC buy (gas sponsored, SOL up) is a buy, priced into SOL at today's SOL price", () => {
  const usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const view: TxView = {
    keys: [ME, ATA],
    pre: [1_000_000_000, 2_039_280],
    post: [1_001_488_440, 2_039_280],
    preTok: [{ owner: ME, mint: usdc, amount: "571052942", decimals: 6 }, { owner: ME, mint: MINT, amount: "0", decimals: 6 }],
    postTok: [{ owner: ME, mint: usdc, amount: "568922498", decimals: 6 }, { owner: ME, mint: MINT, amount: "16720098130", decimals: 6 }],
  };
  const fill = buyFill(view, ME, MINT, ATA);
  assert.equal(fill?.lamports, 0);
  assert.equal(fill?.usd?.toFixed(6), "2.130444");
  // $2.130444 at $100/SOL over 16720.09813 tokens.
  assert.equal(avgEntrySol([fill!], 100)?.toPrecision(6), (0.02130444 / 16720.09813).toPrecision(6));
  assert.equal(avgEntrySol([fill!], 0), null);
});

test("dust in a stablecoin beside an airdrop is not a buy; a stable swap prices the stable bought, not by its own delta", () => {
  const usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const usdt = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
  const dust: TxView = {
    keys: [ME, ATA],
    pre: [1_000_000_000, 0],
    post: [1_000_000_000, 0],
    preTok: [{ owner: ME, mint: usdc, amount: "5000000", decimals: 6 }],
    postTok: [{ owner: ME, mint: usdc, amount: "4999000", decimals: 6 }, { owner: ME, mint: MINT, amount: "5000000", decimals: 6 }],
  };
  assert.equal(buyFill(dust, ME, MINT, ATA), null);
  const swap: TxView = {
    keys: [ME, ATA],
    pre: [1_000_000_000, 0],
    post: [1_000_000_000, 0],
    preTok: [{ owner: ME, mint: usdc, amount: "100000000", decimals: 6 }],
    postTok: [{ owner: ME, mint: usdc, amount: "0", decimals: 6 }, { owner: ME, mint: usdt, amount: "99900000", decimals: 6 }],
  };
  assert.equal(buyFill(swap, ME, usdt, ATA)?.usd?.toFixed(2), "100.00");
  assert.equal(stablesPaid(swap, ME, usdt).toFixed(2), "100.00");
});

test("a bridged buy's root-token dust is not counted as paid for the coin", () => {
  // 0.75 SOL bought 54.714 GTA6 on Jupiter (pool "jup" paid it out); 49.823 went into the coin, 4.355 stayed with us.
  const view: TxView = {
    keys: [ME, ATA, "jup", "pool"],
    pre: [1_000_000_000, 0, 0, 0],
    post: [250_000_000, 0, 0, 0],
    preTok: [
      { owner: "jupOwner", mint: "GTA6", amount: "100000000", decimals: 6, index: 2 },
      { owner: "poolOwner", mint: MINT, amount: "100000000000", decimals: 6, index: 3 },
      { owner: "poolOwner", mint: "GTA6", amount: "1000000000", decimals: 6, index: 5 },
    ],
    postTok: [
      { owner: "jupOwner", mint: "GTA6", amount: "45286000", decimals: 6, index: 2 },
      { owner: "poolOwner", mint: MINT, amount: "33174126", decimals: 6, index: 3 },
      { owner: ME, mint: MINT, amount: "66825874", decimals: 6, index: 1 },
      { owner: ME, mint: "GTA6", amount: "4355000", decimals: 6, index: 4 },
      { owner: "poolOwner", mint: "GTA6", amount: "1049823000", decimals: 6, index: 5 },
    ],
  };
  const fill = buyFill(view, ME, MINT, ATA)!;
  assert.equal(Math.round(fill.lamports), Math.round(750_000_000 * (1 - 4.355 / 54.714)));
  // Half the root kept is not slippage dust (a payout, a transfer): the full SOL stays the cost.
  const odd = structuredClone(view);
  odd.postTok.find((b) => b.owner === ME && b.mint === "GTA6")!.amount = "30000000";
  assert.equal(buyFill(odd, ME, MINT, ATA)!.lamports, 750_000_000);
});

test("capSizedSol: low caps buy COPY_LOW_CAP_SOL, the line or over and unknown caps buy the share, adds follow the entry", () => {
  const z = { downAtUsd: 25_000, downPct: 50, lowAtUsd: 10_000, lowSol: 0.33 };
  const pump = { capUnknowable: false, solPriced: true };
  const sol = (base: number, cap: number, o: Parameters<typeof capSizedSol>[3] = pump, zz = z) => capSizedSol(base, cap, zz, o).sol;
  assert.equal(sol(2, 5_000), 0.33);
  assert.equal(sol(2, 9_999), 0.33);
  assert.equal(sol(2, 10_000), 2);
  assert.equal(sol(2, 24_999), 2);
  assert.equal(sol(2, 25_000), 1);
  assert.equal(sol(3, 80_000, pump, { ...z, downPct: 40 }), 1.2);
  assert.equal(sol(2.002, 80_000), 1.001, "exact in micro-SOL");
  assert.equal(sol(0.3, 80_000, pump, { ...z, downPct: 9 }), 0.027);
  assert.equal(sol(0.001, 80_000, pump, { ...z, downPct: 10 }), 0.001, "floor never above the size");
  // Unknown cap: cut, never sized as low; a pump cap 0 waits for a SOL price; off-pump is unknown either way.
  assert.equal(sol(2, 0), 1);
  assert.equal(sol(2, 0, { capUnknowable: false, solPriced: false }), 2);
  assert.equal(sol(2, 0, { capUnknowable: true, solPriced: false }), 1);
  // Off.
  assert.equal(sol(2, 80_000, pump, { ...z, downAtUsd: 0 }), 2);
  assert.equal(sol(2, 80_000, pump, { ...z, downPct: 100 }), 2);
  assert.equal(sol(2, 5_000, pump, { ...z, lowSol: 0 }), 2);
  // Adds scale by the entry's ratio, whatever the cap now.
  assert.equal(sol(2, 5_000, { ...pump, add: true, entry: { ratio: 0.5, by: "down" } }), 1);
  assert.equal(sol(1.5, 80_000, { ...pump, add: true }), 1.5);
  assert.equal(capSizedSol(2, 5_000, z, pump).why, "COPY_LOW_CAP, cap $5,000");
  assert.equal(capSizedSol(0.05, 5_000, z, pump).rule, "low", "under the ceiling: not cut, still a low-cap entry");
  assert.equal(capSizedSol(0.05, 5_000, z, pump).by, undefined);
  // Low cap is a ceiling: a smaller size keeps its size; an off-pump or other-quote cap is never low.
  assert.equal(sol(0.05, 5_000), 0.05);
  assert.equal(sol(2, 5_000, { capUnknowable: true, solPriced: true }), 2);
  // Low never wins at or over the cut line; a tiny low size floors to 0.001.
  assert.equal(sol(1, 80_000, { ...pump, add: true, entry: { ratio: 8, by: "low" } }), 0.33, "low entry: its add capped at COPY_LOW_CAP_SOL");
  assert.equal(sol(0.2, 80_000, { ...pump, add: true, entry: { ratio: 0.1, by: "low" } }), 0.2, "under the ceiling: kept");
  assert.equal(sol(2, 80_000, { ...pump, add: true, entry: { ratio: 0.165, by: "low" } }, { ...z, lowSol: 0 }), 2, "its own rule off");
  assert.equal(sol(3, 80_000, pump, { ...z, downPct: 80 }), 2.4);
  assert.equal(sol(2, 27_000, pump, { ...z, lowAtUsd: 30_000 }), 1);
  assert.equal(sol(2, 5_000, pump, { ...z, lowSol: 0.0004 }), 0.001);
  // Both rules off: adds keep their size whatever the stored ratio.
  assert.equal(sol(2, 80_000, { ...pump, add: true, entry: { ratio: 0.5, by: "down" } }, { ...z, downAtUsd: 0, lowSol: 0 }), 2);
  assert.equal(capSizedSol(Number.NaN, 80_000, z, pump).why, undefined);
});

test("orderTriggered: take profit at or over tpPct, stop at or under -slPct, a null side never fires", () => {
  const o = { entry: 30 / 1e9, tpPct: 100, slPct: 50 }; // entry cap 30 SOL
  assert.equal(orderTriggered(o, 45), null);
  assert.equal(orderTriggered(o, 60), "tp");
  assert.equal(orderTriggered(o, 15), "sl");
  assert.equal(orderTriggered({ ...o, tpPct: null }, 600), null);
  assert.equal(orderTriggered({ ...o, slPct: null }, 1), null);
  assert.equal(orderTriggered(o, 0), null);
});

test("redExitDue: sell on the wallet's sell only when the copy is red and the wallet is listed", () => {
  const W = "6WVwxrqFtVC1LGoutVgcZa6r5yCe27dhwC94AdUGYJxV";
  assert.equal(redExitDue([W], W, -12), true);
  assert.equal(redExitDue([W], W, 40), false); // green: its own exits
  assert.equal(redExitDue([W], W, null), false); // no price: hold
  assert.equal(redExitDue([], W, -12), false); // off
  assert.equal(redExitDue(["other"], W, -12), false);
  assert.equal(redExitDue(["all"], W, -0.1), true);
});

test("a transfer in names its sender; a buy or an airdrop to nobody we know is not mistaken for one", async () => {
  const { transferIn } = await import("./cost.ts");
  const sent: TxView = {
    keys: ["main", "mainAta", ME, ATA],
    pre: [1e9, 2e6, 1e9, 0],
    post: [1e9 - 5000, 2e6, 1e9, 2e6],
    preTok: [{ owner: "main", mint: MINT, amount: "500000000", decimals: 6, index: 1 }],
    postTok: [
      { owner: "main", mint: MINT, amount: "0", decimals: 6, index: 1 },
      { owner: ME, mint: MINT, amount: "500000000", decimals: 6, index: 3 },
    ],
  };
  assert.deepEqual(transferIn(sent, ME, MINT), { owner: "main", account: "mainAta", tokens: 500 });
  // The sender's own view: its tokens went down, so nothing came in.
  assert.equal(transferIn(sent, "main", MINT), null);
  // Its account closed by the send (no post row): still the sender.
  assert.deepEqual(transferIn({ ...sent, postTok: [sent.postTok[1]!] }, ME, MINT), { owner: "main", account: "mainAta", tokens: 500 });
  const two: TxView = {
    ...sent,
    keys: [...sent.keys, "pool", "poolAta"],
    pre: [...sent.pre, 0, 0],
    post: [...sent.post, 0, 0],
    preTok: [...sent.preTok, { owner: "pool", mint: MINT, amount: "100000000", decimals: 6, index: 5 }],
    postTok: [...sent.postTok, { owner: "pool", mint: MINT, amount: "0", decimals: 6, index: 5 }],
  };
  assert.equal(transferIn(two, ME, MINT), null);
});
