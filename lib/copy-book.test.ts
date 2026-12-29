import assert from "node:assert/strict";
import test from "node:test";
import { autoCopyCall, bookCopy, copyPaused, newBook, paperDayAvg, paperPct, resumeCopy } from "./copy-book.ts";
import { parseAutoLog, skipRows } from "./auto-log.ts";

const W = "BjgKpzvkU52kUWbKNXZjSkfiSoEWx7czcxvXd6wctjk7";
const timing = { seenMs: 500, gateMs: 20, prepMs: 200, sendMs: 10, landMs: 270 };

test("copy book tallies wins, losses, trims, skips and lag per wallet", () => {
  const b = newBook("2026-10-17");
  const d = "2026-10-17";
  bookCopy(b, { kind: "buy", mint: "A", rule: "copy", copiedFrom: W, ok: true, timing, day: d }, d);
  bookCopy(b, { mint: "A", copiedFrom: W, reason: "copy trim", pnlSol: 0.05, ok: true, day: d }, d);
  bookCopy(b, { mint: "A", copiedFrom: W, reason: "copy exit", pnlSol: -0.02, ok: true, day: d }, d); // whole copy +0.03: a win
  bookCopy(b, { kind: "buy", mint: "B", rule: "copy", copiedFrom: W, ok: true, day: "2026-10-16" }, d);
  bookCopy(b, { mint: "B", copiedFrom: W, reason: "copy stop", pnlSol: -0.2, ok: true, day: "2026-10-16" }, d); // yesterday
  bookCopy(b, { kind: "buy", mint: "C", rule: "copy", copiedFrom: W, ok: false, note: "no Jupiter route", day: d }, d);
  bookCopy(b, { mint: "Z", reason: "stop loss", pnlSol: -1, ok: true, day: d }, d); // not a copy
  bookCopy(b, { kind: "buy", mint: "L", rule: "launch", ok: true, day: d }, d);
  const s = b.wallets.get(W)!;
  assert.equal(s.closed, 2);
  assert.equal(s.wins, 1);
  assert.ok(Math.abs(s.netSol - -0.17) < 1e-9);
  assert.ok(Math.abs(s.todayNetSol - 0.03) < 1e-9);
  assert.equal(s.streak, 0);
  assert.equal(s.skipped, 1);
  assert.equal(s.lastSkip, "no Jupiter route");
  assert.equal(s.lagMs, 1000);
  assert.equal(b.wallets.size, 1);
});

test("copy pause: loss limit, streak limit, 0 = off, resume, day roll", () => {
  const d = "2026-10-17";
  const b = newBook(d);
  for (const mint of ["A", "B", "C"]) {
    bookCopy(b, { kind: "buy", mint, rule: "copy", copiedFrom: W, ok: true, day: d }, d);
    bookCopy(b, { mint, copiedFrom: W, reason: "copy exit", pnlSol: -0.11, ok: true, day: d }, d);
  }
  assert.match(copyPaused(b, W, { lossSol: 0.3, streak: 0 }, d) ?? "", /lost 0.330 SOL/);
  assert.match(copyPaused(b, W, { lossSol: 0, streak: 3 }, d) ?? "", /3 losing copies/);
  assert.equal(copyPaused(b, W, { lossSol: 0, streak: 0 }, d), null);
  assert.equal(copyPaused(b, W, { lossSol: 0.5, streak: 4 }, d), null);
  resumeCopy(b, W);
  assert.equal(copyPaused(b, W, { lossSol: 0.3, streak: 3 }, d), null);
  bookCopy(b, { kind: "buy", mint: "D", rule: "copy", copiedFrom: W, ok: true, day: d }, d);
  bookCopy(b, { mint: "D", copiedFrom: W, reason: "copy exit", pnlSol: -0.3, ok: true, day: d }, d);
  assert.match(copyPaused(b, W, { lossSol: 0.3, streak: 0 }, d) ?? "", /lost 0.300/);
  // Next day, with no row logged since: the pause check itself rolls the day.
  assert.equal(copyPaused(b, W, { lossSol: 0.3, streak: 1 }, "2026-10-18"), null);
  assert.equal(copyPaused(b, "nobody", { lossSol: 0.3, streak: 1 }, d), null);
});

