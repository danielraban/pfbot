import assert from "node:assert/strict";
import { test } from "node:test";

import { copyMaxPrice, curveQuoteCap, quotedCapSol, nameWave, poolCapSol, vaultTick, holderOwners, curveComplete, curveMayhem, curveNonSol, holderMiss, curveProgress, fetchableUrl, marketCapSolFromCurve, mintsToPoll, parseCap, parseCreate, poolBoost, addEnd, addStart, snipeRowFromInfo, nameKey, snipeAddDue, warnings, isJ7Uri, vampOf, launchLabCap } from "./launches.ts";
import { copiedPct, kolHoldStats, parseKolTrades } from "./kols.ts";
import { holderShares, noSells, parseDexFlow, parseGtInfo } from "./intel.ts";
import { formatUnits, solToLamports, toUnits } from "./money.ts";
import { senderEndpoint, senderPingUrl } from "./sender-url.ts";

test("parseCreate keeps pump creates and drops everything else", () => {
  const raw = JSON.stringify({
    txType: "create",
    pool: "pump",
    mint: "Mint111",
    name: "Alpha",
    symbol: "ALP",
    solAmount: 1.5,
    is_mayhem_mode: false,
  });
  const row = parseCreate(raw, 1_000);
  assert.equal(row?.mint, "Mint111");
  assert.equal(row?.devBuySol, 1.5);
  assert.equal(row?.marketCapSol, 0);
  assert.equal(row?.mayhem, false);
  assert.equal(row?.creator, undefined);
  // DEV_WATCH reads the dev from PumpPortal's traderPublicKey.
  assert.equal(parseCreate(JSON.stringify({ txType: "create", pool: "pump", mint: "M", name: "n", symbol: "s", traderPublicKey: "5YRgrP" }), 1)?.creator, "5YRgrP");
  assert.equal(parseCreate(JSON.stringify({ txType: "create", pool: "bonk", mint: "x" }), 1), null);
  assert.equal(parseCreate("not json", 1), null);
});

test("warnings flag mayhem, a large dev buy, and a reused name", () => {
  const earlier = [{ name: "Alpha", ts: 0 }];
  assert.deepEqual(
    warnings({ name: " alpha ", devBuySol: 3, mayhem: true, ts: 60_000 }, earlier),
    ["mayhem", "dev buy 3 SOL", "name reused"],
  );
  assert.deepEqual(
    warnings({ name: "Alpha", devBuySol: 0.2, mayhem: false, ts: 11 * 60 * 1000 }, earlier),
    [],
  );
});

test("market cap parses from creates, trades and the curve", () => {
  const created = parseCreate(
    JSON.stringify({ txType: "create", pool: "pump", mint: "M", name: "N", symbol: "S", marketCapSol: 28 }),
    1,
  );
  assert.equal(created?.marketCapSol, 28);
  const cap = parseCap(JSON.stringify({ txType: "buy", pool: "pump", mint: "M", marketCapSol: 310 }));
  assert.deepEqual(cap, { mint: "M", marketCapSol: 310 });
  assert.equal(parseCap(JSON.stringify({ txType: "create", mint: "M", marketCapSol: 1 })), null);
  // A fresh curve: 30 virtual SOL against 1.073B virtual tokens, 1B supply, is about 27.96 SOL.
  const buf = new Uint8Array(48);
  const bufView = new DataView(buf.buffer);
  bufView.setBigUint64(8, 1_073_000_000_000_000n, true);
  bufView.setBigUint64(16, 30_000_000_000n, true);
  bufView.setBigUint64(40, 1_000_000_000_000_000n, true);
  assert.equal(marketCapSolFromCurve(buf)?.toFixed(2), "27.96");
  // Further along, cap grows faster than virtual SOL: 60 SOL against 536.5M tokens is about 111.8 SOL.
  bufView.setBigUint64(8, 536_500_000_000_000n, true);
  bufView.setBigUint64(16, 60_000_000_000n, true);
  assert.equal(marketCapSolFromCurve(buf)?.toFixed(1), "111.8");
  assert.equal(marketCapSolFromCurve(new Uint8Array(8)), null);
  // Graduated (complete flag at byte 48): no curve price, even with reserves left in the account.
  const done = new Uint8Array(49);
  done.set(buf.subarray(0, 48));
  done[48] = 1;
  assert.equal(marketCapSolFromCurve(done), null);
});

