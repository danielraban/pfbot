import assert from "node:assert/strict";
import test from "node:test";
import { balanceBuys, balanceTraded, isTradeTx, logDeltas, swapsOffCurve, venueOf } from "./copy-logs.ts";
import { readFileSync } from "node:fs";

// A real pump curve sell (tx 35Xq9fE6...L89on): its TradeEvent log line, then a non-trade event line.
const LOGS = [
  "Program log: Instruction: Sell",
  "Program data: vdt/007mYe54CxG5sSn+v4OcYTnkLgO1si3QOdEwQpjTguA1llwyP/1kkAEAAAAAC230hsIEAAAAootf0mq0eaapzGy/awsj62GIWjceASCsqRO+7z0Tini99dFqAAAAAOIvlOYAAAAAfeF6Z5ywAwBM3G4EAAAAAH1JaBsLsgIA6JMUH7GOnxV02BDheOGeMGBOMXWqLkoy38hgByfRBwkAAAAAAAAAAAAAAAAAAAAAdM0bjnXCc1VzV0T4gfso56MxmvQmxbYzEJRm2ciuABwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAAAHNlbGwBAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD9ZJABAAAAAOIvlOYAAAAATNxuBAAAAAAAAAAAAAAAAAAAAAAAAAAA9hEEAAAAAAA=",
  "Program data: MUh7LW5AsIUBootf0mq0eaapzGy/awsj62GIWjceASCsqRO+7z0Tinh4CxG5sSn+v4OcYTnkLgO1si3QOdEwQpjTguA1llwyP/1kkAEAAAAAC230hsIEAADwG0K9sTgAAG5GQTVBmgMA2OJh3f///////////////5I5hW898//////////////iL5TmAAAAAH3hemecsAMAqiqUD54UAAAAAAAAAAAAAL310WoAAAAAYEbTagAAAABM3G4EAAAAAH1JaBsLsgIACgAAAOAc/WSQAQAAAADwG0K9sTgAANjiYd3////////////////iL5TmAAAAAKoqlA+eFAAAAAAAAAAAAABM3G4EAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
];
const SELLER = "BwWK17cbHxwWBKZkUYvzxLcNQ1YVyaFezduWbtm2de6s";

test("a curve sell by the copied wallet decodes from the logs as a negative token change", () => {
  const { deltas, at } = logDeltas(LOGS, SELLER);
  assert.equal(deltas.size, 1);
  assert.equal(deltas.get("95biNxQ17MVd8emSNj22LTiSB5y5uHi9EpSeczezpump"), -5233534332171);
  assert.ok(at > Date.UTC(2025, 0, 1));
  // A sell: SOL came in, so the wallet's price is that SOL over those tokens.
  assert.ok((logDeltas(LOGS, SELLER).sol.get("95biNxQ17MVd8emSNj22LTiSB5y5uHi9EpSeczezpump") ?? 0) < 0);
});

test("another wallet's trade, or no trade event, gives nothing", () => {
  assert.equal(logDeltas(LOGS, "11111111111111111111111111111111").deltas.size, 0);
  assert.equal(logDeltas(["Program log: Instruction: Buy"], SELLER).deltas.size, 0);
});

// A real PumpSwap sell (pool DpTt69N9..., coin 4vRRbUAt...pump): its SellEvent log line.
const AMM_SELL_LOG =
  "Program data: Pi83CqUD3Co+DtJqAAAAAIRprwIAAAAA1AMEAAAAAAB/0pUGAAAAAAAAAAAAAAAA/I+Zpm8xAABGpSF8RwAAAOsaBAAAAAAAFAAAAAAAAAAbAgAAAAAAAAUAAAAAAAAAhwAAAAAAAADQGAQAAAAAAGcQBAAAAAAAvnTvdrJ0FQeqopxGKX5qJzSXpisSOHeoKkCIWIsIYZeHTdojOFrAolKE6WX4cXEq1oIWHo8ALa/yOmHDd60TlLHVtQYiAUxXcUeufuOAchTaSCc1oUmZX6Z24Oevev5QeXYVp6CjZVBEWsKPZctewFqadT0MOBAY/l8E81kdsDxKwvjQ3Vy8l+MonBl8tQYqVPPZVrnOblEV+WVnqlyz5nfZFZVfiIBzHOtKdaDMlsF0+kCVxOHZlnrPxChFrmeuy/Kzymon2Dvf5FkYAXPkC4E0ctFhgOvgpJSGZjCR+plLAAAAAAAAAOIHAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIgTAAAAAAAAQwAAAAAAAAAv3OsXBAAAAAAAAAAAAAAAAXLirlpZiQMAAAAAAAAAAAAAAAAAAAAAAGrFMAAAAAAA";