test("a Resume row logged today survives a replay; one from yesterday does not", () => {
  const d = "2026-10-17";
  const rows = [
    { kind: "buy", mint: "A", rule: "copy", copiedFrom: W, ok: true, day: d },
    { mint: "A", copiedFrom: W, reason: "copy exit", pnlSol: -0.4, ok: true, day: d },
  ];
  const b = newBook(d);
  for (const r of [...rows, { kind: "copyResume", wallet: W, day: d }]) bookCopy(b, r, d);
  assert.equal(copyPaused(b, W, { lossSol: 0.3, streak: 0 }, d), null);
  const old = newBook(d);
  for (const r of [{ kind: "copyResume", wallet: W, day: "2026-10-16" }, ...rows]) bookCopy(old, r, d);
  assert.match(copyPaused(old, W, { lossSol: 0.3, streak: 0 }, d) ?? "", /lost 0.400/);
});

test("paper copies: % per round trip after fees, tallied per wallet", () => {
  assert.equal(paperPct(100, 150, 3), 47);
  assert.ok(Math.abs(paperPct(100, 90, 3)! - -13) < 1e-9);
  assert.equal(paperPct(0, 90, 3), null);
  assert.equal(paperPct(100, 0, 3), null);
  const d = "2026-10-17";
  const b = newBook(d);
  bookCopy(b, { kind: "paperCopy", wallet: W, mint: "A", pct: 47, day: d }, d);
  bookCopy(b, { kind: "paperCopy", wallet: W, mint: "B", pct: -13, day: d }, d);
  bookCopy(b, { kind: "paperCopy", wallet: W, mint: "C", pct: Number.NaN, day: d }, d);
  assert.deepEqual(b.wallets.get(W)!.paper, { closed: 2, wins: 1, sumPct: 34 });
  assert.equal(b.wallets.get(W)!.closed, 0, "paper never counts as a real copy");
});

test("entry gap: average % our copies paid over the wallet's own price", () => {
  const d = "2026-10-17";
  const b = newBook(d);
  bookCopy(b, { kind: "entryGap", wallet: W, mint: "A", gapPct: 6, day: d }, d);
  bookCopy(b, { kind: "entryGap", wallet: W, mint: "B", gapPct: 12, day: d }, d);
  bookCopy(b, { kind: "entryGap", wallet: W, mint: "C", gapPct: Number.NaN, day: d }, d);
  assert.deepEqual(b.wallets.get(W)!.gap, { n: 2, sumPct: 18 });
});

