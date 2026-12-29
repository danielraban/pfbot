import assert from "node:assert/strict";
import test from "node:test";
import type { KolTrade } from "./kols.ts";
import { rankCandidates, type Source } from "./wallet-finder.ts";

const now = 10_000_000_000;
let n = 0;
const t = (maker: string, mint: string, side: "buy" | "sell", ts: number, priceUsd = 0.00001, usd = 200, source: Source = "kol"): KolTrade & { source: Source } => ({
  tx: `tx${n++}`, mint, symbol: mint, side, usd, priceUsd, maker, who: maker, ts: now - 3_600_000 + ts, hot: 0, source,
});
// A wallet that buys 12 coins first and sells each up 50% a minute later.
const early = Array.from({ length: 12 }, (_, i) => [t("early", `m${i}pump`, "buy", i * 600_000), t("early", `m${i}pump`, "sell", i * 600_000 + 60_000, 0.000015)]).flat();
// One that buys the same coins 30 s after it, and sells flat.
const pile = Array.from({ length: 12 }, (_, i) => [t("pile", `m${i}pump`, "buy", i * 600_000 + 30_000), t("pile", `m${i}pump`, "sell", i * 600_000 + 90_000, 0.00001)]).flat();
const base = { seeds: [], profits: { d1: {}, d7: {} }, minBuyUsd: 50, now };

test("first buyer ranks over a wallet piling in after it", () => {
  const out = rankCandidates({ ...base, trades: [...early, ...pile], ours: new Set() });
  assert.deepEqual(out.map((c) => c.wallet), ["early", "pile"]);
  assert.equal(out[0]!.firstBuyerPct, 1);
  assert.equal(out[1]!.pileOnPct, 1);
  assert.equal(out[0]!.closed, 12);
  assert.equal(out[0]!.winRate, 1);
  assert.equal(Math.round(out[0]!.medianEntryCapUsd!), 10_000);
});

test("ours, bots, small buyers, few coins and idle wallets are left out", () => {
  const bot = Array.from({ length: 12 }, (_, i) => [t("bot", `b${i}pump`, "buy", i * 1_000), t("bot", `b${i}pump`, "sell", i * 1_000 + 2_000)]).flat();
  const small = Array.from({ length: 12 }, (_, i) => t("small", `s${i}pump`, "buy", i * 1_000, 0.00001, 10));
  const few = Array.from({ length: 3 }, (_, i) => t("few", `f${i}pump`, "buy", i * 1_000));
  const idle = Array.from({ length: 12 }, (_, i) => ({ ...t("idle", `i${i}pump`, "buy", 0), ts: now - 4 * 24 * 3_600_000 + i }));
  const out = rankCandidates({ ...base, trades: [...early, ...bot, ...small, ...few, ...idle], ours: new Set(["early"]) });
  assert.deepEqual(out.map((c) => c.wallet), []);
});

test("GMGN week and day P/L move the score; tape seeds count without trades", () => {
  const seed = { wallet: "tapeW", who: "tapeW", source: "tape" as const, closed: 15, winRate: 0.6, medianHoldSec: 120, bot: false };
  const good = { realizedUsd: 500, unrealizedUsd: 0, costUsd: 1_000, buys: 20, sells: 20 };
  const out = rankCandidates({ ...base, trades: [], seeds: [seed, { ...seed, wallet: "botW", bot: true }], profits: { d1: { tapeW: good }, d7: { tapeW: good } }, ours: new Set() });
  assert.equal(out.length, 1);
  assert.equal(out[0]!.wallet, "tapeW");
  assert.deepEqual(out[0]!.sources, ["tape"]);
  assert.equal(out[0]!.parts.week, 7.5);
  assert.equal(out[0]!.parts.today, 10);
  const bad = { ...good, realizedUsd: -100 };
  assert.equal(rankCandidates({ ...base, trades: [], seeds: [seed], profits: { d1: { tapeW: bad }, d7: { tapeW: bad } }, ours: new Set() }).length, 0, "losing today and this week: out");
});
