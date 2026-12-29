import assert from "node:assert/strict";
import { test } from "node:test";
import { BASE, buyersOf, checksum, coinWarnings, forgetOld, holdingsOf, isBnbAddress, joinFills, keepDangers, mergeTrades, parseBnbCoin, topicOf, tradesOf, TRANSFER, watchList, WBNB, type BnbTrade, type Log, type Receipt } from "./bnb-pure.ts";

const W = `0x${"a1".repeat(20)}`;
const POOL = `0x${"b2".repeat(20)}`;
const ROUTER = `0x${"c3".repeat(20)}`;
const RELAYER = `0x${"d4".repeat(20)}`;
const COIN = `0x${"e5".repeat(20)}`;
const USDT = "0x55d398326f99059ff775485246999027b3197955";
const e18 = (n: number) => `0x${(BigInt(Math.round(n * 1e6)) * 10n ** 12n).toString(16)}`;
const move = (token: string, from: string, to: string, n: number): Log => ({ address: token, topics: [TRANSFER, topicOf(from), topicOf(to)], data: e18(n) });
const receipt = (logs: Log[], x: Partial<Receipt> = {}): Receipt => ({ transactionHash: "0xAB", from: W, to: ROUTER, status: "0x1", logs, ...x });
const read = (r: Receipt) => tradesOf(r, new Set([W]), 600, 1_000);

test("a buy in BNB: the coin comes in, sized by the WBNB leg", () => {
  const [t, ...rest] = read(receipt([move(WBNB, ROUTER, POOL, 0.5), move(COIN, POOL, W, 1000)]));
  assert.equal(rest.length, 0);
  assert.deepEqual({ ...t, usd: Math.round(t!.usd!) }, { tx: "0xab", wallet: W, coin: COIN, side: "buy", at: 1_000, usd: 300, amount: String(10n ** 21n) });
});

test("a buy paid in USDT is one buy, and USDT is not a coin", () => {
  const got = read(receipt([move(USDT, W, POOL, 250), move(COIN, POOL, W, 1000)]));
  assert.deepEqual(got.map((t) => [t.side, t.coin, t.usd]), [["buy", COIN, 250]]);
});

test("sells: to native BNB, and through a relayer", () => {
  const logs = [move(COIN, W, POOL, 1000), move(WBNB, POOL, ROUTER, 1)];
  assert.deepEqual(read(receipt(logs)).map((t) => t.side), ["sell"]);
  // Relayed: the tx can hold other people's trades, so its size is unknown.
  assert.deepEqual(read(receipt(logs, { from: RELAYER })).map((t) => [t.side, t.usd]), [["sell", null]]);
});

const FOUR = "0x5c952063c7fc8610ffdb798152d69f0b9550762b";

test("a curve buy in native BNB is sized by the BNB sent, not by its fee log", () => {
  const value = e18(0.5);
  assert.deepEqual(read(receipt([move(COIN, FOUR, W, 1000)], { value })).map((t) => [t.side, t.usd]), [["buy", 300]]);
  assert.deepEqual(read(receipt([move(WBNB, ROUTER, RELAYER, 0.005), move(COIN, FOUR, W, 1000)], { value })).map((t) => t.usd), [300]);
});

test("a curve sell that logs only its fee has no size; one the curve paid in a logged coin has", () => {
  assert.deepEqual(read(receipt([move(COIN, W, FOUR, 1000), move(WBNB, FOUR, RELAYER, 0.005)])).map((t) => t.usd), [null]);
  assert.deepEqual(read(receipt([move(COIN, W, FOUR, 1000), move(USDT, FOUR, W, 80)])).map((t) => t.usd), [80]);
  const wrap: Log = { address: WBNB, topics: ["0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c", topicOf(ROUTER)], data: e18(0.3) };
  assert.deepEqual(read(receipt([move(COIN, W, ROUTER, 1000), move(COIN, ROUTER, FOUR, 1000), move(WBNB, FOUR, RELAYER, 0.003), wrap])).map((t) => Math.round(t.usd!)), [180]);
});

