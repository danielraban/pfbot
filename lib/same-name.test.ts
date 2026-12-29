import assert from "node:assert/strict";
import { test } from "node:test";
import { oldNames, sameName, siteSays, tickerKey, unknownName, withSite, xAccount } from "./same-name.ts";

const ME = "So1MeMeMeMeMeMeMeMeMeMeMeMeMeMeMeMeMeMeMepump";
const DAY = 86_400;
const T = 1_797_000_000;
type X = { address?: string; symbol?: string; at?: number; holders?: number; cap?: number; liq?: number; x?: string; site?: string };
const coin = (c: X) => ({ address: c.address ?? "Other1", name: c.symbol ?? "Frog", symbol: c.symbol ?? "FROG", creation_timestamp: c.at ?? T, holder_count: c.holders ?? 500, mcp: String(c.cap ?? 20_000), liquidity: String(c.liq ?? 10_000), token_link: { twitter_username: c.x ?? "", website: c.site ?? "" } });
const check = (me: X, ...others: X[]) => sameName({ coins: [coin({ ...me, address: ME }), ...others.map(coin)] }, ME);

test("first: only newer coins, or older ones nobody holds", () => {
  const s = check({}, { at: T + 60 }, { at: T - 60, holders: 12 });
  assert.deepEqual([s.label, s.newer, s.rivals.length], ["first", 1, 0]);
  assert.equal(check({}, { at: T - DAY, symbol: "FROGGY" }).label, "first");
});

test("vamp: an older coin days ahead with more holders", () => {
  const s = check({ holders: 100 }, { at: T - 3 * DAY, holders: 900 });
  assert.equal(s.label, "vamp");
  assert.equal(s.why, "older coin with this name: 3 d older, 900 holders");
  // A fresh pair: 25 holders is a rival to a coin with 10.
  assert.equal(check({ holders: 10 }, { at: T - 300, holders: 25 }).label, "vamp");
});

test("reused: a long-dead small coin, or an old big one this coin has outgrown", () => {
  assert.equal(check({ holders: 100 }, { at: T - 90 * DAY, holders: 900, cap: 8_000 }).label, "reused");
  assert.equal(check({ holders: 100, cap: 20_000 }, { at: T - 90 * DAY, holders: 900, cap: 500_000 }).label, "vamp");
  assert.equal(check({ holders: 100, cap: 2_400_000 }, { at: T - 90 * DAY, holders: 900, cap: 500_000 }).label, "reused");
  assert.equal(check({ holders: 100, cap: 20_000 }, { at: T - 90 * DAY, holders: 900, cap: 500_000, liq: 10 }).label, "reused");
});

test("the same X account or website as an older coin is a vamp; a shared post or a tiny squatter is not", () => {
  const old = { at: T - 90 * DAY, holders: 400 };
  assert.match(check({ x: "Frog_sol" }, { ...old, x: "https://x.com/frog_sol?s=11" }).why, /^same X account/);
  assert.match(check({ site: "https://frog.com/" }, { ...old, site: "https://www.frog.com" }).why, /^same website/);
  assert.equal(check({ x: "cz_binance/status/123" }, { ...old, x: "cz_binance/status/123" }).label, "reused");
  assert.equal(check({ x: "frog_sol", holders: 5_000 }, { ...old, x: "frog_sol" }).label, "reused");
});

test("leader: a newer coin with far more holders is pointed at", () => {
  assert.equal(check({ holders: 100 }, { address: "New1", at: T + 60, holders: 3_000, cap: 90_000 }).leader?.address, "New1");
  assert.equal(check({ holders: 100 }, { at: T + 60, holders: 36_000, cap: 4_000 }).leader, null);
  assert.equal(check({ holders: 100 }, { at: T + 60, holders: 150, cap: 90_000 }).leader, null);
});

test("no list, or a coin GMGN does not list, is unknown and never first", () => {
  assert.equal(sameName(null, ME).label, "unknown");
  assert.equal(sameName({ coins: [] }, ME).label, "unknown");
  assert.equal(sameName({ coins: [coin({})] }, ME).label, "unknown");
  assert.equal(unknownName("x").label, "unknown");
});

test("no launch time (0) is unknown, not a pass: an undated big coin may be the original", () => {
  assert.equal(check({ at: 0 }).label, "unknown");
  assert.equal(check({ holders: 100 }, { at: 0, holders: 900_000 }).label, "unknown");
  assert.equal(check({ holders: 100 }, { at: 0, holders: 30 }).label, "first");
  assert.equal(check({ holders: 100 }, { at: 0, holders: 900_000 }, { at: T - DAY, holders: 900 }).label, "vamp");
});

test("tickers in any script, and BNB addresses in any case", () => {
  assert.equal(tickerKey("$U B-C"), "ubc");
  assert.notEqual(tickerKey("善绵绵"), tickerKey("豆豆"));
  assert.ok(tickerKey("🛡️"));
  const bnb = `0x${"aB".repeat(20)}`;
  assert.equal(sameName({ coins: [coin({ address: bnb.toLowerCase() })] }, bnb).label, "first");
});

test("xAccount: accounts only", () => {
  assert.deepEqual(["@Frog", "https://twitter.com/Frog/", "frog?s=11"].map((l) => xAccount(l).account), ["frog", "frog", "frog"]);
  for (const l of ["i/communities/1", "https://x.com/search?q=frog", "frog/status/1"]) assert.deepEqual(xAccount(l), { account: null, linked: true });
  assert.deepEqual(xAccount(""), { account: null, linked: false });
});

test("the site: names this coin, an older one, both, or only strangers", () => {
  const rivals = [{ address: "Riva1Riva1Riva1Riva1Riva1Riva1Riva1Riva1pump" }];
  assert.equal(siteSays(`<p>CA: ${ME}</p>`, ME, rivals), "this");
  assert.equal(siteSays(`CA ${rivals[0]!.address}`, ME, rivals), "rival");
  assert.equal(siteSays(`${ME} ${rivals[0]!.address}`, ME, rivals), "both");
  assert.equal(siteSays("wallet DjBwcq6URyjWfVqjmdXnHsvDg9BdKCA7UKmZipKRxojo", ME, rivals), "none");
  const tied = check({ site: "https://frog.com" }, { at: T - 90 * DAY, holders: 400, site: "https://frog.com" });
  assert.equal(withSite(tied, "this").label, "reused");
  assert.equal(withSite(tied, "both").label, "vamp");
  assert.equal(withSite(check({}), "rival").label, "vamp");
  // Listing its own address does not clear a copy of a bigger coin: anyone can make a site.
  assert.equal(withSite(check({ holders: 100, site: "https://frog2.com" }, { at: T - DAY, holders: 900 }), "this").label, "vamp");
});

test("oldNames: the X account's earlier names, not its present one", () => {
  const row = (twitter_username: string, rename_timestamp: number) => ({ twitter_username, rename_timestamp });
  assert.deepEqual(oldNames({ dev: { twitter_name_change_history: [row("pup", 1), row("santa", 9), row("elf", 5), row("Santa", 3)] } }), ["elf", "pup"]);
  assert.deepEqual(oldNames(null), []);
});
