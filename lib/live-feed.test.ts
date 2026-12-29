import assert from "node:assert/strict";
import { test } from "node:test";
import { bigBuyCalls, chainText, feedTag, holdOf, liveFeed, sellRows, trendCalls } from "./live-feed.ts";

test("wallet trade rows carry their side, whatever the text", () => {
  const rows = liveFeed({ wallets: [{ wallet: "W", name: "n", trades: [{ at: 2, mint: "M", symbol: "S", side: "sell", watch: true, note: "sold its old copy" }, { at: 1, mint: "M", symbol: "S", side: "buy", watch: true }] }], buys: [], exits: [] });
  assert.deepEqual(rows.map((r) => [r.kind, r.side]), [["watched", "sell"], ["watched", "buy"]]);
});

test("buys fold only within one run: buy, sell, buy is two buy rows", () => {
  const tr = (at: number, side: "buy" | "sell") => ({ at, mint: "M", symbol: "S", side, watch: true as const });
  const rows = liveFeed({ wallets: [{ wallet: "W", name: "n", trades: [tr(4, "buy"), tr(3, "buy"), tr(2, "sell"), tr(1, "buy")] }], buys: [], exits: [] });
  assert.deepEqual(rows.filter((r) => r.side === "buy").map((r) => [r.at, r.count]), [[4, 2], [1, 1]]);
});

test("a sell in pieces folds into one row; two wallets with one name do not fold", () => {
  const tr = (at: number, side: "buy" | "sell") => ({ at, mint: "M", symbol: "S", side, watch: true as const });
  const rows = liveFeed({ wallets: [{ wallet: "A", name: "n", trades: [tr(4, "sell"), tr(3, "sell"), tr(1, "buy")] }, { wallet: "B", name: "n", trades: [tr(2, "buy")] }], buys: [], exits: [] });
  assert.deepEqual(rows.map((r) => [r.wallet, r.side, r.count]), [["A", "sell", 2], ["B", "buy", 1], ["A", "buy", 1]]);
});

test("holdOf: first sell of that coin after the buy, else time held", () => {
  // Trades newest first, as the engine keeps them.
  const t = (at: number, side: "buy" | "sell", mint = "M") => ({ at, mint, symbol: "S", side });
  assert.deepEqual(holdOf([t(40, "sell", "X"), t(10, "buy"), t(5, "sell")], "M", 10, 70), { heldMs: 60, start: 10 });
  assert.deepEqual(holdOf([t(50, "sell"), t(35, "sell"), t(10, "buy")], "M", 10, 70), { soldMs: 25, start: 10 });
  assert.deepEqual(holdOf(undefined, "M", 10, 5), { heldMs: 0, start: 10 });
  // A folded add: counted from the run's first buy; a buy before an earlier sell starts no run.
  assert.deepEqual(holdOf([t(60, "buy"), t(10, "buy"), t(5, "sell"), t(0, "buy")], "M", 60, 80), { heldMs: 70, start: 10 });
  assert.deepEqual(holdOf([t(90, "sell"), t(60, "buy"), t(10, "buy")], "M", 60, 100), { soldMs: 80, start: 10 });
  // Sell then rebuy in one second: still holding the rebuy. Buy then sell in one second: sold 0s.
  assert.deepEqual(holdOf([t(30, "buy"), t(30, "sell"), t(10, "buy")], "M", 30, 50), { heldMs: 20, start: 30 });
  assert.deepEqual(holdOf([t(30, "sell"), t(30, "buy")], "M", 30, 50), { soldMs: 0, start: 30 });
});

const buy = (at: number, note: string) => ({ at, mint: "M", symbol: "S", side: "buy" as const, sol: 1, note });
const w = (trades: object[]) => ({ wallet: "W", name: "wallet C", trades }) as never;
const exit = { at: 5, mint: "M", symbol: "S", reason: "stop loss", pct: -35, ok: true, note: "" };

test("repeats fold into one row, newest time kept", () => {
  const rows = liveFeed({ wallets: [w([buy(1, "skipped S: it already holds it"), buy(3, "skipped S: it already holds it")])], buys: [], exits: [] });
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0]!.count, rows[0]!.at, rows[0]!.text], [2, 3, "it already holds it"]);
});