test("a PumpSwap sell decodes from the logs as a negative change on its pool", () => {
  const { deltas, pools } = logDeltas(["Program log: Instruction: Sell", AMM_SELL_LOG], "A7AtjeshjTqmYJkpisga9XpWcCCKB7VAR1dBE7Pq5c2F");
  assert.equal(deltas.size, 0);
  assert.equal(pools.get("DpTt69N9jhMEYPdYbB6a2Xbgr9SFcbJD2UvDdt2Sx6ni"), -45050244);
  assert.ok((logDeltas([AMM_SELL_LOG], "A7AtjeshjTqmYJkpisga9XpWcCCKB7VAR1dBE7Pq5c2F").poolSol.get("DpTt69N9jhMEYPdYbB6a2Xbgr9SFcbJD2UvDdt2Sx6ni") ?? 0) < 0);
  assert.equal(logDeltas([AMM_SELL_LOG], "11111111111111111111111111111111").pools.size, 0);
});

test("the curve's price after the copied trade comes from its buys only, never a sell's", () => {
  const mint = "95biNxQ17MVd8emSNj22LTiSB5y5uHi9EpSeczezpump";
  const d = logDeltas(LOGS, SELLER);
  // A sell, a buy then a partial sell in one tx would otherwise set the price after the sell: too low for the copy cap.
  assert.ok(d.deltas.get(mint)! < 0);
  assert.equal(d.post.has(mint), false);
  assert.equal(logDeltas(LOGS, "11111111111111111111111111111111").post.size, 0);
});

const PAIRED_BUY = 'Program data: vdt/007mYe6NVSPpc0SG+a6/MGzWYwg5Hw2ko+NzHGonG3G9QdCybwAAAAAAAAAA4dZJ33ZQAAABPPZSbNskHj45G3s8XmWGAO8SPAH48yzPwXv1Y+uToqV55t9qAAAAAAAAAAAAAAAAHzmOaGx/AwAAAAAAAAAAAB+hexzbgAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABfAAAAAAAAAD5KAAAAAAAAlAy4mM/zLJrEKzKOVGW5qC1mAzOebmnLqsTXy3TPaL4eAAAAAAAAAHIXAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEgAAAGJ1eV9leGFjdF9xdW90ZV9pbgAAAAAAAAAAAAAAAAAAAAAAiBMAAAAAAAAfJQAAAAAAAAAAAAAGgJ7cv3QlqzNYXckcvuzhehb+FLCqPbXi4XlUIe+FgMyGHgAAAAAAZDtyAQAAAAD6hh4AAAAAAB4AAAAAAAAAchcAAAAAAAByFwAAAAAAAAAAAAAAAAAA';

test("a buy on a curve priced in another coin: tokens counted, SOL paid left unknown (not 0)", () => {
  const d = logDeltas([PAIRED_BUY], "56yJzjxj7CU68wfLNtgUfPsuerhUBfVS9XB9a639Qw9e");
  assert.equal(d.deltas.get("AWhnTyUHNCqgZrYWVaEnHugNXCpJ6UkrMozUYQzDpump"), 88471482521313);
  assert.equal(d.sol.has("AWhnTyUHNCqgZrYWVaEnHugNXCpJ6UkrMozUYQzDpump"), false); // not "paid 0 SOL"
  assert.equal(d.post.size, 0);
});

test("isTradeTx: a terminal router's swap counts", () => {
  assert.equal(isTradeTx(["Program term9YPb9mzAsABaqN71A4xdbxHmpBNZavpBiQKZzN3 invoke [1]"]), true);
  assert.equal(isTradeTx(["Program 11111111111111111111111111111111 invoke [1]"]), false);
});

test("venueOf: top-level programs, named where known, plumbing left out", () => {
  const logs = [
    "Program ComputeBudget111111111111111111111111111111 invoke [1]",
    "Program term9YPb9mzAsABaqN71A4xdbxHmpBNZavpBiQKZzN3 invoke [1]",
    "Program 6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P invoke [2]",
    "Program JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4 invoke [1]",
  ];
  assert.equal(venueOf(logs), "term9YPb,jupiter");
  assert.equal(venueOf([]), "?");
});