test("logos rewrite dead ipfs gateways and drop anything else", () => {
  assert.equal(
    fetchableUrl("https://ipfs.io/ipfs/bafybeigid"),
    "https://gateway.pinata.cloud/ipfs/bafybeigid",
  );
  assert.equal(fetchableUrl("ipfs://bafybeigid"), "https://gateway.pinata.cloud/ipfs/bafybeigid");
  assert.equal(
    fetchableUrl("https://copper.mypinata.cloud/ipfs/QmABC"),
    "https://gateway.pinata.cloud/ipfs/QmABC",
  );
  assert.equal(fetchableUrl("https://example.com/a.png"), "https://example.com/a.png");
  assert.equal(fetchableUrl("javascript:alert(1)"), null);
});

test("a finished curve has no quote reserve left", () => {
  const data = new Uint8Array(64);
  const view = new DataView(data.buffer);
  view.setBigUint64(8, 1_000_000_000_000_000n, true);
  view.setBigUint64(16, 30_000_000_000n, true);
  view.setBigUint64(40, 1_000_000_000_000_000n, true);
  assert.equal(marketCapSolFromCurve(data), 30);
  assert.equal(curveComplete(data), false);
  data[48] = 1;
  view.setBigUint64(16, 0n, true);
  assert.equal(marketCapSolFromCurve(data), null);
  assert.equal(curveComplete(data), true);
  assert.equal(curveProgress(data), 100);
  const open = new Uint8Array(64);
  const openView = new DataView(open.buffer);
  openView.setBigUint64(32, 42_500_000_000n, true);
  assert.equal(curveProgress(open), 50);
  const pool = new Uint8Array(261);
  assert.equal(poolBoost(pool), false);
  pool[245] = 1;
  assert.equal(poolBoost(pool), true);
});

test("mintsToPoll reads saved mints before the tape fills the cap", () => {
  assert.deepEqual(mintsToPoll(["tape"], ["saved", "tape"]), ["saved", "tape"]);
  assert.deepEqual(mintsToPoll(["a", "b"], ["saved"], 2), ["saved", "a"]);
});

test("KOL parser keeps both sides and names the wallet", () => {
  const trades = parseKolTrades({
    list: [
      { side: "sell", transaction_hash: "s", base_address: "MintS", amount_usd: 10, timestamp: 1 },
      {
        side: "buy",
        transaction_hash: "b",
        base_address: "MintB",
        amount_usd: "1500",
        price_usd: "0.0001",
        timestamp: 1_700_000_000,
        maker: "So1aNaWa11etAddress111111111111111111111",
        maker_info: { twitter_username: "kolname" },
        base_token: { symbol: "DOG", hot_level: 2 },
      },
      { side: "swap", transaction_hash: "x", base_address: "M" },
    ],
  });
  assert.deepEqual(trades.map((t) => t.side), ["sell", "buy"]);
  assert.equal(trades[1]?.symbol, "DOG");
  assert.equal(trades[1]?.who, "kolname");
  assert.equal(trades[1]?.usd, 1500);
  assert.equal(trades[1]?.priceUsd, 0.0001);
  assert.equal(trades[1]?.hot, 2);
  assert.equal(trades[1]?.ts, 1_700_000_000_000);
});