test("parseAutoLog: today's buys, adds, skips and sells, newest first, sells tagged with their coin's rule", () => {
  const day = "2026-10-19";
  const text = [
    JSON.stringify({ kind: "buy", at: 1, mint: "A", symbol: "AA", rule: "snipe", quote: "OPENAI", ok: true, note: "bought", day }),
    JSON.stringify({ kind: "buy", at: 2, mint: "A", symbol: "AA", rule: "snipe", add: true, ok: true, note: "bought", day }),
    JSON.stringify({ kind: "buy", at: 3, mint: "B", symbol: "BB", rule: "copy", ok: false, note: "skipped: not enough SOL", day }),
    JSON.stringify({ at: 4, mint: "A", symbol: "AA", reason: "stop loss", pct: -12, ok: true, pnlSol: -0.03, note: "sold", day }),
    JSON.stringify({ kind: "own", at: 5, mint: "A", tokens: 1, sol: 0, day }),
    JSON.stringify({ kind: "paper", at: 5.5, mint: "D", symbol: "DD", rule: "snipe", source: "near_completion", ok: true, note: "quote", day }),
    JSON.stringify({ kind: "buy", at: 6, mint: "C", symbol: "CC", rule: "snipe", ok: true, note: "bought", day: "2026-10-18" }),
    "{torn",
  ].join("\n");
  const rows = parseAutoLog(text, day);
  assert.deepEqual(rows.map((r) => [r.kind, r.rule, r.mint]), [["buy", "snipe", "D"], ["sell", "snipe", "A"], ["skip", "copy", "B"], ["add", "snipe", "A"], ["buy", "snipe", "A"]]);
  const sell = rows.find((r) => r.kind === "sell")!;
  assert.equal(sell.pnl, -0.03);
  assert.equal(sell.detail, "stop loss: sold");
  // A paired snipe's quote coin rides from its buy to its sell.
  assert.equal(sell.quote, "OPENAI");
  assert.match(rows.find((r) => r.kind === "buy" && r.mint === "A")!.detail, /\[paired OPENAI\]/);
  assert.equal(rows[0]!.detail, "paper (PUMP_LIVE off): [near_completion] quote");
  // Bought yesterday, sold today: the sell still carries its buy's rule; yesterday's buy is not listed.
  const late = parseAutoLog(text + "\n" + JSON.stringify({ at: 7, mint: "C", symbol: "CC", reason: "stop loss", ok: true, pnlSol: -0.01, note: "sold", day }), day);
  assert.equal(late[0]!.rule, "snipe");
  assert.equal(late.filter((r) => r.mint === "C").length, 1);
});

test("skipRows: today's rule skips, newest first, rule from the reason's prefix", () => {
  const at = Date.parse("2026-10-20T10:00:00Z");
  const book = new Map([
    ["A", { symbol: "AA", reasons: [{ at, why: "logo reused (3 coins)" }, { at: at + 3, why: "graduate: no X" }] }],
    ["C", { symbol: "CC", reasons: [{ at: at + 2, why: "revival: cap $9,000" }] }],
    ["D", { symbol: "DD", reasons: [{ at: at - 86_400_000, why: "no X" }] }],
    ["E", { symbol: "EE", reasons: [{ at: at + 4, why: "copy: copycat of X (not the CA its site names)" }] }],
  ]);
  const rows = skipRows(book, "2026-10-20");
  assert.deepEqual(rows.map((r) => [r.mint, r.rule, r.kind, r.detail]), [["E", "copy", "filtered", "copycat of X (not the CA its site names)"], ["A", "grad", "filtered", "no X"], ["C", "revival", "filtered", "cap $9,000"], ["A", "snipe", "filtered", "logo reused (3 coins)"]]);
});

test("auto recheck: losing copies -> watch, winning paper -> copy, counted from the last switch", () => {
  const now = 1_800_000_000_000;
  const book = newBook("2026-11-03");
  const exit = (mint: string, sol: number, at = now - 60_000) => {
    bookCopy(book, { kind: "buy", rule: "copy", ok: true, mint, copiedFrom: "J" }, "2026-11-03");
    bookCopy(book, { mint, at, reason: "stop loss", pnlSol: sol, ok: true, copiedFrom: "J" }, "2026-11-03");
  };
  for (const m of ["a", "b", "c"]) exit(m, -0.05);
  assert.equal(autoCopyCall(book, "J", true, now), null); // 3 copies: not enough yet
  exit("old", -0.5, now - 2 * 86_400_000); // older than 24 h: not counted
  assert.equal(autoCopyCall(book, "J", true, now), null);
  exit("d", 0.01);
  assert.equal(autoCopyCall(book, "J", true, now)?.copy, false); // 4 copies, -0.14 SOL
  bookCopy(book, { kind: "autoCopy", wallet: "J" }, "2026-11-03");
  assert.equal(autoCopyCall(book, "J", true, now), null); // the switch wiped them
  const paper = (pct: number) => bookCopy(book, { kind: "paperCopy", wallet: "J", at: now - 1_000, pct }, "2026-11-03");
  for (const pct of [30, 20, -10, -10, 15]) paper(pct);
  assert.equal(autoCopyCall(book, "J", false, now), null); // 5 paper copies
  paper(-5);
  assert.equal(autoCopyCall(book, "J", false, now)?.copy, true); // 6, +6.7% avg, 50% wins
});