test("every outcome, newest first", () => {
  const rows = liveFeed({
    wallets: [w([buy(1, "copied: bought"), { at: 2, mint: "M", symbol: "S", side: "sell", note: "selling our copy" }])],
    buys: [{ at: 3, mint: "M", symbol: "S", ok: false, note: "failed on chain", copiedFrom: "W" }, { at: 4, mint: "M", symbol: "S", ok: false, note: "skipped: not enough SOL" }, { at: 9, mint: "M", symbol: "S", ok: true, note: "bought" }],
    exits: [exit, { ...exit, at: 6, ok: false, note: "429" }],
  });
  assert.deepEqual(rows.map((r) => r.kind), ["problem", "sold", "skipped", "problem", "wallet sold", "copied"]);
  assert.equal(rows[1]!.text, "Sold: stop loss, -35.0%");
  assert.equal(rows[3]!.who, "wallet C");
});

test("the cap at the wallet's trade rides on its row, the newest repeat's kept", () => {
  const rows = liveFeed({ wallets: [w([{ ...buy(1, "skipped S: too old"), capSol: 30 }, { ...buy(3, "skipped S: too old"), capSol: 45 }, { ...buy(4, "copied: bought"), capSol: undefined }])], buys: [], exits: [] });
  assert.deepEqual(rows.map((r) => [r.kind, r.capSol]), [["copied", undefined], ["skipped", 45]]);
});

test("a symbol with regex characters, and no trades at all", () => {
  assert.equal(liveFeed({ wallets: [w([{ ...buy(1, "skipped $A+(: too old"), symbol: "$A+(" }])], buys: [], exits: [] })[0]!.text, "too old");
  assert.deepEqual(liveFeed({ wallets: [{ wallet: "W", name: "n" }], buys: [], exits: [] }), []);
});

test("capped", () => {
  const trades = Array.from({ length: 5 }, (_, i) => ({ ...buy(i, `skipped S: reason ${i}`) }));
  assert.equal(liveFeed({ wallets: [w(trades)], buys: [], exits: [] }, 3).length, 3);
});

test("watch-only trades are watched rows, a note of what the bot did kept", () => {
  const trades = [
    { at: 1, mint: "M", symbol: "S", side: "buy" as const, watch: true as const },
    { at: 2, mint: "M", symbol: "S", side: "sell" as const, watch: true as const },
    { at: 3, mint: "M", symbol: "S", side: "buy" as const, note: "ignored S (already held) 10:00:01 AM", watch: true as const },
    { at: 3.5, mint: "M", symbol: "S", side: "buy" as const, note: "ignored S (already held) 10:00:09\u202fAM", watch: true as const },
    { at: 4, mint: "M", symbol: "S", side: "buy" as const, note: "copied: bought" },
  ];
  const rows = liveFeed({ wallets: [{ wallet: "W", name: "wallet C", trades }], buys: [], exits: [] });
  assert.deepEqual(rows.map((r) => [r.kind, r.text]), [["copied", "Copied"], ["watched", "ignored S (already held)"], ["watched", "Sold"], ["watched", "Bought"]]);
});

test("chain errors read in words", () => {
  assert.equal(chainText('failed on chain: {"InstructionError":[6,{"Custom":6004}]} (1.0s after)'), "failed on chain: price moved past slippage (6004) (1.0s after)");
  assert.equal(chainText('failed on chain: {"InstructionError":[5,"ComputationalBudgetExceeded"]}'), "failed on chain: ran out of compute (ComputationalBudgetExceeded)");
  assert.equal(chainText('failed on chain: {"InstructionError":[2,{"Custom":7777}]}'), "failed on chain: program error (7777)");
  assert.equal(chainText("bought, landed in 600ms"), "bought, landed in 600ms");
});

