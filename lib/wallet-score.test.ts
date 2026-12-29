import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { parseWalletProfits, parseWalletStats, parseWalletX } from "./wallet-score.ts";

const W = "BjgKpzvkU52kUWbKNXZjSkfiSoEWx7czcxvXd6wctjk7";
// Synthetic, in the field shape the gmgn-cli portfolio skill documents (no live response captured yet).
const RAW = JSON.parse(readFileSync(new URL("./fixtures/gmgn-wallet-stats.json", import.meta.url), "utf8"));

test("GMGN wallet stats parse into a score", () => {
  const s = parseWalletStats(W, RAW)!;
  assert.equal(s.realizedUsd, 1834.52);
  assert.equal(s.roi, 0.21);
  assert.equal(s.winrate, 0.34);
  assert.equal(s.buys, 412);
  assert.equal(s.coins, 160);
  assert.equal(s.avgHoldSec, 186);
  assert.ok(Math.abs(s.avgBuyUsd! - 8740.1 / 412) < 1e-9);
  assert.equal(s.name, "wallet B");
  assert.deepEqual(s.tags, ["smart_money"]);
  assert.deepEqual(s.warnings, []);
});

test("wrapped or batch shapes parse too; bad ones give null", () => {
  assert.equal(parseWalletStats(W, { data: RAW })?.buys, 412);
  assert.equal(parseWalletStats(W, [{ ...RAW, wallet_address: "x", buy: 1 }, { ...RAW, wallet_address: W }])?.buys, 412);
  assert.equal(parseWalletStats(W, [RAW])?.buys, 412);
  assert.equal(parseWalletStats(W, [{ ...RAW, wallet_address: "someone else" }]), null, "never another wallet's stats");
  assert.equal(parseWalletStats(W, [RAW, RAW]), null);
  assert.equal(parseWalletStats(W, null), null);
  assert.equal(parseWalletStats(W, "nope"), null);
});

test("warnings: losing, bot-like holds, too few coins, no trades", () => {
  const bad = parseWalletStats(W, { ...RAW, realized_profit: -50, pnl_stat: { token_num: 4, winrate: 0.2, avg_holding_period: 2 } })!;
  assert.equal(bad.warnings.length, 3);
  assert.match(bad.warnings.join(" | "), /lost money.*holds 2s.*only 4 coins/);
  assert.deepEqual(parseWalletStats(W, {})!.warnings, ["no trades in 7 days"]);
});

test("GMGN profile: X handle and followers from common, none when unlinked", () => {
  const x = parseWalletX({ common: { twitter_username: "someone", twitter_name: "Some One", twitter_fans_num: 20779, follow_count: 36157, name: "" } }, 1);
  assert.deepEqual(x, { handle: "someone", name: "Some One", fans: 20779, gmgnFollowers: 36157, at: 1 });
  const none = parseWalletX({ common: { twitter_username: "", twitter_name: "", twitter_fans_num: 0, follow_count: 839 } }, 2);
  assert.deepEqual(none, { handle: null, name: null, fans: null, gmgnFollowers: 839, at: 2 });
});

test("GMGN batch profits parse per wallet, strings to numbers, gaps to null", () => {
  const m = parseWalletProfits({
    list: [
      { wallet_address: "A", realized_profit: "-2086.93", realized_profit_cost: "21045.1", unrealized_profit: "-7.9", buy: 234, sell: 55 },
      { wallet_address: "B", realized_profit: "12.5", buy: 3 },
      { realized_profit: "1" },
    ],
  });
  assert.equal(m.size, 2);
  assert.deepEqual(m.get("A"), { realizedUsd: -2086.93, unrealizedUsd: -7.9, costUsd: 21045.1, buys: 234, sells: 55 });
  assert.equal(m.get("B")?.unrealizedUsd, null);
  assert.equal(parseWalletProfits({ data: { list: [{ wallet_address: "C", realized_profit: "1" }] } }).get("C")?.realizedUsd, 1);
  assert.equal(parseWalletProfits(null).size, 0);
});
