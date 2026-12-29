import assert from "node:assert/strict";
import test from "node:test";
import { coinStory, fixFor, liveScore, noteBody, liveSuggest, missedCopies, paperResults, suggest, walletResults, type Gates, type LogRow } from "./copy-review.ts";
import { CATEGORIES, skipCategory, type PathRow } from "./replay.ts";

const g: Gates = { maxGapPct: 15, minCapUsd: 5000, maxCapUsd: 300000, minWalletSol: 0.4, reentryMin: 360, maxLateMs: 1200, recheckSec: 5, buySol: 0.5, maxAgeMin: 120, nameWaveMax: 3, nameWaveMin: 60 };
const exits = { smallStopSec: 30, bigCapUsd: 15_000, bigHoldSec: 600, stopPct: 20, costPct: 3 };
const now = 10 * 86_400_000;

test("wallet results: first-buy copies' exits by window, adds and other rules left out", () => {
  const log: LogRow[] = [
    { kind: "buy", at: now - 3_600_000, mint: "a", rule: "copy", ok: true, copiedFrom: "W" },
    { at: now - 3_500_000, mint: "a", reason: "time stop", ok: true, pnlSol: 0.05 },
    { kind: "buy", at: now - 5 * 86_400_000, mint: "b", rule: "copy", ok: true, copiedFrom: "W" },
    { at: now - 5 * 86_400_000, mint: "b", reason: "stop loss", ok: true, pnlSol: -0.1 },
    { kind: "buy", at: now - 3_600_000, mint: "c", rule: "snipe", ok: true },
    { at: now - 3_500_000, mint: "c", reason: "stop loss", ok: true, pnlSol: -0.2 },
  ];
  const r = walletResults(log, now).get("W")!;
  assert.deepEqual(r.d1, { n: 1, wins: 1, netSol: 0.05 });
  assert.equal(r.d7.n, 2);
  assert.equal(Math.round(r.d7.netSol * 100) / 100, -0.05);
});

test("suggestions: losing copied wallet to watch, strong paper to copy", () => {
  const losing = { wallet: "W", d1: { n: 0, wins: 0, netSol: 0 }, d3: { n: 0, wins: 0, netSol: 0 }, d7: { n: 6, wins: 1, netSol: -0.4 } };
  assert.equal(suggest("copy", losing, null).action, "watch");
  assert.equal(suggest("copy", { ...losing, d7: { n: 6, wins: 4, netSol: 0.3 } }, null).action, "keep");
  assert.equal(suggest("watch", undefined, { closed: 30, wins: 15, avgPct: 6 }).action, "copy");
  assert.equal(suggest("watch", undefined, { closed: 30, wins: 6, avgPct: 6 }).action, "none");
});

test("missed copies: winners with why and fix, per-rule net if the rule were off", () => {
  const path = (mint: string, pct: number): PathRow => ({ mint, at: 1_000_000, rule: "copy", bought: false, solUsd: 100, points: [[0, 50], [31_000, 50 * (1 + pct / 100)]] });
  const skips = [
    { mint: "w", at: 1_000_000, reason: "skipped W: cap $3,209 at the wallet's price (copies only coins at $5,000+); rechecking in 5 s", wallet: "X", symbol: "WIN" },
    { mint: "l", at: 1_000_000, reason: "skipped L: cap $4,000 at the wallet's price (copies only coins at $5,000+)", wallet: "X" },
  ];
  const r = missedCopies([path("w", 43), path("l", -10)], skips, exits, g);
  assert.equal(r.winners.length, 1);
  assert.equal(r.winners[0]!.symbol, "WIN");
  assert.equal(r.winners[0]!.pct, 40);
  assert.equal(r.winners[0]!.sol, 0.2);
  assert.match(r.winners[0]!.fix, /\$3,209.*COPY_MIN_CAP_USD \$5,000/);
  assert.deepEqual(r.rules[0], { rule: "under the min cap", winners: 1, losers: 1, netSol: 0.135, verdict: "the net is one coin: without it these lost, risky to loosen" });
  const two = missedCopies([path("w", 43), path("l", -10), path("l2", -10)], [...skips, { ...skips[1]!, mint: "l2" }], exits, g);
  assert.match(two.rules[0]!.verdict, /mostly losers \(2 of 3\)/);
});

