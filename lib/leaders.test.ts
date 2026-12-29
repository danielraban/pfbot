import assert from "node:assert/strict";
import test from "node:test";
import { leaderboard, newLeaders, noteCreator, record } from "./leaders.ts";
import { parseTrade } from "./launches.ts";

const t0 = 1_000_000;
const buy = (trader: string, mint: string, sol: number, tokens: number, capSol = 30) => ({ mint, trader, side: "buy" as const, sol, tokens, capSol });
const sell = (trader: string, mint: string, sol: number, tokens: number, capSol = 30) => ({ mint, trader, side: "sell" as const, sol, tokens, capSol });

test("ranks wallets by realized SOL on round trips inside the hour", () => {
  const l = newLeaders();
  for (let i = 0; i < 5; i++) {
    record(l, buy("A", `m${i}`, 1, 1000), t0 + i * 100_000);
    record(l, sell("A", `m${i}`, 1.5, 1000), t0 + i * 100_000 + 60_000);
  }
  // B: 5 round trips losing 0.2 each.
  for (let i = 0; i < 5; i++) {
    record(l, buy("B", `n${i}`, 1, 1000), t0 + i * 1000);
    record(l, sell("B", `n${i}`, 0.8, 1000), t0 + i * 1000 + 30_000);
  }
  const rows = leaderboard(l, t0 + 600_000);
  assert.deepEqual(rows.map((r) => r.wallet), ["A", "B"]);
  assert.equal(rows[0]!.closed, 5);
  assert.equal(rows[0]!.wins, 5);
  assert.equal(rows[0]!.realizedSol.toFixed(2), "2.50");
  assert.equal(rows[0]!.medianHoldSec, 60);
  assert.equal(rows[1]!.realizedSol.toFixed(2), "-1.00");
});

test("partial sells use average cost; open coins are valued at the latest cap", () => {
  const l = newLeaders();
  record(l, buy("C", "x", 1, 1000), t0);
  record(l, sell("C", "x", 1, 500), t0 + 10_000); // half for 1 SOL: +0.5 realized
  const [row] = leaderboard(l, t0 + 20_000, { minClosed: 0 });
  assert.equal(row!.realizedSol.toFixed(2), "0.50");
  assert.equal(row!.closed, 0); // still holding half
  assert.equal(row!.openSol.toFixed(6), (500 * 30e-9 - 0.5).toFixed(6));
});

test("bots, devs, old sells and one-hit wallets are handled", () => {
  const l = newLeaders();
  for (let i = 0; i < 5; i++) {
    record(l, buy("BOT", `b${i}`, 1, 1000), t0);
    record(l, sell("BOT", `b${i}`, 1.1, 1000), t0 + 1_000); // 1 s holds
  }
  assert.equal(leaderboard(l, t0 + 5_000).length, 0);
  assert.equal(leaderboard(l, t0 + 5_000, { includeBots: true })[0]!.bot, true);

  noteCreator(l, "d0", "DEV");
  for (let i = 0; i < 5; i++) {
    record(l, buy("DEV", `d${i}`, 1, 1000), t0);
    record(l, sell("DEV", `d${i}`, 2, 1000), t0 + 60_000);
  }
  assert.equal(leaderboard(l, t0 + 70_000).find((r) => r.wallet === "DEV")!.dev, true);

  // A sell with no buy in the window (bought earlier) is ignored, not counted as pure profit.
  record(l, sell("OLD", "z", 5, 1000), t0);
  assert.equal(leaderboard(l, t0 + 1_000, { minClosed: 0 }).find((r) => r.wallet === "OLD")?.realizedSol ?? 0, 0);

  // Everything older than an hour drops out.
  assert.equal(leaderboard(l, t0 + 2 * 3_600_000, { includeBots: true, minClosed: 0 }).length, 0);
});

test("trade messages parse with the trader; non-trades and other pools do not", () => {
  const msg = { txType: "buy", mint: "M", traderPublicKey: "W", solAmount: 0.5, tokenAmount: 1000, marketCapSol: 40, pool: "pump" };
  assert.deepEqual(parseTrade(JSON.stringify(msg)), { mint: "M", trader: "W", side: "buy", sol: 0.5, tokens: 1000, capSol: 40 });
  assert.equal(parseTrade(JSON.stringify({ ...msg, txType: "create" })), null);
  assert.equal(parseTrade(JSON.stringify({ ...msg, pool: "pump-amm" })), null);
  assert.equal(parseTrade("not json"), null);
});
