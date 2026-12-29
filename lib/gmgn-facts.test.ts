import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { parseFacts, rowSignal, type RowFacts, gmgnTurn } from "./gmgn-facts.ts";

const RAW = JSON.parse(readFileSync(new URL("./fixtures/gmgn-token-facts.json", import.meta.url), "utf8"));

test("GMGN token info and holders parse into coin facts", () => {
  const f = parseFacts(RAW.info, RAW.holders);
  assert.equal(f.createdAt, 1792242336000);
  assert.equal(f.top10Pct, 18.54);
  assert.equal(f.devStatus, "creator_close");
  assert.equal(f.imageDup, 8);
  // The pool row (addr_type 2, 77.6% of supply) is left out of every share.
  assert.equal(f.bundlerPct, 7.11);
  assert.equal(f.sniperPct, 0); // the sniper sold out
  assert.equal(f.ratPct, 2);
  assert.equal(f.freshPct, 2);
  assert.equal(f.smartDegens, 1);
});

test("missing GMGN fields are null, not 0", () => {
  const f = parseFacts({}, null);
  assert.equal(f.createdAt, null);
  assert.equal(f.holders, null);
  assert.equal(f.top10Pct, null);
  assert.equal(f.bundlerPct, null);
  assert.equal(f.smartDegens, null);
});


test("row signal: each reason counts once, the score clips at ±2, unknowns count for nothing", () => {
  const none: RowFacts = { wallet: null, others: 0, grad: null, holders: null, ageMin: null, sniperPct: null, smartDegens: null };
  assert.deepEqual(rowSignal(none), { score: 0, reasons: [] });
  const keys = (f: Partial<RowFacts>) => rowSignal({ ...none, ...f }).reasons.map((r) => `${r.good ? "+" : "-"}${r.key}`);
  assert.deepEqual(keys({ wallet: { n: 5, avgPct: 6 } }), ["+form"]);
  assert.deepEqual(keys({ wallet: { n: 4, avgPct: 50 } }), [], "under 5 round trips: no form yet");
  assert.deepEqual(keys({ wallet: { n: 9, avgPct: -6 }, holders: 49, ageMin: 1.5, sniperPct: 10 }), ["-form", "-holders", "-age", "-snipers"]);
  assert.deepEqual(keys({ others: 2, grad: true, smartDegens: 1, holders: 50, ageMin: 2, sniperPct: 9 }), ["+others", "+grad", "+smart"]);
  assert.equal(rowSignal({ ...none, wallet: { n: 9, avgPct: -6 }, holders: 1, ageMin: 0, sniperPct: 40 }).score, -2);
  assert.equal(rowSignal({ ...none, others: 3, grad: true, smartDegens: 2 }).score, 2);
  assert.equal(rowSignal({ ...none, grad: true, sniperPct: 12 }).score, 0);
});

test("gmgnTurn: at most 5 units in any window, in order, and no wait once it is quiet", () => {
  const calls = [["track", "kol"], ["track", "smartmoney"], ["token", "info"], ["token", "holders"], ["token", "info"], ["some", "new"]];
  let sent: ReturnType<typeof gmgnTurn>["sent"] = [];
  const at = calls.map((args) => {
    const turn = gmgnTurn(sent, args, 10_000);
    sent = turn.sent;
    return turn.at - 10_000;
  });
  // The three 1-unit calls go at once; holders waits for a window of its own, and so does what follows it.
  assert.deepEqual(at, [0, 0, 0, 2_000, 4_000, 4_000]);
  const later = gmgnTurn(sent, ["token", "holders"], 60_000);
  assert.deepEqual([later.at, later.sent.length], [60_000, 1]);
});