test("missed copies: a bad price is left out and counted, and a path takes its nearest skip", () => {
  const bad: PathRow = { mint: "b", at: 1_000_000, rule: "copy", bought: false, solUsd: 100, points: [[234, 554], [1_821, 3_168_645], [31_000, 3_200_000]] };
  const held = { mint: "b", at: 960_000, reason: "skipped B: it already holds it (an add, not its first buy)", wallet: "X" };
  const r = missedCopies([bad], [held], exits, g);
  assert.equal(r.badPaths, 1);
  assert.deepEqual(r.rules, []);
  const good: PathRow = { mint: "g", at: 1_000_000, rule: "copy", bought: false, solUsd: 100, points: [[0, 50], [31_000, 60]] };
  const near = { mint: "g", at: 1_000_020, reason: "skipped G: 7 other fun coins in 60 min (COPY_NAME_WAVE_MAX 3)", wallet: "Y" };
  assert.equal(missedCopies([good], [{ ...held, mint: "g" }, near], exits, g).rules[0]!.rule, "same-name wave");
  const own = { ...held, mint: "g", wallet: "Y" };
  assert.equal(missedCopies([{ ...good, wallet: "Y" }], [own, { ...near, wallet: "Z" }], exits, g).rules[0]!.rule, "wallet already held / later buy");
});

test("fix lines read the note's numbers", () => {
  assert.match(fixFor("price ran past the wallet (gap)", "price ran too far past the copied wallet's (cap 1.00e-7 SOL/token, now 1.10e-7): not sent", g), /10% above the cap.*about 27%/);
  assert.match(fixFor("probe under the min wallet buy", "skipped X: it paid 0.30 SOL (copies only buys of 0.4+ SOL)", g), /paid 0.3 SOL/);
  assert.match(fixFor("too old", "1987 min old (copies only under 120 min)", g), /1\.4 days old, over the 120 min.*0 \(any age\)/);
  assert.match(fixFor("too old", "300 min old (copies only under 120 min)", g), /5\.0 h old.*330 min/);
  assert.match(fixFor("too old", "25 min old (copies only under 20 min)", g), /25 min old, over the 20 min age limit then.*30 min.*already buys it/);
  assert.match(fixFor("too old", "1440 min old (copies only under 120 min)", g), /0 \(any age\)/);
  assert.match(fixFor("same-name wave", "4 other Elysium coins in 60 min (COPY_NAME_WAVE_MAX 3)", g), /MAX 3 then\)\. COPY_NAME_WAVE_MAX 5 buys/);
  assert.match(fixFor("same-name wave", "3 other X coins in 60 min (COPY_NAME_WAVE_MAX 3)", { ...g, nameWaveMax: 5 }), /MAX 4 buys.*already buys it/);
  assert.match(fixFor("re-entry within the window", "it sold out of this coin 103 min ago (COPY_REENTRY_MIN Infinity)", { ...g, reentryMin: Infinity }), /first buys only/);
  assert.equal(noteBody("skipped 5 min old: 300 min old (copies only under 120 min)", "5 min old"), "300 min old (copies only under 120 min)");
  assert.equal(noteBody("rechecked A:B after 5 s: 300 min old (copies only under 120 min)", "A:B"), "300 min old (copies only under 120 min)");
  assert.equal(noteBody("rechecked A after 5 s (gap): the wallet sold out of it", "A"), "the wallet sold out of it");
});

