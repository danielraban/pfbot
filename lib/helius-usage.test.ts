import assert from "node:assert/strict";
import { test } from "node:test";
import { heliusUsage, parseUsage } from "./helius-usage.ts";

const reply = (used: number, prepaidLeft = 0, prepaidUsed = 0) => ({
  creditsRemaining: Math.max(0, 1000 - (used - prepaidUsed)),
  creditsUsed: used,
  prepaidCreditsRemaining: prepaidLeft,
  prepaidCreditsUsed: prepaidUsed,
  creditCycle: { start: "2026-04-01", end: "2026-05-01" },
  subscriptionDetails: { creditsLimit: 1000, plan: "developer" },
  credits: { rpc: 100, das: 300, webhooks: 0, laserstreamWebsocket: 200 },
});
const mid = Date.parse("2026-04-16");

test("parseUsage: pace, days left, biggest consumers first", () => {
  const u = parseUsage(reply(400), mid)!;
  assert.equal(u.projected, 800);
  assert.equal(u.short, false);
  assert.equal(u.daysLeft, 15);
  assert.deepEqual(u.top.map((t) => t.name), ["DAS", "Websockets", "RPC"]);
});

test("parseUsage: short once the pace passes the plan plus prepaid credits", () => {
  assert.equal(parseUsage(reply(600), mid)!.short, true);
  assert.equal(parseUsage(reply(600, 200), mid)!.short, false);
  assert.equal(parseUsage(reply(1100, 1100, 100), mid)!.short, false, "prepaid already spent still counts");
});

test("parseUsage: the first hours count as a day; a reply without its figures is null", () => {
  assert.equal(parseUsage(reply(10), Date.parse("2026-04-01T01:00:00Z"))!.projected, 300);
  assert.equal(parseUsage({}, mid), null);
  assert.equal(parseUsage(null, mid), null);
});

test("heliusUsage: key in the header only; a failure is an error, not a throw", async (t) => {
  const calls: { url: string; key: string }[] = [];
  let status = 403;
  t.mock.method(globalThis, "fetch", async (url: string, init: { headers: Record<string, string> }) => {
    calls.push({ url, key: init.headers["X-Api-Key"]! });
    return status === 403 ? Response.json({ message: "Admin API not enabled for this project" }, { status }) : Response.json(reply(400));
  });
  assert.deepEqual(await heliusUsage("p", "secret"), { error: "Admin API not enabled for this project" });
  status = 200;
  assert.ok("usage" in (await heliusUsage("p", "secret")), "a failure is not kept");
  await heliusUsage("p", "secret");
  assert.equal(calls.length, 2, "a good read is kept");
  assert.ok(calls.every((c) => c.key === "secret" && !c.url.includes("secret")));
});