test("KOL hold stats pair a buy with its sell, per wallet", () => {
  const t = (tx: string, maker: string, side: "buy" | "sell", sec: number, priceUsd: number) => ({
    tx, mint: "M", symbol: "DOG", side, usd: 100, priceUsd, maker, who: maker, ts: sec * 1000, hot: 0,
  });
  const trades = [
    t("1", "a", "buy", 0, 1),
    t("2", "b", "buy", 10, 1.2),
    t("3", "a", "sell", 42, 0.9),
    t("4", "c", "sell", 50, 0.8),
  ];
  const stats = kolHoldStats([...trades, t("5", "a", "buy", 100, 1), t("6", "a", "sell", 110, 2)]);
  assert.equal(stats[0]?.who, "a");
  assert.equal(stats[0]?.closed, 2);
  assert.equal(stats[0]?.medianHoldSec, 26);
  assert.equal(stats[0]?.winRate, 0.5);
  assert.equal(stats[0]?.priced, 2);
  assert.equal(stats[0]?.avgPnlPct, 45);
  assert.equal(stats[0]?.copyPct?.toFixed(2), "29.32");
  assert.equal(copiedPct(10).toFixed(2), "-2.50");
  assert.equal(copiedPct(32).toFixed(2), "17.50");
});

test("solToLamports parses whole and fractional SOL", () => {
  assert.equal(solToLamports("1"), 1_000_000_000n);
  assert.equal(solToLamports("0.05"), 50_000_000n);
  assert.equal(solToLamports("0.000000001"), 1n);
  assert.equal(formatUnits(1_500_000n, 6), "1.5");
  assert.throws(() => solToLamports("0.1234567891"), /decimal/);
  assert.throws(() => solToLamports("1e-3"), /number/);
});

test("senderEndpoint adds the key once and the cheap path under 0.001 SOL", () => {
  const max = senderEndpoint("https://sender.helius-rpc.com/fast", "abc", 1_000_000);
  assert.equal(max, "https://sender.helius-rpc.com/fast?api-key=abc");
  const cheap = senderEndpoint("https://sender.helius-rpc.com/fast?api-key=abc", "zzz", 5_000);
  assert.equal(cheap, "https://sender.helius-rpc.com/fast?api-key=abc&swqos_only=true");
  assert.equal(senderPingUrl("https://sender.helius-rpc.com/fast?api-key=abc"), "https://sender.helius-rpc.com/", "bare origin, key dropped");
  // Plain-http regional endpoint: never add the key.
  assert.equal(senderEndpoint("http://lon-sender.helius-rpc.com/fast", "abc", 1_000_000), "http://lon-sender.helius-rpc.com/fast");
});

test("holders count each wallet with a balance once", () => {
  const owners = holderOwners([
    { owner: "a", amount: 5 },
    { owner: "a", amount: 1 },
    { owner: "b", amount: 0 },
    { owner: "c", amount: "12" },
    null,
  ]);
  assert.equal(owners.size, 2);
  assert.equal(holderOwners("nope").size, 0);
});

test("dex flow keeps the deepest pair", () => {
  const flows = parseDexFlow({
    pairs: [
      { baseToken: { address: "M" }, txns: { m5: { buys: 2, sells: 1 } }, liquidity: { usd: 10 } },
      {
        baseToken: { address: "M" },
        txns: { m5: { buys: 30, sells: 10 }, h1: { buys: 90, sells: 0 } },
        volume: { m5: 100, h1: 12_000 },
        liquidity: { usd: 5_000 },
      },
    ],
  });
  assert.equal(flows.length, 1);
  assert.equal(flows[0]?.buys5m, 30);
  assert.equal(noSells(flows[0]), true);
});

test("GT info reads pump coins with no holder count yet", () => {
  const info = parseGtInfo({
    data: {
      attributes: {
        holders: { count: null, distribution_percentage: null },
        developer_holding_percentage: "3.46",
        mint_authority: "no",
        twitter_handle: "Proj/status/123",
      },
    },
  });
  assert.deepEqual(info, { holders: null, top10Pct: null, devPct: 3.46, ca: true, xHandle: "Proj" });
  assert.equal(parseGtInfo({ errors: [] }), null);
});

test("holder shares skip the curve account", () => {
  const shares = holderShares(
    [
      { address: "curve", amount: "800" },
      { address: "a", amount: "50" },
      { address: "b", amount: "30" },
    ],
    "1000",
    new Set(["curve"]),
  );
  assert.deepEqual(shares, { topWalletPct: 5, top10Pct: 8 });
  assert.equal(holderShares([{ address: "curve", amount: "1" }], "1000", new Set(["curve"])), null);
});