test("live board: paper by hour and day, half-weighted score, today's copy/watch call", () => {
  const p = paperResults([{ kind: "paperCopy", at: now - 60_000, wallet: "W", pct: 30 }, { kind: "paperCopy", at: now - 7_200_000, wallet: "W", pct: -10 }, { kind: "paperCopy", at: now - 2 * 86_400_000, wallet: "W", pct: 99 }], now).get("W")!;
  assert.deepEqual(p, { n: 2, wins: 1, sumPct: 20 });
  assert.equal(Math.round(liveScore({ n: 2, wins: 1, netSol: 0.1 }, p, 0.5) * 1000) / 1000, 0.15);
  assert.equal(liveSuggest("watch", null, { n: 6, wins: 3, sumPct: 60 }).action, "copy");
  assert.equal(liveSuggest("watch", null, { n: 6, wins: 1, sumPct: 60 }).action, "none");
  assert.equal(liveSuggest("copy", { n: 4, wins: 1, netSol: -0.2 }, null).action, "watch");
});

test("coinStory: refusals and skips explained in order, paper copies kept, what our exits would have made", () => {
  const log = [
    { kind: "buy", at: 100, mint: "M", symbol: "HI", rule: "copy", ok: false, copiedFrom: "W", note: "price ran too far past the copied wallet's (cap 0.00000134 SOL/token, now 0.00000145): not sent" },
    { kind: "paperCopy", at: 50, mint: "M", wallet: "P", pct: 12 },
    { kind: "buy", at: 100, mint: "other", rule: "copy", ok: false, note: "x" },
  ] as (LogRow & { wallet?: string })[];
  const skips = [{ at: 200, mint: "M", symbol: "HI", wallet: "W", reason: "skipped HI: it already holds it (an add, not its first buy)" }];
  const s = coinStory("M", log, skips, [], exits, g);
  assert.deepEqual(s.events.map((e) => e.kind), ["paper", "refused", "skipped"]);
  assert.equal(s.events[1]!.rule, "price ran past the wallet (gap)");
  assert.match(s.events[1]!.fix!, /8% above the cap/);
  assert.equal(s.events[2]!.why, "it already holds it (an add, not its first buy)");
  assert.match(s.headline, /^Not bought: price ran past the wallet/);
  assert.equal(s.after, null);
  assert.match(coinStory("none", log, skips, [], exits, g).headline, /never saw a signal/);
});

test("every skip category has its own explanation, and real notes land in the right one", () => {
  for (const [name] of CATEGORIES) assert.doesNotMatch(fixFor(name, "", g), /No explanation/, name);
  const cases: [string, string][] = [
    ["skipped: add due at +40%, not sent: another buy or check was going out, or SOL too low", "add not sent"],
    ["a copy of it from 6DQA is going out", "already being bought"],
    ["rechecked X after 30 s: still $4.1k (min $5.0k)", "recheck: still under the min cap"],
    ["rechecked X after 30 s: left its curve (graduated or no SOL curve)", "recheck: no price"],
    ["rechecked X after 30 s at $6.2k: copied: bought, landed in 700ms", "bought"],
    ["rechecked X after 30 s at $6.2k: not copied: skipped: not enough SOL (0.1 in the wallet, a buy needs 3)", "not enough SOL"],
    ['failed on chain: {"InstructionError":[2,{"Custom":6004}]}', "failed on chain"],
    ["nothing sent: pump multi-hop failed (No tradable curve or canonical pool for A / B)", "no route"],
    ["skipped: 5 bundler wallets hold it (BUY_MAX_BUNDLERS 3)", "bundlers hold it"],
    ["auto: 3 positions open, the limit is 3", "max open positions"],
    ["skipped X: 24 s old (copies only coins 60s+ old)", "too young"],
    ["skipped X: 75 min old (copies only under 60 min)", "too old"],
    ["skipped X: you traded it by hand in the last day", "traded by hand"],
    ["skipped X: it held this coin earlier (sold and bought back, not its first buy)", "wallet already held / later buy"],
    ["skipped X: cap $412,000 at the wallet's price (copies only coins under $300,000)", "over the max cap"],
    ["skipped X: cap $3,209 at the wallet's price (copies only coins at $5,000+)", "under the min cap"],
  ];
  for (const [note, cat] of cases) assert.equal(skipCategory(note), cat, note);
  assert.match(fixFor("failed on chain", 'failed on chain: {"InstructionError":[2,{"Custom":6004}]}', g), /slippage \(PumpSwap 6004\)/);
});