test("auto recheck: a copy whose last sell was booked partial counts once its position closes", () => {
  const now = 1_800_000_000_000;
  const book = newBook("2026-11-03");
  bookCopy(book, { kind: "buy", rule: "copy", ok: true, mint: "m", copiedFrom: "J" }, "2026-11-03");
  bookCopy(book, { mint: "m", at: now - 5_000, reason: "stop loss", pnlSol: -0.2, ok: true, partial: true, copiedFrom: "J" }, "2026-11-03");
  assert.equal(book.recent.get("J")?.real.length ?? 0, 0);
  bookCopy(book, { kind: "closed", mint: "m", at: now - 4_000 }, "2026-11-03");
  assert.deepEqual(book.recent.get("J")?.real, [{ at: now - 4_000, sol: -0.2 }]);
  assert.equal(book.wallets.get("J")?.closed, 1); // in the stats and the streak too, not only the auto call
  assert.equal(book.wallets.get("J")?.streak, 1);
  bookCopy(book, { kind: "closed", mint: "m", at: now - 3_000 }, "2026-11-03"); // a second closed row: not counted again
  assert.equal(book.recent.get("J")?.real.length, 1);
});

test("copy book: a sell still confirming when the position closes books one copy, not two", () => {
  const now = 1_800_000_000_000;
  const d = "2026-11-03";
  const book = newBook(d);
  // Trims, then "closed" (sync saw the coin gone), then the in-flight stop lands: one copy, trims folded in.
  bookCopy(book, { kind: "buy", rule: "copy", ok: true, mint: "t", copiedFrom: "J" }, d);
  bookCopy(book, { mint: "t", at: now - 5_000, reason: "copy trim", pnlSol: 0.02, ok: true, copiedFrom: "J" }, d);
  bookCopy(book, { kind: "closed", mint: "t", at: now - 4_000 }, d);
  bookCopy(book, { mint: "t", at: now - 3_000, reason: "stop loss", pnlSol: -0.3, ok: true, copiedFrom: "J" }, d);
  assert.equal(book.wallets.get("J")?.closed, 1);
  assert.equal(book.wallets.get("J")?.wins, 0);
  assert.equal(book.wallets.get("J")?.streak, 1); // the win the closed row booked turned loss: in the streak
  assert.equal(book.recent.get("J")?.real.length, 1);
  assert.ok(Math.abs(book.recent.get("J")!.real[0]!.sol - -0.28) < 1e-9);
  // After a partial sell, "closed" books the copy; a late sell amends it (a win turned loss), no second copy.
  bookCopy(book, { kind: "buy", rule: "copy", ok: true, mint: "p", copiedFrom: "J" }, d);
  bookCopy(book, { mint: "p", at: now - 2_000, reason: "manual sell", pnlSol: 0.05, ok: true, partial: true, copiedFrom: "J" }, d);
  bookCopy(book, { kind: "closed", mint: "p", at: now - 1_500 }, d);
  assert.equal(book.wallets.get("J")?.wins, 1);
  bookCopy(book, { mint: "p", at: now - 1_000, reason: "stop loss", pnlSol: -0.2, ok: true, copiedFrom: "J" }, d);
  assert.equal(book.wallets.get("J")?.closed, 2);
  assert.equal(book.wallets.get("J")?.wins, 0);
  assert.ok(Math.abs(book.recent.get("J")!.real[1]!.sol - -0.15) < 1e-9);
});

