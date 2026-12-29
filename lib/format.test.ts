import assert from "node:assert/strict";
import test from "node:test";
import { coinUrl, mintIn, pumpCoinIn, walletUrl } from "./format.ts";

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
