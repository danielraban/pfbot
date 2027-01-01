import assert from "node:assert/strict";
import test from "node:test";
import { capSupply, coinUrl, mintIn, parseUsdAmount, pumpCoinIn, valueAtCap, walletUrl } from "./format.ts";

test("parseUsdAmount: plain, comma, $ and k/m/b amounts; anything else is null", () => {
  assert.equal(parseUsdAmount("100k"), 100_000);
  assert.equal(parseUsdAmount(" $1.5M "), 1_500_000);
  assert.equal(parseUsdAmount("250,000"), 250_000);
  assert.equal(parseUsdAmount("$1,250,000.50"), 1_250_000.5);
  assert.equal(parseUsdAmount("2b"), 2_000_000_000);
  for (const bad of ["", "k", ".", "0", "0k", "-5k", "100kk", "1e5", "abc", "1,5m", "2,5k", "1,00", "1,0000", ",500", "1,250m", "0,500m", "0,500", "250,000k"]) assert.equal(parseUsdAmount(bad), null, bad);
});

test("capSupply: a pump curve counts 1B after burns; mayhem and other launchpads count the real supply", () => {
  assert.equal(capSupply(0.7e9, { mayhem: false }), 1e9);
  assert.equal(capSupply(2e9, { mayhem: true }), 2e9);
  assert.equal(capSupply(0.1e9, null), 0.1e9);
});

test("valueAtCap: share of the supply times the cap; P/L only with a cost", () => {
  assert.deepEqual(valueAtCap(2_000_000, 100_000, 50, 1e9), { usd: 200, pnl: 150, multiple: 4 });
  assert.deepEqual(valueAtCap(2_000_000, 10_000, 50, 1e9), { usd: 20, pnl: -30, multiple: 0.4 });
  assert.deepEqual(valueAtCap(2_000_000, 100_000, null, 1e9), { usd: 200, pnl: null, multiple: null });
  // A 2B mayhem supply halves the worth.
  assert.equal(valueAtCap(2_000_000, 100_000, null, 2e9).usd, 100);
});

test("links: coins and wallets on pump.fun, other launchpads' coins on Dexscreener", () => {
  assert.equal(coinUrl("abc"), "https://pump.fun/coin/abc");
  assert.equal(coinUrl("abc", false), "https://dexscreener.com/solana/abc");
  assert.equal(walletUrl("W"), "https://pump.fun/profile/W?tab=activity");
});

test("mintIn and pumpCoinIn: whole mints only, pump.fun coin links only", () => {
  const m = "7Uyko7dmpxh95vVqeoXeGjasVRXV31JEAqcN2jEkpump";
  assert.equal(mintIn(`https://swap.pump.fun/?output=${m}`), m);
  assert.equal(mintIn("no mint here"), undefined);
  assert.equal(mintIn(`https://solscan.io/tx/${"5".repeat(88)}`), undefined);
  assert.equal(pumpCoinIn(`https://pump.fun/coin/${m}`), m);
  assert.equal(pumpCoinIn(`pump.fun/advanced/coin/${m}`), m);
  assert.equal(pumpCoinIn(`https://pump.fun/${m}`), m);
  assert.equal(pumpCoinIn(walletUrl(m)), undefined);
  assert.equal(pumpCoinIn(`https://dexscreener.com/solana/${m}`), undefined);
});
