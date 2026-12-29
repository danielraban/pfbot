import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { parseFacts } from "./gmgn-facts.ts";
import { parseSolSecurity, runOdds, safetyGrade, type SafetyIn } from "./legit-pure.ts";

const RAW = JSON.parse(readFileSync(new URL("./fixtures/gmgn-sol-legit.json", import.meta.url), "utf8"));
const facts = parseFacts(RAW.info, null);
const security = parseSolSecurity(RAW.security);
const keys = (x: SafetyIn) => safetyGrade(x).flags.map((f) => `${f.level}:${f.key}`);

test("GMGN Sol bodies parse: dev history and security", () => {
  assert.equal(facts.devCoins, 5110);
  assert.equal(facts.devGrads, 29);
  assert.equal(facts.devHoldPct, 0);
  assert.deepEqual(security, { mintRenounced: true, freezeRenounced: true, honeypot: false, buyTaxPct: 0, sellTaxPct: 0 });
});

test("safety: real coin is caution for the mass launcher only; holders unread are unknown, not passes", () => {
  const out = safetyGrade({ facts, security, name: "first", site: null });
  assert.equal(out.grade, "caution");
  assert.deepEqual(out.flags.map((f) => f.key), ["dev"]);
  assert.deepEqual(out.unknown, ["bundlers", "snipers"]);
});

test("safety: danger flags", () => {
  const base = { facts: { ...facts, devCoins: 3 }, security, name: "first" as const, site: null };
  assert.equal(safetyGrade(base).grade, "ok");
  assert.deepEqual(keys({ ...base, security: { ...security, freezeRenounced: false } }), ["danger:freeze"]);
  assert.deepEqual(keys({ ...base, security: { ...security, mintRenounced: false, sellTaxPct: 25 } }), ["danger:mint", "danger:tax"]);
  assert.deepEqual(keys({ ...base, facts: { ...facts, devCoins: 12, devGrads: 0 } }), ["danger:dev"]);
  assert.deepEqual(keys({ ...base, name: "vamp" }), ["danger:name"]);
  assert.deepEqual(keys({ ...base, site: "cheap", facts: { ...facts, devCoins: 3, top10Pct: 55 } }), ["caution:top 10", "caution:site"]);
});

test("safety: nothing read gives no flags but every check unknown", () => {
  const out = safetyGrade({ facts: null, security: null, name: null, site: null });
  assert.equal(out.flags.length, 0);
  assert.equal(out.grade, "unchecked");
  assert.deepEqual(out.unknown, ["mint", "freeze", "honeypot", "tax", "name", "dev history", "dev hold", "top 10", "bundlers", "snipers"]);
  assert.equal(parseSolSecurity({ can_not_sell: 1 }).honeypot, true);
});

test("run odds: graduated old coin scores +1 with its replay row", () => {
  const out = runOdds(facts, facts.createdAt! + 60 * 60_000);
  assert.deepEqual(out.reasons.map((r) => r.key), ["grad"]);
  assert.equal(out.score, 1);
  assert.ok(out.replay && out.replay.n > 0);
});