test("a claim is not a buy, and a relayed trade with no BNB price is not trusted", () => {
  assert.deepEqual(read(receipt([move(COIN, POOL, W, 1000)])), []);
  assert.deepEqual(tradesOf(receipt([move(COIN, POOL, W, 1000), move(WBNB, ROUTER, POOL, 1)], { from: RELAYER }), new Set([W]), 0, 0), []);
});

test("not trades: airdrop, dust poisoning, plain transfer, liquidity, failed tx", () => {
  assert.deepEqual(read(receipt([move(COIN, RELAYER, W, 1000)], { from: RELAYER })), []);
  assert.deepEqual(read(receipt([move(COIN, W, POOL, 1000), move(USDT, RELAYER, W, 0.01)], { from: RELAYER })), []);
  assert.deepEqual(read(receipt([move(COIN, W, POOL, 1000)], { to: COIN })), []);
  assert.deepEqual(read(receipt([move(COIN, W, POOL, 1000), move(USDT, W, POOL, 100)])), []);
  assert.deepEqual(read(receipt([move(COIN, POOL, W, 1000)], { status: "0x0" })), []);
});

test("V2 liquidity in and out is not a trade, with a token or native BNB; a taxed coin's own fee is not a pool", () => {
  const ZERO = `0x${"0".repeat(40)}`;
  const mint = move(POOL, ZERO, W, 10);
  const burn = [move(POOL, W, POOL, 10), move(POOL, POOL, ZERO, 10)];
  assert.deepEqual(read(receipt([move(COIN, W, POOL, 1000), move(USDT, W, POOL, 100), mint])), []);
  assert.deepEqual(read(receipt([move(COIN, W, POOL, 1000), move(WBNB, ROUTER, POOL, 1), mint], { value: e18(1) })), []);
  assert.deepEqual(read(receipt([...burn, move(COIN, POOL, W, 1000), move(USDT, POOL, W, 100)])), []);
  assert.deepEqual(read(receipt([...burn, move(COIN, POOL, ROUTER, 1000), move(WBNB, POOL, ROUTER, 1), move(COIN, ROUTER, W, 1000)])), []);
  const taxed = [move(COIN, W, COIN, 50), move(COIN, W, ZERO, 10), move(USDT, POOL, COIN, 5), move(COIN, W, POOL, 940), move(USDT, POOL, W, 100)];
  assert.deepEqual(read(receipt(taxed)).map((t) => [t.side, t.coin]), [["sell", COIN]]);
});

test("forgetOld drops wallets not listed for 30 days, never yours or muted ones", () => {
  const day = 86_400_000;
  const all = { old: { name: "", seenAt: 0 }, fresh: { name: "", seenAt: 20 * day }, yours: { name: "", seenAt: 0, pinned: true }, muted: { name: "", seenAt: 0, muted: true } };
  forgetOld(all, 40 * day);
  assert.deepEqual(Object.keys(all), ["fresh", "yours", "muted"]);
});

test("unwatched wallets and coins that only pass through are left out", () => {
  assert.deepEqual(tradesOf(receipt([move(COIN, POOL, W, 1)]), new Set([POOL.replace("b", "c")]), 600, 0), []);
  assert.deepEqual(read(receipt([move(COIN, POOL, W, 5), move(COIN, W, POOL, 5), move(WBNB, POOL, ROUTER, 1)])), []);
});

test("a route's leftover dust is not a buy", () => {
  const ZEC = `0x${"f6".repeat(20)}`;
  const dust = { ...move(ZEC, ROUTER, W, 1), data: "0x4" };
  assert.deepEqual(read(receipt([move(ZEC, POOL, ROUTER, 0.15), dust, move(COIN, POOL, W, 1000), move(WBNB, ROUTER, POOL, 0.2)])).map((t) => t.coin), [COIN]);
});

test("wallets buying in the same second count as one buyer", () => {
  const buy = (wallet: string, at: number) => ({ tx: wallet + at, wallet, coin: COIN, side: "buy" as const, at, usd: 1 });
  assert.deepEqual(buyersOf([buy("a", 9_000), buy("a", 5_000), buy("b", 5_400), buy("c", 60_000)]).get(COIN), { wallets: ["a", "b", "c"], separate: 2 });
});

