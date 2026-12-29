import assert from "node:assert/strict";
import test from "node:test";
import { type Activity, activityRows, type CheckState, checkVerdict, latestCoins } from "./copy-check.ts";

const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const row = (mint: string, t: number, side: "buy" | "sell", open: 0 | 1, extra: Partial<Activity> = {}): Activity => ({
  timestamp: t,
  event_type: side,
  token: { address: mint, symbol: mint.toUpperCase(), total_supply: "1000000000" },
  quote_amount: "0.5",
  quote_address: SOL,
  price_usd: "0.00002",
  is_open_or_close: open,
  ...extra,
});

test("activity rows: under data or not, bad rows dropped", () => {
  const r = row("a", 1, "buy", 1);
  assert.equal(activityRows({ activities: [r, { foo: 1 }] }).length, 1);
  assert.equal(activityRows({ data: { activities: [r] } }).length, 1);
  assert.deepEqual(activityRows(null), []);
});

test("latest coins: newest opening buys only, 5 at most", () => {
  const rows = [
    ...["a", "b", "c", "d", "e", "f"].map((m, i) => row(m, 100 + i, "buy", 1)),
    row("g", 200, "buy", 0), // an add only: its opening buy is older than the page
    row(USDC, 300, "buy", 0, { quote_address: "x" }), // a leg of a routed trade
  ];
  const coins = latestCoins(rows);
  assert.deepEqual(coins.map((c) => c.mint), ["f", "e", "d", "c", "b"]);
  assert.equal(coins[0]!.at, 105_000);
  assert.equal(coins[0]!.sol, 0.5);
  assert.equal(coins[0]!.capUsd, 20_000);
  assert.deepEqual(latestCoins(rows, 5, new Set(["f"])).map((c) => c.mint)[0], "e");
});

test("latest coins: sold out, buy back, adds and other quotes", () => {
  const coins = latestCoins([
    row("x", 10, "buy", 1),
    row("x", 20, "sell", 1),
    row("x", 80, "buy", 1), // buys back 60 s after closing
    row("x", 90, "buy", 0),
    row("y", 50, "buy", 1, { quote_address: USDC, quote_amount: "12" }),
    row("y", 60, "sell", 0),
    row("z", 40, "buy", 1, { price_usd: "" }),
    row("z", 70, "sell", 1),
  ]);
  const by = Object.fromEntries(coins.map((c) => [c.mint, c]));
  assert.equal(by.x!.at, 80_000);
  assert.equal(by.x!.soldBeforeAt, 20_000);
  assert.equal(by.x!.soldOut, false);
  assert.equal(by.y!.sol, null);
  assert.equal(by.y!.soldOut, false, "a part sell is not a sell-out");
  assert.equal(by.z!.soldOut, true);
  assert.equal(by.z!.capUsd, null);
});

const ok: CheckState = { taken: false, handTraded: false, blocked: null, noRoute: false, wave: null, minSol: 0, minCapUsd: 10_000, maxCapUsd: 0, reentryMin: 5, capNowUsd: 15_000 };
const coin = { mint: "m", symbol: "M", at: 600_000, sol: 0.5, capUsd: 12_000, soldOut: false, soldBeforeAt: null };

test("verdict: passes with nothing against it, age and move not judged", () => {
  assert.deepEqual(checkVerdict(coin, ok), []);
  assert.deepEqual(checkVerdict({ ...coin, at: 1 }, { ...ok, capNowUsd: 90_000 }), []);
});

test("verdict: each live copy gate says why", () => {
  const one = (c: typeof coin, s: Partial<CheckState>, re: RegExp) => {
    const why = checkVerdict(c, { ...ok, ...s });
    assert.equal(why.length, 1, why.join("; "));
    assert.match(why[0]!, re);
  };
  one(coin, { taken: true }, /already bought/);
  one(coin, { handTraded: true }, /by hand/);
  one({ ...coin, soldOut: true }, {}, /sold out/);
  one({ ...coin, soldBeforeAt: 480_000 }, {}, /buy back 2 min after it sold \(COPY_REENTRY_MIN 5\)/);
  assert.deepEqual(checkVerdict({ ...coin, soldBeforeAt: 1 }, ok), [], "a buy back past the window is a first buy");
  one(coin, { minSol: 1 }, /paid 0\.500 SOL \(copies only buys of 1\+ SOL\)/);
  assert.deepEqual(checkVerdict({ ...coin, sol: null }, { ...ok, minSol: 1 }), [], "paid in another coin: no min buy");
  one(coin, { capNowUsd: 6_100 }, /cap \$6\.1k now \(copies only \$10\.0k\+\)/);
  one(coin, { maxCapUsd: 12_000 }, /under \$12\.0k/);
  one(coin, { capNowUsd: null }, /cap unknown/);
  assert.deepEqual(checkVerdict(coin, { ...ok, capNowUsd: null, minCapUsd: 0 }), [], "no cap limit: unknown cap is fine");
  one(coin, { noRoute: true }, /no route/);
  one(coin, { wave: "clone wave: 3 coins named M" }, /clone wave/);
  one(coin, { blocked: "auto: MAX_OPEN 3 reached" }, /^MAX_OPEN 3 reached$/);
});