test("common skip reasons become short tags; anything else keeps its text", () => {
  const tag = (t: string) => feedTag(t)?.tag;
  assert.equal(tag("price ran too far past the copied wallet's (cap 6.20e-7 SOL/token, now 6.40e-7): not sent (0.5 s after the wallet)"), "past cap +3.2%");
  assert.equal(tag("price ran too far past the copied wallet's (cap 1.00e-7 SOL/token, now 1.20e-7): not sent"), "past cap +20%");
  // Rounded to the same printed price, or rounded the wrong way: no number.
  assert.equal(tag("price ran too far past the copied wallet's (cap 1.20e-7 SOL/token, now 1.20e-7): not sent"), "past cap");
  assert.equal(tag("price ran too far past the copied wallet's (cap 1.21e-7 SOL/token, now 1.20e-7): not sent"), "past cap");
  assert.equal(tag("it paid 1.377 SOL (copies only buys of 1.5+ SOL)"), "small buy 1.377 < 1.5");
  assert.equal(tag("after 5 s: still $7.8k (min $16.0k)"), "cap $7.8k < $16.0k");
  assert.equal(tag("it already holds it from 4 min ago (an add, not its first buy)"), "add, not first buy");
  assert.equal(tag("rechecked S after 5 s: it already held it (an add, not its first buy)"), "add, not first buy");
  // 1.20e-7 vs 1.21e-7 can be a 0.02% gap printed as 0.8%: no number under 1%.
  assert.equal(tag("price ran too far past the copied wallet's (cap 1.20e-7 SOL/token, now 1.21e-7): not sent"), "past cap");
  assert.equal(tag("you traded it by hand in the last day"), "hand-traded");
  assert.equal(feedTag("failed on chain: price moved past slippage (6004)"), undefined);
  const rows = liveFeed({ wallets: [w([buy(1, "skipped S: you traded it by hand in the last day")])], buys: [], exits: [] });
  assert.deepEqual([rows[0]!.tag, rows[0]!.text], ["hand-traded", "you traded it by hand in the last day"]);
});

test("a tagged line keeps the words before its reason", () => {
  assert.equal(feedTag("buy SYM: not copied: price ran too far past the copied wallet's (cap 1e-7 SOL/token, now 2e-7): not sent")?.head, "buy SYM: not copied:");
  assert.equal(feedTag("buy SYM: it paid 1 SOL (copies only buys of 2+ SOL)")?.head, "buy SYM:");
  assert.equal(feedTag("rechecked SYM after 5 s: still $7.8k (min $16.0k)")?.head, "rechecked SYM after 5 s:");
});

test("a buy lists the other wallets that bought the coin in the 15 min before it", () => {
  const T = 10_000_000;
  const b = (wallet: string, name: string, at: number, mint = "M") => ({ wallet, name, trades: [{ at, mint, symbol: "S", side: "buy", watch: true }] });
  const copied = { wallet: "F", name: "fay", trades: [{ at: T - 2000, mint: "M", symbol: "S", side: "buy", note: "copied: bought" }] };
  const rows = liveFeed({
    wallets: [b("A", "ann", T), b("B", "bob", T - 60_000), b("C", "cat", T - 16 * 60_000), b("D", "dan", T - 1000, "X"), b("E", "eve", T + 1000), copied],
    buys: [],
    exits: [],
  } as never);
  const ann = rows.find((r) => r.who === "ann");
  assert.deepEqual(ann?.others, ["bob"], "cat is too old, dan bought another coin, eve came after, fay is copied (not watch-only)");
  assert.deepEqual(rows.find((r) => r.who === "eve")?.others, ["ann", "bob"]);
});

test("movers: pinned at +50% from $10k, kept while it holds half its peak, out past 30 min", async () => {
  const { movers, moverTier } = await import("./live-feed.ts");
  const T = 100_000_000;
  const coin = (capSolNow: number, firstAt = T - 60_000) => ({ mint: "M", symbol: "S", firstAt, entryCapSol: 100, capSolNow, wallets: ["ann"] });
  const sol = 200; // 100 SOL = $20k
  let r = movers(new Map(), [coin(140)], T, sol);
  assert.equal(r.list.length, 0, "+40%: not yet");
  r = movers(r.track, [coin(300)], T, sol);
  assert.deepEqual([r.list[0]?.pct, r.list[0]?.fading], [200, false]);
  r = movers(r.track, [coin(210)], T, sol);
  assert.deepEqual([Math.round(r.list[0]!.pct), r.list[0]?.fading], [110, true], "gave some back: still pinned, fading");
  r = movers(r.track, [coin(190)], T, sol);
  assert.equal(r.list.length, 0, "+90% is under half the +200% peak: out");
  r = movers(r.track, [coin(200)], T, sol);
  assert.equal(r.list.length, 0, "+100%: still out, no new peak");
  r = movers(r.track, [coin(320)], T, sol);
  assert.equal(Math.round(r.list[0]?.pct ?? 0), 220, "a new peak brings it back");
  assert.equal(movers(new Map(), [coin(300, T - 31 * 60_000)], T, sol).list.length, 0, "first buy over 30 min ago");
  assert.equal(movers(new Map(), [coin(300)], T, 20).list.length, 0, "$6k cap: too small");
  assert.deepEqual([moverTier(49), moverTier(50), moverTier(100), moverTier(300), moverTier(null)], ["", "up", "hot", "run", ""]);
});