test("a curve sell paid in native BNB counts; a deposit to another contract does not", () => {
  assert.deepEqual(read(receipt([move(COIN, W, FOUR, 1000)], { to: FOUR })).map((t) => [t.side, t.usd]), [["sell", null]]);
  assert.deepEqual(read(receipt([move(COIN, W, ROUTER, 1000)])), []);
});

const trade = (x: Partial<BnbTrade>): BnbTrade => ({ tx: "t", wallet: W, coin: COIN, side: "buy", at: 1_000, usd: null, ...x });

test("mergeTrades: in one second a later trade comes first, by chain order or arrival", () => {
  const buy = trade({ tx: "1", pos: 10 });
  const sell = trade({ tx: "2", side: "sell", pos: 20 });
  for (const [first, then] of [[buy, sell], [sell, buy]]) {
    assert.deepEqual(mergeTrades(mergeTrades([], [first!], 9).trades, [then!], 9).trades.map((t) => t.side), ["sell", "buy"]);
  }
  assert.deepEqual(mergeTrades([trade({ tx: "1" })], [trade({ tx: "2", side: "sell" })], 9).trades.map((t) => t.side), ["sell", "buy"]);
});

test("mergeTrades: a buy GMGN adds late still sorts before the sell of its second, and GMGN's size wins", () => {
  const sell = trade({ tx: "2", side: "sell", pos: 20, usd: 1_800 });
  const { trades } = mergeTrades([sell], [trade({ tx: "1", price: 1, usd: 60 }), trade({ tx: "2", side: "sell", price: 1, usd: 60 })], 9);
  assert.deepEqual(trades.map((t) => [t.side, t.usd]), [["sell", 60], ["buy", 60]]);
});

test("after a failed check the old dangers stay and the old passes do not", () => {
  const old = parseBnbCoin(null, { is_honeypot: false, buy_tax: "0", sell_tax: "0.2", is_open_source: true, is_renounced: false });
  const kept = keepDangers(parseBnbCoin(null, null), old);
  assert.deepEqual([kept.honeypot, kept.buyTaxPct, kept.sellTaxPct, kept.openSource, kept.renounced], [null, null, 20, null, false]);
  assert.equal(parseBnbCoin(null, { is_honeypot: "yes" }).honeypot, true);
});

test("mergeTrades: fills in what was missing once, and a full list takes no older rows again", () => {
  const kept = [trade({ tx: "3", at: 3_000 }), trade({ tx: "2", at: 2_000 })];
  assert.equal(mergeTrades(kept, [trade({ tx: "1", at: 1_000 })], 2).changed.length, 0);
  assert.equal(mergeTrades(kept, [trade({ tx: "3", at: 3_000, usd: 5 })], 2).changed.length, 1);
  assert.equal(mergeTrades(kept, [trade({ tx: "3", at: 3_000, usd: 5 })], 2).changed.length, 0);
  assert.equal(kept[0]!.usd, 5);
});

test("joinFills adds the parts of one trade", () => {
  assert.deepEqual(joinFills([trade({ usd: 9.5 }), trade({ usd: 2 }), trade({ tx: "u", usd: 1 })]).map((t) => t.usd), [11.5, 1]);
});

test("watchList: pinned first, then profit; muted and losing wallets out", () => {
  const w = (x: object) => ({ name: "", seenAt: 0, ...x });
  assert.deepEqual(watchList({ a: w({ pnl7d: 5 }), b: w({ pnl7d: -1, pinned: true }), c: w({ pnl7d: 9 }), d: w({ pnl7d: 99, muted: true }), e: w({ pnl7d: -3 }), f: w({}) }, 3), ["b", "c", "a"]);
});

