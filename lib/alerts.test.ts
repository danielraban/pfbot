import assert from "node:assert/strict";
import { test } from "node:test";
import { activeAlerts, newEvents, sellingSince, type AlertInput } from "./alerts.ts";

const NOW = 1_000_000_000;
const base: AlertInput = { positions: [], buys: [], exits: [], lossToday: 0, maxDailyLossSol: 5, txStream: true };
const keys = (s: Partial<AlertInput>, since = new Map<string, number>(), now = NOW) => activeAlerts({ ...base, ...s }, now, since).map((a) => a.key);
const exit = (o: object) => ({ at: NOW, mint: "M", symbol: "S", reason: "stop loss", pct: -35, ok: true, note: "", ...o });

test("nothing wrong, nothing shown", () => assert.deepEqual(keys({}), []));

test("loss limit and a dead stream show; an unused stream does not", () => {
  const down = sellingSince(new Map(), [], NOW - 20_000, true);
  assert.deepEqual(keys({ lossToday: 5, txStream: false }, down), ["loss", "stream"]);
  assert.deepEqual(keys({ txStream: null }), []);
});

test("a stream down under 20 s (a resubscribe after a wallet change) does not show", () => {
  const since = sellingSince(new Map(), [], NOW - 5_000, true);
  assert.deepEqual(keys({ txStream: false }, since), []);
  // Kept across polls while down, dropped once it is back.
  assert.equal(sellingSince(since, [], NOW, true).get("stream"), NOW - 5_000);
  // Back up: forgotten, so a normal resubscribe 40 s later starts from zero (down 5 s, up 40 s, down 1 s).
  const up = sellingSince(since, [], NOW, false);
  assert.equal(up.has("stream"), false);
  const again = sellingSince(sellingSince(up, [], NOW + 40_000, true), [], NOW + 41_000, true);
  assert.deepEqual(keys({ txStream: false }, again, NOW + 41_000), []);
});

test("a stream that died on its own 3 times in 10 min shows, even while up between drops", () => {
  assert.deepEqual(keys({ txStreamDrops: 2 }), []);
  assert.deepEqual(keys({ txStreamDrops: 3 }), ["stream"]);
  assert.deepEqual(keys({ txStream: null, txStreamDrops: 5 }), [], "not in use");
  const down = sellingSince(new Map(), [], NOW - 20_000, true);
  assert.deepEqual(activeAlerts({ ...base, txStream: false, txStreamDrops: 3 }, NOW, down).map((a) => a.text.slice(0, 26)), ["Copy tx stream is down: of"], "one alert, down wins");
});

test("failed sells: one alert per coin with the tries, gone once old or sold", () => {
  const sellErrors = [{ at: NOW - 2000, mint: "M", error: "old" }, { at: NOW - 1000, mint: "M", error: "rate limit (429)" }];
  const [a] = activeAlerts({ ...base, sellErrors }, NOW, new Map());
  assert.match(a!.text, /2 tries.*rate limit/);
  assert.deepEqual(keys({ sellErrors }, new Map(), NOW + 301_000), []);
  assert.deepEqual(keys({ sellErrors, exits: [exit({ at: NOW - 500 })] }), []);
  assert.deepEqual(keys({ exits: [exit({ ok: false })] }), ["sell:M"]);
});

test("a sell going out is stuck only after 30 s, and the clock resets once it stops", () => {
  const positions = [{ mint: "M", symbol: "S", selling: true }];
  const since = sellingSince(new Map(), positions, NOW);
  assert.deepEqual(keys({ positions }, since, NOW + 29_000), []);
  assert.deepEqual(keys({ positions }, sellingSince(since, positions, NOW + 31_000), NOW + 31_000), ["stuck:M"]);
  assert.equal(sellingSince(since, [{ ...positions[0]!, selling: false }], NOW).size, 0);
});

test("events ring once, never for history on the first poll", () => {
  const buy = { at: NOW, mint: "M", symbol: "S", ok: true, note: "" };
  const next = { ...base, buys: [buy], exits: [exit({})] };
  assert.deepEqual(newEvents(null, next), []);
  assert.deepEqual(newEvents(base, next).map((e) => e.kind), ["bought", "stop"]);
  assert.deepEqual(newEvents(next, next), []);
  assert.deepEqual(newEvents(base, { ...base, buys: [{ ...buy, ok: false }] }), []);
  assert.equal(newEvents(base, { ...base, exits: [exit({ reason: "take profit", pct: 200 })] })[0]!.text, "Sold S: +200.0%");
});

test("a position never priced for 20 s raises a blind alert", () => {
  const p = { mint: "M", symbol: "S", selling: false };
  assert.deepEqual(keys({ positions: [{ ...p, unpricedMs: 19_000 }] }), []);
  assert.deepEqual(keys({ positions: [{ ...p, unpricedMs: 21_000 }] }), ["blind:M"]);
  assert.deepEqual(keys({ positions: [{ ...p, unpricedMs: 0 }] }), []);
});