test("curveMayhem reads the flag after the creator", () => {
  const data = new Uint8Array(166);
  assert.equal(curveMayhem(data), false);
  data[81] = 1;
  assert.equal(curveMayhem(data), true);
  assert.equal(curveMayhem(new Uint8Array(81)), false);
});

test("a curve priced in another token is not a SOL curve", () => {
  const legacy = new Uint8Array(82);
  assert.equal(curveNonSol(legacy), false);
  const curve = new Uint8Array(166);
  assert.equal(curveNonSol(curve), false); // zero quote mint: legacy SOL
  const wsol = "069b8857feab8184fb687f634618c035dac439dc1aeb3b5598a0f00000000001";
  curve.set(wsol.match(/../g)!.map((h) => parseInt(h, 16)), 83);
  assert.equal(curveNonSol(curve), false);
  // 3ZLekZYq…, the quote mint on Czuy8c… and ExCn3Y…
  const other = "26002dd72796cb04c14931f56173115c7cef06664f0902ffec3d665777e6d66b";
  curve.set(other.match(/../g)!.map((h) => parseInt(h, 16)), 83);
  assert.equal(curveNonSol(curve), true);
});

test("holder check blocks concentrated coins and devs who already sold", () => {
  const ok = { topWalletPct: 4, top10Pct: 22, devPct: 2, devBuySol: 1 };
  assert.equal(holderMiss(ok), null);
  assert.equal(holderMiss({ ...ok, top10Pct: 41 }), "top10 41%");
  assert.equal(holderMiss({ ...ok, topWalletPct: 12 }), "top wallet 12.0%");
  assert.equal(holderMiss({ ...ok, devPct: 9 }), "dev holds 9.0%");
  assert.equal(holderMiss({ ...ok, devPct: 0 }), "dev already sold");
  assert.equal(holderMiss({ ...ok, devPct: 0, devBuySol: 0 }), null); // dev never bought: nothing to sell
  assert.equal(holderMiss({ ...ok, top10Pct: null }), "holder check unavailable");
});

test("DexScreener's earliest pair creation dates the launch, across all pairs", () => {
  const pair = (dexId: string, created: number, liq: number) => ({
    baseToken: { address: "M" },
    dexId,
    pairCreatedAt: created,
    liquidity: { usd: liq },
    txns: { m5: { buys: 1, sells: 1 } },
  });
  const [row] = parseDexFlow({ pairs: [pair("pumpswap", 2_000, 900), pair("pumpfun", 1_000, 0)] });
  assert.equal(row?.createdAt, 1_000); // the curve pair, though the pool has more liquidity
  assert.equal(row?.liqUsd, 900);
  assert.equal(row?.graduated, true); // a PumpSwap pair exists
  const [curve] = parseDexFlow({ pairs: [{ ...pair("pumpfun", 1_000, 0), priceChange: { m5: 420 }, marketCap: 17_300 }] });
  assert.equal(curve?.graduated, false);
  assert.equal(curve?.chg5m, 420);
  assert.equal(curve?.capUsd, 17_300);
  // No marketCap (a curve priced in WBTC): a pump coin's 1e9 supply at its USD price; any other coin stays unknown.
  const quoted = { ...pair("pumpfun", 1_000, 0), priceUsd: "0.0000042" };
  assert.equal(Math.round(parseDexFlow({ pairs: [{ ...quoted, baseToken: { address: "Xpump" } }] })[0]?.capUsd ?? 0), 4_200);
  assert.equal(parseDexFlow({ pairs: [quoted] })[0]?.capUsd, undefined);
});

test("a curve priced in another coin reports its cap in that coin's raw units", () => {
  const data = new Uint8Array(115);
  const view = new DataView(data.buffer);
  view.setBigUint64(8, 1_000_000_000_000_000n, true); // virtual tokens (raw)
  view.setBigUint64(16, 30_000_000_000n, true); // virtual quote reserves (raw quote units)
  view.setBigUint64(40, 1_000_000_000_000_000n, true); // supply
  data.fill(7, 83, 115); // a quote mint that is not SOL
  const q = curveQuoteCap(data);
  assert.equal(q?.capRaw, 30_000_000_000);
  data.fill(0, 83, 115); // legacy SOL curve
  assert.equal(curveQuoteCap(data), null);
});