test("missing facts read as unknown, never as safe", () => {
  const none = coinWarnings(parseBnbCoin(null, null));
  assert.deepEqual(none.unknown, ["honeypot", "tax", "source", "owner"]);
  const c = parseBnbCoin({ price: { price: "0.00003" }, total_supply: "1000000000", decimals: 18 }, { buy_tax: "0.01", sell_tax: "0.1", is_honeypot: true, is_open_source: true, is_renounced: true });
  assert.equal(Math.round(c.capUsd!), 30_000);
  assert.deepEqual(coinWarnings(c), { bad: ["honeypot: cannot be sold", "tax 1% buy, 10% sell"], unknown: [] });
  assert.equal(parseBnbCoin(null, { buy_tax: "" }).buyTaxPct, null);
});

test("addresses", () => {
  assert.ok(isBnbAddress(COIN));
  assert.ok(!isBnbAddress("0x123") && !isBnbAddress(`${COIN}0`) && !isBnbAddress("So11111111111111111111111111111111111111112"));
});

test("your holdings: buys add, sells take away with cost in step, a sell-out clears, others' trades ignored", () => {
  const me = W;
  const other = `0x${"f6".repeat(20)}`;
  const t = (side: "buy" | "sell", at: number, amount: bigint, usd: number | null, wallet = me, coin = COIN): BnbTrade => ({ tx: `0x${at}`, wallet, coin, side, at, usd, amount: String(amount) });
  const wallets = { [me]: { name: "me", seenAt: 0, pinned: true } };
  // Newest first, as the feed keeps them.
  const held = holdingsOf([t("sell", 3, 50n, 60), t("buy", 2, 100n, 100), t("buy", 1, 999n, 5, other)], wallets);
  assert.equal(held.length, 1);
  assert.deepEqual(held[0], { wallet: me, coin: COIN, raw: 50n, costUsd: 50, since: 2 });
  assert.equal(holdingsOf([t("sell", 3, 100n, 90), t("buy", 2, 100n, 100)], wallets).length, 0);
  // A buy the feed could not size (pump.fun's wallet pays plain BNB): held, cost unknown.
  assert.equal(holdingsOf([t("buy", 2, 100n, null)], wallets)[0]?.costUsd, null);
});

test("your holdings: a muted wallet is left out; a sell with no amount (GMGN's list) clears the coin", () => {
  const t = (side: "buy" | "sell", at: number, amount: bigint | null, usd: number | null): BnbTrade => ({ tx: `0x${at}`, wallet: W, coin: COIN, side, at, usd, ...(amount == null ? {} : { amount: String(amount) }) });
  const pinned = { [W]: { name: "me", seenAt: 0, pinned: true } };
  assert.equal(holdingsOf([t("buy", 1, 100n, 10)], { [W]: { name: "me", seenAt: 0, pinned: true, muted: true } }).length, 0);
  assert.equal(holdingsOf([t("sell", 2, null, 12), t("buy", 1, 100n, 10)], pinned).length, 0);
  // A buy with no amount: the count is unknown, so the cost is too.
  assert.equal(holdingsOf([t("buy", 2, null, 5), t("buy", 1, 100n, 10)], pinned)[0]?.costUsd, null);
});

test("checksum: the address as pump.fun's own links write it", () => {
  assert.equal(checksum("0x354a7de2fd26513749d454264bf5cea636f37777"), "0x354A7de2fd26513749D454264BF5CEA636F37777");
  assert.equal(checksum("0x6c7f0b087782a2c11fcf921bf2bf3667f0677777"), "0x6c7F0b087782A2C11fcF921bF2bf3667f0677777");
  assert.equal(checksum("0xe27e553d77010e36a3ab836faf2315780ba07777"), "0xE27e553d77010e36A3Ab836fAf2315780bA07777");
});

const V4 = "0x498581ff718922c3f8e6a244956af099b2652b2b";
const WETH = BASE.wrapped;
const readBase = (r: Receipt) => tradesOf(r, new Set([W]), 1_600, 1_000, BASE);