test("balanceBuys: a coin up while SOL went out is a buy; a transfer in is not", () => {
  const W = "Wallet1111111111111111111111111111111111111";
  const COIN = "Coin11111111111111111111111111111111111pump";
  const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const notCoins = new Set(["So11111111111111111111111111111111111111112", USDC]);
  const row = (mint: string, amount: string) => ({ owner: W, mint, uiTokenAmount: { amount } });
  const tx = (payer: string, lamportsOut: number, pre: ReturnType<typeof row>[], post: ReturnType<typeof row>[]) => ({
    transaction: { message: { accountKeys: [{ pubkey: payer, signer: true }, { pubkey: W, signer: true }] } },
    meta: { fee: 5000, preBalances: [10e9, 10e9], postBalances: [10e9 - (payer === W ? 0 : 5000), 10e9 - lamportsOut], preTokenBalances: pre, postTokenBalances: post },
  });
  // Bought 1M tokens for 0.5 SOL (W not the fee payer).
  assert.deepEqual(balanceBuys(tx("Payer11111111111111111111111111111111111111", 0.5e9, [], [row(COIN, "1000000")]), W, notCoins), [COIN]);
  // Tokens arrived, W paid only its token account's rent: a transfer in, not a buy.
  assert.deepEqual(balanceBuys(tx("Payer11111111111111111111111111111111111111", 2_039_280, [], [row(COIN, "1000000")]), W, notCoins), []);
  // Paid in USDC, no SOL moved: a buy.
  assert.deepEqual(balanceBuys(tx("Payer11111111111111111111111111111111111111", 0, [row(USDC, "5000000")], [row(USDC, "0"), row(COIN, "1000000")]), W, notCoins), [COIN]);
  // Only USDC went up (a sell for USDC): no coin bought.
  assert.deepEqual(balanceBuys(tx("Payer11111111111111111111111111111111111111", 0, [row(COIN, "1000000")], [row(USDC, "5000000")]), W, notCoins), []);
  // No meta: nothing.
  assert.deepEqual(balanceBuys({ transaction: { message: { accountKeys: [] } }, meta: null }, W, notCoins), []);
});

test("balanceTraded: a sell on any venue passes the stream filter; an NFT is never a coin", () => {
  const W = "Wallet1111111111111111111111111111111111111";
  const COIN = "Coin11111111111111111111111111111111111pump";
  const NFT = "Nft111111111111111111111111111111111111111";
  const notCoins = new Set(["So11111111111111111111111111111111111111112"]);
  const row = (mint: string, amount: string, decimals = 6) => ({ owner: W, mint, uiTokenAmount: { amount, decimals } });
  const tx = (lamportsOut: number, pre: ReturnType<typeof row>[], post: ReturnType<typeof row>[]) => ({
    transaction: { message: { accountKeys: [{ pubkey: "Payer11111111111111111111111111111111111111", signer: true }, { pubkey: W, signer: true }] } },
    meta: { fee: 5000, preBalances: [10e9, 10e9], postBalances: [10e9 - 5000, 10e9 - lamportsOut], preTokenBalances: pre, postTokenBalances: post },
  });
  // Sold all its coin for SOL on a venue the logs do not know: kept (copyBought / copySoldOutAt stay right).
  assert.equal(balanceTraded(tx(-0.4e9, [row(COIN, "1000000")], []), W, notCoins), true);
  // Bought: kept.
  assert.equal(balanceTraded(tx(0.5e9, [], [row(COIN, "1000000")]), W, notCoins), true);
  // Paid 0.5 SOL for an NFT (decimals 0): not a coin buy.
  assert.deepEqual(balanceBuys(tx(0.5e9, [], [row(NFT, "1", 0)]), W, notCoins), []);
  // Sent all its coin to another wallet, nothing back (only the emptied account's rent refunded): not a sell.
  assert.equal(balanceTraded(tx(-2_039_280, [row(COIN, "1000000")], []), W, notCoins), false);
  // Sold a dead coin for dust (0.002 SOL) and its emptied account's rent came back: still a sell.
  assert.equal(balanceTraded(tx(-(2_039_280 + 2_000_000), [row(COIN, "1000000")], []), W, notCoins), true);
  // Swapped its coin straight into another coin on an unlisted venue: a trade (its A sell-out must be seen).
  assert.equal(balanceTraded(tx(0, [row(COIN, "1000000")], [row("Other1111111111111111111111111111111111pump", "5")]), W, notCoins), true);
  // Nothing of its moved: dropped.
  assert.equal(balanceTraded(tx(0, [row(COIN, "5")], [row(COIN, "5")]), W, notCoins), false);
});

test("swapsOffCurve: a terminal router's pump trade decodes from the logs (no wait, no tx read); a Jupiter leg does not", () => {
  const router = ["Program term9YPb9mzAsABaqN71A4xdbxHmpBNZavpBiQKZzN3 invoke [1]", "Program 6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P invoke [2]", "Program log: Instruction: Buy"];
  assert.equal(swapsOffCurve(router), false);
  assert.equal(swapsOffCurve(["Program 6Vo3245eszAb5wuqEMw8mGdbfRUdKbHhDHP5LcaGuTAB invoke [1]", "Program log: Instruction: Buy"]), false);
  assert.equal(swapsOffCurve([...router, "Program JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4 invoke [2]"]), true);
});

test("touchesCurve: the pump curve at any depth, under a router too", async () => {
  const { touchesCurve } = await import("./copy-logs.ts");
  const pump = "Program 6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P invoke";
  assert.equal(touchesCurve([`${pump} [1]`]), true);
  assert.equal(touchesCurve(["Program AxiomRouter111 invoke [1]", `${pump} [2]`]), true);
  assert.equal(touchesCurve(["Program pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA invoke [1]"]), false);
});