test("a non-SOL curve's cap in SOL: 30,000 USD1 at $1 with SOL at $150 is 200 SOL", () => {
  assert.equal(quotedCapSol(30_000_000_000, 6, 1, 150), 200);
});

test("snipeAddDue: adds once a snipe is up enough and still at its high, never past the cap", () => {
  assert.equal(snipeAddDue({ pct: 25, peakPct: 25, adds: 0 }, 20, 1), true);
  assert.equal(snipeAddDue({ pct: 15, peakPct: 15, adds: 0 }, 20, 1), false); // not up enough
  assert.equal(snipeAddDue({ pct: 25, peakPct: 40, adds: 0 }, 20, 1), false); // falling from its high
  assert.equal(snipeAddDue({ pct: 25, peakPct: 25, adds: 1 }, 20, 1), false); // cap reached
  assert.equal(snipeAddDue({ pct: 25, peakPct: 25, adds: 0 }, 0, 1), false); // SNIPE_ADD_PCT=0: off
  assert.equal(snipeAddDue({ pct: null, peakPct: null, adds: 0 }, 20, 1), false);
  // With a 60 s wait, no add yet; at 90 s it is due.
  assert.equal(snipeAddDue({ pct: 50, peakPct: 50, adds: 0, heldMs: 33_000 }, 50, 1, 60_000), false);
  assert.equal(snipeAddDue({ pct: 50, peakPct: 50, adds: 0, heldMs: 90_000 }, 50, 1, 60_000), true);
  // SNIPE_ADD_GAP_SEC: no add within the gap of the last one; off (0) and no add yet both pass
  assert.equal(snipeAddDue({ pct: 50, peakPct: 50, adds: 1, heldMs: 90_000, sinceAddMs: 4_000 }, 10, 3, 60_000, 20_000), false);
  assert.equal(snipeAddDue({ pct: 50, peakPct: 50, adds: 1, heldMs: 90_000, sinceAddMs: 25_000 }, 10, 3, 60_000, 20_000), true);
  assert.equal(snipeAddDue({ pct: 50, peakPct: 50, adds: 1, heldMs: 90_000, sinceAddMs: 4_000 }, 10, 3, 60_000, 0), true);
  assert.equal(snipeAddDue({ pct: 50, peakPct: 50, adds: 0, heldMs: 90_000 }, 10, 3, 60_000, 20_000), true);
});

test("snipe adds: one in flight, at most maxAdds landed, at most maxTries sends", () => {
  const b = { landed: 0, tries: 0, inFlight: false };
  assert.equal(addStart(b, 1, 3), true);
  assert.equal(addStart(b, 1, 3), false); // a tick while it is going out: no second send
  addEnd(b, "failed"); // PumpPack: slippage, nothing bought
  assert.equal(addStart(b, 1, 3), true); // next new high: try again
  addEnd(b, false); // never reached the buy step (another buy going out): not a try
  assert.equal(b.tries, 1);
  assert.equal(addStart(b, 1, 3), true);
  addEnd(b, "ok");
  assert.equal(addStart(b, 1, 3), false); // landed: the add limit is reached for good
  assert.equal(b.landed, 1);
  // Three failed sends: no fourth.
  const c = { landed: 0, tries: 0, inFlight: false };
  for (let i = 0; i < 3; i++) {
    assert.equal(addStart(c, 1, 3), true);
    addEnd(c, "failed");
  }
  assert.equal(addStart(c, 1, 3), false);
  assert.equal(c.landed, 0);
});

test("copy gap cap: from the average fill, or the post-trade price only with COPY_GAP_FROM=post", () => {
  const their = { solPerToken: 1e-8, postSolPerToken: 1.3e-8 }; // a big buy: the curve left 30% above its average
  assert.ok(Math.abs(copyMaxPrice(their, 15, "average")! - 1.15e-8) < 1e-15);
  assert.ok(Math.abs(copyMaxPrice(their, 15, "post")! - 1.495e-8) < 1e-15);
  assert.ok(Math.abs(copyMaxPrice({ solPerToken: 1e-8 }, 15, "post")! - 1.15e-8) < 1e-15); // no post price: the average
  assert.equal(copyMaxPrice(their, 0, "post"), undefined);
  assert.equal(copyMaxPrice(undefined, 15, "average"), undefined);
});

