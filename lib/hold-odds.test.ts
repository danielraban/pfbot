import assert from "node:assert/strict";
import test from "node:test";
import { holdOdds, holdOddsText } from "./hold-odds.ts";

test("holdOdds picks the latest checkpoint passed and the pct band", () => {
  assert.equal(holdOdds(50, 90)?.atSec, 60);
  assert.equal(holdOdds(50, 90)?.higherPct, 78);
  assert.equal(holdOdds(-20, 30)?.band, "≤ −20%");
  assert.equal(holdOdds(-19.9, 30)?.band, "−20..0%");
  assert.equal(holdOdds(250, 400)?.atSec, 300);
  assert.equal(holdOddsText(holdOdds(50, 90)!), "78% higher · med +25%");
});

test("holdOdds says nothing when too early, too late, past the stop or thin", () => {
  assert.equal(holdOdds(10, 5), null);
  assert.equal(holdOdds(10, 601), null);
  assert.equal(holdOdds(-60, 60), null);
  assert.equal(holdOdds(150, 20), null); // > +100% at 10-30 s: under 30 copies
  assert.equal(holdOdds(null, 60), null);
});
