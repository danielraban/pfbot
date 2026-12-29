import assert from "node:assert/strict";
import test from "node:test";
import { parseCallerStats } from "./gmgn-callouts.ts";

test("caller stats read the 7d and 30d summary", () => {
  const s = parseCallerStats({ summary: { "7d": { total_calls: 461, avg_multiplier: "2.95", best_multiplier: "33.9", hit_2x_count: 164 } } });
  assert.deepEqual(s.d7, { calls: 461, avgX: 2.95, bestX: 33.9, hit2x: 164 });
  assert.equal(s.d30, null);
});

test("banUntil: waits out GMGN's stated ban, 60 s for a bare 429, nothing for other errors or our own cap", async () => {
  const { banUntil } = await import("./gmgn-facts.ts");
  const msg = "HTTP 429 code=429 error=RATE_LIMIT_BANNED message=IP is temporarily banned. Rate limit resets at 2026-11-26 15:28:30 GMT+00:00 (~123s remaining).";
  assert.equal(banUntil(msg, 1000), 1000 + 128_000);
  assert.equal(banUntil("rate limit (429)", 1000), 61_000);
  assert.equal(banUntil("token not found", 1000), null);
  assert.equal(banUntil("display reads capped at 20 a minute, kept for trading", 1000), null);
  assert.equal(banUntil("GMGN rate limit (429): waiting 40 s for the ban to lift, nothing sent", 1000), null);
});