test("poolCapSol prices SOL and non-SOL pools and refuses thin ones", () => {
  const sol = { baseRaw: 200_000_000e6, baseDecimals: 6, quoteRaw: 100e9, virtualRaw: 0, quoteDecimals: 9, quoteSol: 1, solUsd: 150 };
  // 100 SOL for 200M tokens: 0.0000005 SOL each, 500 SOL for 1B.
  assert.equal(poolCapSol(sol), 500);
  assert.equal(poolCapSol({ ...sol, virtualRaw: 100e9 }), 1000);
  // 1 WBTC (8 decimals, worth 500 SOL) for 1M tokens of 9 decimals: 0.0005 SOL each.
  assert.equal(poolCapSol({ baseRaw: 1_000_000e9, baseDecimals: 9, quoteRaw: 1e8, virtualRaw: 0, quoteDecimals: 8, quoteSol: 500, solUsd: 150 }), 500_000);
  assert.equal(poolCapSol({ ...sol, quoteRaw: 3e9 }), null);
  assert.equal(poolCapSol({ ...sol, baseRaw: 0 }), null);
  assert.equal(poolCapSol({ ...sol, quoteSol: 0 }), null);
});

test("vaultTick pairs the two vaults by slot", () => {
  const pair = { baseRaw: 100, quoteRaw: 10, baseSlot: 0, quoteSlot: 0 };
  assert.equal(vaultTick(pair, "base", 90, 5), false);
  assert.equal(pair.quoteRaw, 10);
  assert.equal(vaultTick(pair, "quote", 12, 5), true);
  // The late tick of an older slot neither moves the balance nor counts as a pair.
  assert.equal(vaultTick(pair, "base", 95, 4), false);
  assert.equal(pair.baseRaw, 90);
});

test("nameWave counts other launches of the exact name inside the window", () => {
  const rows = [
    { mint: "a", symbol: "PREDICTINU", ts: 1_000 },
    { mint: "b", symbol: "$predictinu", ts: 2_000 },
    { mint: "c", symbol: "PREDICTINU", ts: 2_500 },
    { mint: "d", symbol: "DINU", ts: 2_000 },
    { mint: "e", symbol: "PAWLITINU", ts: 2_000 },
  ];
  assert.equal(nameWave(rows, "c", "PREDICTINU", 3_000, 5_000), 2);
  assert.equal(nameWave(rows, "a", "PREDICTINU", 3_000, 600), 1);
  assert.equal(nameWave(rows, "z", "DINU", 3_000, 5_000), 1);
  assert.equal(nameWave(rows, "z", "INU", 3_000, 5_000), 0);
  assert.equal(nameWave(rows, "z", "", 3_000, 5_000), 0);
});

test("toUnits parses a token amount at the token's decimals", () => {
  assert.equal(toUnits("1.5", 6), 1_500_000n);
  assert.equal(toUnits("12", 0), 12n);
  assert.equal(toUnits("0.000001", 6), 1n);
  assert.throws(() => toUnits("0.0000001", 6), /more than 6 decimal/);
  assert.throws(() => toUnits("-1", 6), /must be a number/);
});

test("bigSellRow: logs a sell by the dev or a top holder, with its share of their bag", async () => {
  const { bigSellRow } = await import("./launches.ts");
  const holders = new Map([["DEV", { role: "dev" as const, rank: 0, tokens: 1000 }], ["WHALE", { role: "top" as const, rank: 1, tokens: 400 }]]);
  const t = { mint: "M", trader: "WHALE", side: "sell" as const, sol: 1, tokens: 100, capSol: 40 };
  assert.deepEqual(bigSellRow(t, holders, 5), { at: 5, mint: "M", role: "top", rank: 1, trader: "WHALE", tokens: 100, sol: 1, capSol: 40, bagPct: 25 });
  assert.equal(bigSellRow({ ...t, trader: "DEV", tokens: 5000 }, holders, 5)?.bagPct, 100); // sold more than we saw: capped
  assert.equal(bigSellRow({ ...t, side: "buy" }, holders, 5), null);
  assert.equal(bigSellRow({ ...t, trader: "NOBODY" }, holders, 5), null);
  assert.equal(bigSellRow(t, undefined, 5), null);
});

