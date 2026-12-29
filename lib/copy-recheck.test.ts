import assert from "node:assert/strict";
import test from "node:test";
import { recheckTop, recheckVerdict, validMaxAgeMin, validRecheckSec } from "./copy-recheck.ts";

const base = { capUsd: 15_000, minCapUsd: 10_000, soldOut: false, taken: false };

test("recheck buys only between the min cap and 3x it", () => {
  assert.equal(recheckVerdict(base), "buy");
  assert.equal(recheckVerdict({ ...base, capUsd: 10_000 }), "buy");
  assert.equal(recheckVerdict({ ...base, capUsd: 30_000 }), "buy");
  assert.match(recheckVerdict({ ...base, capUsd: 6_100 }), /still \$6\.1k \(min \$10\.0k\)/);
  assert.match(recheckVerdict({ ...base, capUsd: 41_000 }), /over 3x/);
  assert.match(recheckVerdict({ ...base, capUsd: 25_000, maxCapUsd: 20_000 }), /over the max \$20\.0k/);
  assert.equal(recheckVerdict({ ...base, capUsd: 15_000, maxCapUsd: 20_000 }), "buy");
});

test("recheck gives up when sold out, taken, off or off its curve", () => {
  assert.match(recheckVerdict({ ...base, soldOut: true }), /sold out/);
  assert.match(recheckVerdict({ ...base, taken: true }), /already/);
  assert.match(recheckVerdict({ ...base, minCapUsd: 0 }), /off/);
  assert.match(recheckVerdict({ ...base, capUsd: null }), /no market cap/);
});

test("desk age limit: 0 or whole minutes up to a day", () => {
  for (const ok of [0, 1, 120, 1_440]) assert.equal(validMaxAgeMin(ok), true, String(ok));
  for (const bad of [-1, 1_441, 1.5, NaN, "120", null, ""]) assert.equal(validMaxAgeMin(bad), false, String(bad));
});

test("desk delay: 0 or 5-60 whole seconds", () => {
  for (const ok of [0, 5, 12, 60]) assert.equal(validRecheckSec(ok), true, String(ok));
  for (const bad of [-1, 3, 61, 12.5, NaN, "12", null]) assert.equal(validRecheckSec(bad), false, String(bad));
});

test("recheck band top: 3x the min, or the max cap when lower", () => {
  assert.equal(recheckTop(10_000), 30_000);
  assert.equal(recheckTop(10_000, 20_000), 20_000);
  assert.equal(recheckTop(10_000, 50_000), 30_000);
});