test("folded repeats add up their SOL", () => {
  const rows = liveFeed({ wallets: [w([buy(1, "skipped S: it paid 0.990 SOL"), buy(3, "skipped S: it paid 0.990 SOL")])], buys: [], exits: [] });
  assert.deepEqual([rows[0]!.count, rows[0]!.sol, rows[0]!.solSum], [2, 1, 2]);
});

test("bigBuyCalls: single buys of minSol+, once each, only after `since`", () => {
  const tr = (at: number, sol: number) => ({ at, mint: "M", symbol: "S", side: "buy" as const, sol, watch: true as const });
  const input = (trades: object[]) => ({ wallets: [{ wallet: "W", name: "wallet A", trades } as never], buys: [], exits: [] });
  const seen = new Set<string>();
  assert.deepEqual(bigBuyCalls(input([tr(6, 6), tr(5, 6)]), seen, 10, 1), []);
  assert.deepEqual(bigBuyCalls(input([tr(7, 12), tr(6, 6)]), seen, 10, 1), ["wallet A big buy 12 SOL"]);
  // A second big buy of the same coin speaks too; the first does not repeat.
  assert.deepEqual(bigBuyCalls(input([tr(9, 25), tr(7, 12)]), seen, 10, 1), ["wallet A big buy 25 SOL"]);
  assert.deepEqual(bigBuyCalls(input([tr(5, 20)]), new Set(), 10, 5), []);
});

test("trendCalls: up, hot, runner once each; no repeat on a comeback; runners at page open are seeded", () => {
  const m = (pct: number, firstAt = 1_000) => [{ mint: "M", symbol: "BERD", firstAt, pct, peakPct: pct, fading: false, capUsd: 1e5, wallets: [], solIn: 0 }];
  const said = new Map<string, { rank: number; firstAt: number }>();
  assert.deepEqual(trendCalls(m(60), said, 2_000, 0), ["signal: BERD is trending 60%"]);
  assert.deepEqual(trendCalls(m(80), said, 2_000, 0), []);
  assert.deepEqual(trendCalls(m(120), said, 2_000, 0), ["signal: BERD is trending 120%"]);
  assert.deepEqual(trendCalls(m(60), said, 2_000, 0), []);
  assert.deepEqual(trendCalls(m(320), said, 2_000, 0), ["signal: BERD is trending 320%"]);
  // Already running when the page opened (first buy before open, seen in the first minute): silent, later steps speak.
  const open = new Map<string, { rank: number; firstAt: number }>();
  assert.deepEqual(trendCalls(m(150, 500), open, 30_000, 1_000), []);
  assert.deepEqual(trendCalls(m(350, 500), open, 90_000, 1_000), ["signal: BERD is trending 350%"]);
});

test("sellRows: wallet sells only; bot exits, buys and problems stay", () => {
  const tr = (at: number, side: "buy" | "sell", note?: string) => ({ at, mint: "M", symbol: "S", side, ...(note ? { note } : {}) });
  const rows = liveFeed({ wallets: [{ wallet: "W", name: "n", trades: [tr(4, "sell", "selling S at -5%: red"), tr(3, "sell"), tr(1, "buy", "copied")] }], buys: [], exits: [{ at: 5, mint: "M", symbol: "S", reason: "stop loss", pct: -35, ok: true, note: "" }, { at: 6, mint: "M", symbol: "S", reason: "", pct: 0, ok: false, note: "x" }] });
  const sells = sellRows(rows);
  assert.deepEqual(rows.filter((r) => !sells.has(r.id)).map((r) => r.side ?? r.kind), ["problem", "sold", "buy"]);
});