test("Base: a sell into Uniswap v4 paid in native ETH is sized by the router's wrap logs (0xb08a7786…, 2026-12-25)", () => {
  const wrap = (topic: string): Log => ({ address: WETH, topics: [topic, topicOf(ROUTER)], data: e18(0.0929) });
  const logs = [move(COIN, W, V4, 1000), wrap("0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c"), wrap("0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65")];
  assert.deepEqual(readBase(receipt(logs)).map((t) => [t.side, Math.round(t.usd!)]), [["sell", 149]]);
  // BNB's config does not know the pool: there it is a plain transfer.
  assert.deepEqual(read(receipt(logs)), []);
});

test("Base: USDC has 6 decimals", () => {
  const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
  const usdc: Log = { address: USDC, topics: [TRANSFER, topicOf(W), topicOf(POOL)], data: `0x${(150_000_000).toString(16)}` };
  assert.deepEqual(readBase(receipt([usdc, move(COIN, POOL, W, 1000)])).map((t) => [t.side, t.usd]), [["buy", 150]]);
});

test("Base: v4 liquidity is no trade; a buy paid in VIRTUAL is one buy, unsized", () => {
  const add: Log = { address: V4, topics: ["0xf208f4912782fd25c7f114ca3723a2d5dd6f3bcc3ac8db5af63baa85f711d5ec", `0x${"00".repeat(32)}`, topicOf(ROUTER)], data: "0x" };
  assert.deepEqual(readBase(receipt([move(COIN, W, V4, 1000), add], { value: e18(0.1) })), []);
  assert.deepEqual(readBase(receipt([move(COIN, V4, W, 1000), add])), []);
  const VIRTUAL = "0x0b3e328455c4059eeb9e3f84b5543f74e24e7e1b";
  assert.deepEqual(readBase(receipt([move(VIRTUAL, W, POOL, 50), move(COIN, POOL, W, 1000)])).map((t) => [t.side, t.coin, t.usd]), [["buy", COIN, null]]);
});

test("Base: a swap between two coins off the quote list through v4, with no native side, is no trade", () => {
  const OTHER = `0x${"f6".repeat(20)}`;
  assert.deepEqual(readBase(receipt([move(COIN, W, V4, 1000), move(OTHER, V4, W, 500)])), []);
  // The same coin sold for native ETH (the router unwraps) still is.
  const unwrap: Log = { address: WETH, topics: ["0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65", topicOf(ROUTER)], data: e18(0.05) };
  assert.deepEqual(readBase(receipt([move(COIN, W, V4, 1000), unwrap])).map((t) => [t.side, Math.round(t.usd!)]), [["sell", 80]]);
});

test("Base: a v4 sell paid in ETH with no log is a sell, unsized; a hook's liquidity on a swap does not hide it", () => {
  assert.deepEqual(readBase(receipt([move(COIN, W, V4, 1000)])).map((t) => [t.side, t.usd]), [["sell", null]]);
  const log = (topic: string): Log => ({ address: V4, topics: [topic, `0x${"00".repeat(32)}`, topicOf(ROUTER)], data: "0x" });
  const hook = [log("0xf208f4912782fd25c7f114ca3723a2d5dd6f3bcc3ac8db5af63baa85f711d5ec"), log("0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f")];
  assert.deepEqual(readBase(receipt([move(COIN, W, V4, 1000), ...hook])).map((t) => t.side), ["sell"]);
  const USDT = "0xfde4c96c8593536e31f229ea8f37b2ada2699bb2";
  const usdt: Log = { address: USDT, topics: [TRANSFER, topicOf(W), topicOf(POOL)], data: `0x${(40_000_000).toString(16)}` };
  assert.deepEqual(readBase(receipt([usdt, move(COIN, POOL, W, 1000)])).map((t) => [t.side, t.coin, t.usd]), [["buy", COIN, 40]]);
});

test("a four.meme sell with a curve buy in the same tx still shows (no quote, no native side)", () => {
  const OTHER = `0x${"f6".repeat(20)}`;
  assert.deepEqual(read(receipt([move(COIN, W, FOUR, 1000), move(OTHER, FOUR, W, 500)])).map((t) => [t.side, t.coin]), [["sell", COIN], ["buy", OTHER]]);
});