test("j7tracker launches are read from the metadata host", () => {
  assert.equal(isJ7Uri("https://metadata.j7tracker.io/metadata/c1ae62059aee49cc.json"), true);
  assert.equal(isJ7Uri("https://j7tracker.io/x.json"), true);
  assert.equal(isJ7Uri("https://ipfs.io/ipfs/Qm"), false);
  assert.equal(isJ7Uri("https://evilj7tracker.io/x"), false);
  assert.equal(isJ7Uri(""), false);
  assert.deepEqual(warnings({ name: "A", devBuySol: 0, mayhem: false, ts: 1, metaUri: "https://metadata.j7tracker.io/m/1.json" }, []), ["j7tracker"]);
});

test("vampOf flags an older coin under the same ticker that ran", () => {
  const now = 10 * 86_400_000;
  const pair = (address: string, symbol: string, cap: number, at: number, chainId = "solana") => ({ chainId, baseToken: { address, symbol }, marketCap: cap, pairCreatedAt: at });
  const day = 86_400_000;
  // Older big coin, same ticker (case and $ ignored): a vamp, biggest one named.
  assert.equal(vampOf({ pairs: [pair("NEW", "bonk", 9_000, now), pair("OLD", "BONK", 2_500_000, now - 3 * day), pair("MID", "$Bonk", 300_000, now - day)] }, "NEW", "BONK", now, now), "vamp of BONK $2.5M");
  // Too small, too recent (a clone wave), another chain, another ticker: none.
  assert.equal(vampOf({ pairs: [pair("A", "BONK", 50_000, now - day)] }, "NEW", "BONK", now, now), null);
  assert.equal(vampOf({ pairs: [pair("A", "BONK", 900_000, now - 10 * 60_000)] }, "NEW", "BONK", now, now), null);
  assert.equal(vampOf({ pairs: [pair("A", "BONK", 900_000, now - day, "ethereum")] }, "NEW", "BONK", now, now), null);
  assert.equal(vampOf({ pairs: [pair("A", "BONKER", 900_000, now - day)] }, "NEW", "BONK", now, now), null);
  // The original itself is never its own vamp; unknown launch time falls back to its own pair.
  assert.equal(vampOf({ pairs: [pair("OLD", "BONK", 2_500_000, now - 3 * day)] }, "OLD", "BONK", null, now), null);
  assert.equal(vampOf({ pairs: [pair("NEW", "BONK", 9_000, now - 2 * day), pair("OLD", "BONK", 2_500_000, now - day)] }, "NEW", "BONK", null, now), null);
  assert.equal(vampOf(null, "NEW", "BONK", now, now), null);
});

test("launchLabCap prices a LaunchLab curve from its reserves", () => {
  const pool = (status: number, quoteDec = 9) => {
    const b = new Uint8Array(429);
    const v = new DataView(b.buffer);
    b.set([250, status, 6, quoteDec, 1], 16);
    [1000000000000000n, 793100000000000n, 1073025605596382n, 30000852951n, 742911509017141n, 67515987231n, 85000000000n].forEach((x, i) => v.setBigUint64(21 + i * 8, x, true));
    return b;
  };
  const lab = launchLabCap(pool(0))!;
  assert.ok(Math.abs(lab.capSol - 295.4034) < 0.001, String(lab.capSol));
  assert.ok(Math.abs(lab.progress - 79.43) < 0.01, String(lab.progress));
  assert.equal(launchLabCap(pool(2)), null); // migrated: priced from its pool
  assert.ok(Math.abs(launchLabCap(pool(1))!.capSol - 295.4034) < 0.001); // fund raised, not migrated yet: still its curve price
  assert.equal(launchLabCap(new Uint8Array(10)), null);
});