test("copy book: a late sell amends its closed copy however late; nothing sold yet leaves the copy open", () => {
  const d = "2026-11-03";
  const book = newBook(d);
  bookCopy(book, { kind: "buy", rule: "copy", ok: true, mint: "x", copiedFrom: "J" }, d);
  bookCopy(book, { mint: "x", at: 0, reason: "copy trim", pnlSol: 0.05, ok: true, copiedFrom: "J" }, d);
  bookCopy(book, { kind: "closed", mint: "x", at: 1_000 }, d);
  bookCopy(book, { mint: "x", at: 3_600_000, reason: "manual sell", pnlSol: -0.3, ok: true, copiedFrom: "J" }, d); // an hour on
  assert.equal(book.wallets.get("J")?.closed, 1);
  assert.ok(Math.abs(book.recent.get("J")!.real[0]!.sol - -0.25) < 1e-9);
  // Closed with nothing sold: the late sell books it.
  bookCopy(book, { kind: "buy", rule: "copy", ok: true, mint: "z", copiedFrom: "J" }, d);
  bookCopy(book, { kind: "closed", mint: "z", at: 4_000_000 }, d);
  assert.equal(book.wallets.get("J")?.closed, 1);
  bookCopy(book, { mint: "z", at: 4_001_000, reason: "stop loss", pnlSol: -0.1, ok: true, copiedFrom: "J" }, d);
  assert.equal(book.wallets.get("J")?.closed, 2);
});

test("copy book: a copy sold with no known result is not counted from its trims alone", () => {
  const d = "2026-11-03";
  const book = newBook(d);
  bookCopy(book, { kind: "buy", rule: "copy", ok: true, mint: "n", copiedFrom: "J" }, d);
  bookCopy(book, { mint: "n", at: 1, reason: "copy trim", pnlSol: 0.05, ok: true, copiedFrom: "J" }, d);
  bookCopy(book, { mint: "n", at: 2, reason: "manual sell", pnlSol: null, ok: true, copiedFrom: "J" }, d);
  bookCopy(book, { kind: "closed", mint: "n", at: 3 }, d);
  assert.equal(book.wallets.get("J")?.closed, 0);
  assert.equal(book.wallets.get("J")?.wins, 0);
});

test("auto recheck: reading the call changes nothing; a switch row marks the wallet switched", () => {
  const book = newBook("2026-11-03");
  assert.equal(autoCopyCall(book, "J", true, 1_800_000_000_000), null);
  assert.equal(book.recent.size, 0);
  assert.equal(book.switched.has("J"), false);
  bookCopy(book, { kind: "autoCopy", wallet: "J" }, "2026-11-03");
  assert.equal(book.switched.has("J"), true);
  bookCopy(book, { kind: "autoCopy", wallet: "J", off: true }, "2026-11-03"); // autoCopy turned off
  assert.equal(book.switched.has("J"), false);
});

test("paperDayAvg: last 24 h of paper round trips, kept through an auto switch", () => {
  const b = newBook("2026-12-12");
  const d = "2026-12-12";
  const T = 1_000_000_000;
  bookCopy(b, { kind: "paperCopy", wallet: W, pct: 50, at: T - 90_000_000, day: d }, d);
  bookCopy(b, { kind: "paperCopy", wallet: W, pct: 10, at: T - 1000, day: d }, d);
  bookCopy(b, { kind: "autoCopy", wallet: W, day: d }, d);
  bookCopy(b, { kind: "paperCopy", wallet: W, pct: -20, at: T, day: d }, d);
  assert.deepEqual(paperDayAvg(b, W, T), { n: 2, avgPct: -5 }, "the 25 h old one is out, the switch keeps the rest");
  assert.deepEqual(paperDayAvg(b, "other", T), { n: 0, avgPct: null });
  bookCopy(b, { kind: "paperCopy", wallet: "R", pct: 4900, at: T, day: d }, d);
  assert.equal(paperDayAvg(b, "R", T).avgPct, 300, "a 50x runner counts as +300%, as in the replay");
});
