// BNB Chain trades of watched wallets, read from token Transfer logs: launchpad and DEX do not matter (Flap, four.meme,
// PancakeSwap), as every buy ends in a Transfer to the wallet. Pure: receipts and GMGN bodies in, rows out.
import { keccak_256 } from "@noble/hashes/sha3";
import { num, parseFacts, type CoinFacts } from "./gmgn-facts.ts";


/** EIP-55 mixed case, as pump.fun's own links write an address: the feed keeps them lowercase. */
export function checksum(address: string): string {
  const a = address.toLowerCase().replace(/^0x/, "");
  const hash = [...keccak_256(new TextEncoder().encode(a))].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `0x${[...a].map((ch, i) => (parseInt(hash[i]!, 16) >= 8 ? ch.toUpperCase() : ch)).join("")}`;
}
export const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const ZERO = `0x${"0".repeat(40)}`;
/** WETH9's own logs for wrapping and unwrapping (WBNB and Base's WETH alike): a router does it with the whole proceeds
 * of a native sell. */
const WRAPS = new Set(["0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c", "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65"]);

/** One EVM chain the wallet feed reads. Addresses lowercase. */
export type EvmChain = {
  /** GMGN's and the vamp check's chain name. */
  id: "bsc" | "base";
  /** The native coin: BNB, ETH. */
  native: string;
  /** Its wrapped token (WETH9). */
  wrapped: string;
  /** Dollar coins and their decimals: their amount is the trade's size. */
  stables: ReadonlyMap<string, number>;
  /** What coins are bought with: never shown as a coin. The wrapped coin and the stables are in it. */
  quotes: ReadonlySet<string>;
  /**
   * Launchpad contracts coins are sold into on their curve: a sell there can pay native coin, which leaves no quote log.
   * Only these, not any contract: 39 of 283 quote-less sends in 60 BNB blocks went to the called contract (deposits).
   */
  curves: ReadonlySet<string>;
  /** Pools that pay a sell in native coin with no quote log, and take no fee in the wrapped coin as a curve does
   * (Uniswap v4's PoolManager): a coin sold into one is a sell, sized by the router's wrap logs. */
  nativePools: ReadonlySet<string>;
  wsDefault: string;
  /** A V2 pair of the wrapped coin and a dollar coin, for the native price (getReserves). */
  pricePair: { address: string; nativeFirst: boolean; usdDecimals: number };
};

/** Uniswap v4 PoolManager's ModifyLiquidity(bytes32,address,int24,int24,int256,bytes32). */
const MODIFY_LIQUIDITY = "0xf208f4912782fd25c7f114ca3723a2d5dd6f3bcc3ac8db5af63baa85f711d5ec";
/** Its Swap(bytes32,address,int128,int128,uint160,uint128,int24,uint24). */
const V4_SWAP = "0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f";

const quotesOf = (wrapped: string, stables: ReadonlyMap<string, number>, more: string[]) => new Set([wrapped, ...stables.keys(), ...more]);

const BSC_WBNB = "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c";
const BSC_STABLES = new Map([
  ["0x55d398326f99059ff775485246999027b3197955", 18], // USDT
  ["0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d", 18], // USDC
  ["0xc5f0f7b66764f6ec8c8dff7ba683102295e16409", 18], // FDUSD
  ["0x8d0d000ee44948fc98c9b98a4fa4921476f08b0d", 18], // USD1
]);
export const BSC: EvmChain = {
  id: "bsc",
  native: "BNB",
  wrapped: BSC_WBNB,
  stables: BSC_STABLES,
  quotes: quotesOf(BSC_WBNB, BSC_STABLES, [
    "0x7130d2a12b9bcbfae4f2634d864a1ee1ce3ead9c", // BTCB
    "0x2170ed0880ac9a755fd29b2688956bd959f933f8", // ETH
  ]),
  curves: new Set([
    "0x5c952063c7fc8610ffdb798152d69f0b9550762b", // four.meme
    "0xe2ce6ab80874fa9fa2aae65d277dd6b8e65c9de0", // Flap
  ]),
  nativePools: new Set(),
  wsDefault: "wss://bsc-rpc.publicnode.com",
  // PancakeSwap V2 USDT/WBNB: USDT is token0.
  pricePair: { address: "0x16b9a82891338f9ba80e2d6970fdda79d1eb0dae", nativeFirst: false, usdDecimals: 18 },
};
export const WBNB = BSC.wrapped;

const BASE_WETH = "0x4200000000000000000000000000000000000006";
const BASE_STABLES = new Map([
  ["0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", 6], // USDC
  ["0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca", 6], // USDbC
  ["0xfde4c96c8593536e31f229ea8f37b2ada2699bb2", 6], // USDT
  ["0x50c5725949a6f0c72e6c4a641f24049a917db0cb", 18], // DAI
]);
export const BASE: EvmChain = {
  id: "base",
  native: "ETH",
  wrapped: BASE_WETH,
  stables: BASE_STABLES,
  // VIRTUAL and ZORA are what Virtuals and Zora coins pair with: a quote, unpriced, so GMGN's row sizes those trades.
  quotes: quotesOf(BASE_WETH, BASE_STABLES, [
    "0x0b3e328455c4059eeb9e3f84b5543f74e24e7e1b", // VIRTUAL
    "0x1111111111166b7fe7bd91427724b487980afc69", // ZORA
    "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf", // cbBTC
  ]),
  curves: new Set(),
  nativePools: new Set(["0x498581ff718922c3f8e6a244956af099b2652b2b"]),
  wsDefault: "wss://base-rpc.publicnode.com",
  pricePair: { address: "0x88a43bbdf9d098eec7bceda4e2494615dfd9bb9c", nativeFirst: true, usdDecimals: 6 },
};

export const isBnbAddress = (v: unknown): v is string => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v);
export const topicOf = (address: string) => `0x${address.slice(2).toLowerCase().padStart(64, "0")}`;
const addressOf = (topic: string) => `0x${topic.slice(26).toLowerCase()}`;

export type Log = { address: string; topics: string[]; data: string };
/** `value`: the native BNB sent with the tx (wei, hex), from the tx itself; a receipt has none. */
export type Receipt = { value?: string; transactionHash: string; from: string; to: string | null; status: string; logs: Log[] };
export type BnbTrade = {
  tx: string;
  wallet: string;
  coin: string;
  side: "buy" | "sell";
  /** Block time when known, ms. */
  at: number;
  /** Order on chain (block, then log), for trades in the same second. Stream trades only. */
  pos?: number;
  /** When our stream saw it; absent on a trade only GMGN's list had. */
  seenAt?: number;
  usd: number | null;
  /** Token units, raw. */
  amount?: string;
  /** USD a coin, from GMGN's row. */
  price?: number;
  symbol?: string;
};

/** A relayed trade (the wallet did not send the tx) under this is address-poisoning dust, not a trade. */
const RELAY_MIN_USD = 1;
const DUST_PART = 100n;

/**
 * The watched wallets' trades in one receipt. So: a trade is a net token move of a wallet that sent the tx
 * itself, or whose tx moved a quote coin. Airdrops, plain transfers (the tx calls the token itself) and
 * liquidity are left out. A relayed tx can batch other people's trades, so its biggest quote leg may not be
 * this wallet's: no size from us, GMGN's list fills it in. ponytail: V3 liquidity with native BNB still reads
 * as a trade (its position is an NFT, no LP token to know it by). ponytail: a relayed buy on a curve paid in
 * native BNB with no WBNB log is missed here; GMGN's list adds it later.
 */
export function tradesOf(r: Receipt, watched: ReadonlySet<string>, bnbUsd: number, at: number, chain: EvmChain = BSC): BnbTrade[] {
  const { wrapped, stables, quotes: QUOTES, curves: CURVES } = chain;
  // Liquidity in or out of a v4 pool moves coins to and from the PoolManager too: no trade of its, unless the pool also
  // swapped (a hook that moves liquidity on each swap, a launch with a dev buy).
  const poolLog = (topic: string) => r.logs.some((l) => l.topics[0] === topic && chain.nativePools.has(l.address.toLowerCase()));
  const pooled = poolLog(MODIFY_LIQUIDITY) && !poolLog(V4_SWAP);
  const intoPool = (a: string) => !pooled && chain.nativePools.has(a);
  // A native side: ETH sent with the tx, or the wrapped coin wrapped or unwrapped. A coin out of the pool without one
  // came from a swap of two coins off the quote list (or a claim): no buy. A sell into the pool can be paid in ETH with no
  // log at all (the PoolManager pays the router), so it counts unless the wallet got another such coin back (below).
  // ponytail: a smart wallet's trade through a bundler (r.from is the bundler, r.value 0) has no native side we can see,
  // and a relayed trade needs a priced quote leg: those Base trades come from GMGN's list, minutes late. Also: a zap that
  // swaps part of its ETH then adds liquidity has a Swap, so the coin it adds reads as an unsized sell.
  const native = BigInt(r.value ?? "0x0") > 0n || r.logs.some((l) => WRAPS.has(l.topics[0] ?? "") && l.address.toLowerCase() === wrapped);
  if (r.status !== "0x1") return [];
  const net = new Map<string, Map<string, bigint>>();
  const move = (wallet: string, token: string, n: bigint) => {
    if (!watched.has(wallet)) return;
    const tokens = net.get(wallet) ?? new Map<string, bigint>();
    net.set(wallet, tokens.set(token, (tokens.get(token) ?? 0n) + n));
  };
  // The biggest quote leg is the trade's size: a multi-hop route moves the same value once per hop. The rest
  // were curve trades in native BNB, whose only log is the ~1% fee: a buy's size is then the BNB sent (70 of
  // 70 right), a curve sell's is its biggest leg well over that fee (a router wraps the whole proceeds), else
  // unknown (GMGN fills it in).
  let usd: number | null = null;
  let quoteMoved = false;
  const fromCurve = new Set<string>();
  /** Coins sold into a curve by anyone in the tx (a router sells for the wallet). */
  const curveSold = new Set<string>();
  /** Of those, the ones sold into a native-paying pool (v4), not a launch curve. */
  const poolSold = new Set<string>();
  /** The WBNB a curve paid out (its fee share), and the biggest leg that is not that. */
  let curveFee = 0;
  let payout = 0;
  const sentUsd = (Number(BigInt(r.value ?? "0x0")) / 1e18) * bnbUsd;
  const biggest = new Map<string, bigint>();
  /** The tokens each address sent or got, and the tokens minted or burned: together they tell a V2 pool's LP token. */
  const movedAt = new Map<string, Set<string>>();
  const minted = new Set<string>();
  for (const l of r.logs) {
    if (WRAPS.has(l.topics[0] ?? "") && l.address.toLowerCase() === wrapped && /^0x[0-9a-fA-F]{1,64}$/.test(l.data) && bnbUsd > 0 && !CURVES.has(addressOf(l.topics[1] ?? ""))) payout = Math.max(payout, (Number(BigInt(l.data)) / 1e18) * bnbUsd);
    if (l.topics[0] !== TRANSFER || l.topics.length !== 3 || !/^0x[0-9a-fA-F]{1,64}$/.test(l.data)) continue;
    const token = l.address.toLowerCase();
    const n = BigInt(l.data);
    if (n === 0n) continue;
    if (n > (biggest.get(token) ?? 0n)) biggest.set(token, n);
    const ends = [addressOf(l.topics[1]!), addressOf(l.topics[2]!)] as const;
    move(ends[0], token, -n);
    move(ends[1], token, n);
    for (const a of ends) {
      if (a === ZERO) minted.add(token);
      else if (a !== token) movedAt.set(a, (movedAt.get(a) ?? new Set<string>()).add(token));
    }
    if (CURVES.has(addressOf(l.topics[2]!))) curveSold.add(token);
    else if (intoPool(addressOf(l.topics[2]!))) {
      curveSold.add(token);
      poolSold.add(token);
    }
    if (CURVES.has(addressOf(l.topics[1]!)) || (native && intoPool(addressOf(l.topics[1]!)))) fromCurve.add(token);
    if (!QUOTES.has(token)) continue;
    quoteMoved = true;
    const dollars = stables.get(token);
    const each = dollars != null ? 1 : token === wrapped ? bnbUsd : 0;
    if (!(each > 0)) continue;
    const size = (Number(n) / 10 ** (dollars ?? 18)) * each;
    usd = Math.max(usd ?? 0, size);
    if (token === wrapped && CURVES.has(addressOf(l.topics[1]!))) curveFee = Math.max(curveFee, size);
    else payout = Math.max(payout, size);
  }
  // A V2 pair is its own LP token: minted or burned here, while the pair itself moved both its coins. Both, as a taxed
  // coin's contract also gets a token (its fee) and burns.
  const isLp = (token: string) => minted.has(token) && (movedAt.get(token)?.size ?? 0) >= 2;
  const out: BnbTrade[] = [];
  for (const [wallet, tokens] of net) {
    const sent = r.from.toLowerCase() === wallet;
    // No price yet (just connected) or a quote we do not price: not provably more than dust. GMGN's list adds a real one.
    if (!sent && !(usd != null && usd >= RELAY_MIN_USD)) continue;
    const quotes = [...tokens].filter(([t]) => QUOTES.has(t));
    const paidQuote = quotes.some(([, n]) => n < 0n);
    const gotQuote = quotes.some(([, n]) => n > 0n);
    const pools = [...tokens].filter(([t, n]) => n !== 0n && isLp(t)).map(([t]) => t);
    /** Another coin off the quote list came in: with no quote and no native side, a coin-for-coin swap. */
    const gotCoin = [...tokens].some(([t, m]) => m > 0n && !QUOTES.has(t));
    for (const [coin, n] of tokens) {
      if (QUOTES.has(coin) || n === 0n || r.to?.toLowerCase() === coin) continue;
      // Liquidity in or out: neither the LP token nor the coins of its pool were traded.
      if (pools.some((p) => p === coin || movedAt.get(p)!.has(coin))) continue;
      const size = n < 0n ? -n : n;
      if (size * DUST_PART < biggest.get(coin)!) continue;
      const side = n > 0n ? "buy" : "sell";
      // A sell with no quote leg is a transfer; coin and quote both in or both out is liquidity.
      if (side === "sell" && ((!quoteMoved && !curveSold.has(coin)) || (paidQuote && !gotQuote))) continue;
      // Pools only: a curve sell is paid in plain BNB with no log, and a same-tx curve buy or reward coin must not drop it.
      if (side === "sell" && poolSold.has(coin) && !quoteMoved && !native && gotCoin) continue;
      if (side === "buy" && gotQuote && !paidQuote) continue;
      // A buy with no quote leg must have sent BNB or come off a curve: else it is a claim, an unstake or a withdrawal.
      if (side === "buy" && !quoteMoved && !fromCurve.has(coin) && !(Number(r.value ?? 0) > 0)) continue;
      const own = side === "buy" ? Math.max(usd ?? 0, sentUsd) || null : curveSold.has(coin) ? (payout > curveFee * 2 ? payout : null) : usd;
      out.push({ tx: r.transactionHash.toLowerCase(), wallet, coin, side, at, usd: sent ? own : null, amount: String(size) });
    }
  }
  return out;
}

export type BnbHolding = { wallet: string; coin: string; raw: bigint; costUsd: number | null; since: number };
/** A coin one of your wallets holds now: raw is balanceOf, as a string (JSON). since: first buy the feed saw, if any. */
export type BnbMine = { wallet: string; coin: string; raw: string; costUsd: number | null; since: number | null };

/**
 * Your own (pinned, not muted) wallets' coins as their trades in the feed tell it: buys add, sells take away, cost
 * shrinks in step. What is held comes from balanceOf (lib/bnb.ts readMine); this gives the cost and since when.
 * A buy with no dollar figure (pump.fun's own wallet pays in plain BNB, which the logs do not show) leaves the cost
 * unknown until the coin is sold out.
 */
export function holdingsOf(trades: BnbTrade[], wallets: Record<string, BnbWallet>): BnbHolding[] {
  const held = new Map<string, BnbHolding>();
  for (const t of [...trades].sort((a, b) => a.at - b.at || (a.pos ?? 0) - (b.pos ?? 0))) {
    const w = wallets[t.wallet];
    if (!w?.pinned || w.muted) continue;
    const key = `${t.wallet}:${t.coin}`;
    // GMGN's list rows carry no amount: a sell is taken as a sell-out, a buy leaves the cost unknown.
    if (!t.amount && t.side === "buy") {
      const h = held.get(key);
      if (h) h.costUsd = null;
      continue;
    }
    const n = t.amount ? BigInt(t.amount) : (held.get(key)?.raw ?? 0n);
    const h = held.get(key) ?? { wallet: t.wallet, coin: t.coin, raw: 0n, costUsd: 0, since: t.at };
    if (h.raw === 0n) Object.assign(h, { costUsd: 0, since: t.at });
    if (t.side === "buy") {
      h.raw += n;
      h.costUsd = h.costUsd == null || t.usd == null ? null : h.costUsd + t.usd;
    } else if (h.raw > 0n) {
      const left = n >= h.raw ? 0n : h.raw - n;
      if (h.costUsd != null) h.costUsd *= Number(left) / Number(h.raw);
      h.raw = left;
    }
    held.set(key, h);
  }
  return [...held.values()].filter((h) => h.raw > 0n).sort((a, b) => b.since - a.since);
}

/** Each coin's buyers: the wallets, and how many bought on their own. */
export function buyersOf(trades: BnbTrade[]): Map<string, { wallets: string[]; separate: number }> {
  const first = new Map<string, Map<string, number>>();
  for (const t of trades) {
    if (t.side !== "buy") continue;
    const coin = first.get(t.coin) ?? new Map<string, number>();
    first.set(t.coin, coin.set(t.wallet, Math.min(coin.get(t.wallet) ?? Infinity, t.at)));
  }
  return new Map([...first].map(([coin, at]) => [coin, { wallets: [...at.keys()], separate: new Set([...at.values()].map((ms) => Math.floor(ms / 1000))).size }]));
}

export const tradeKey = (t: Pick<BnbTrade, "tx" | "wallet" | "coin">) => `${t.tx}:${t.wallet}:${t.coin}`;

/** GMGN lists a trade filled in parts as several rows of one tx: one trade, sizes added. */
export function joinFills(rows: BnbTrade[]): BnbTrade[] {
  const out = new Map<string, BnbTrade>();
  for (const t of rows) {
    const key = `${tradeKey(t)}:${t.side}`;
    const old = out.get(key);
    if (!old) out.set(key, { ...t });
    else if (t.usd != null) old.usd = (old.usd ?? 0) + t.usd;
  }
  return [...out.values()];
}

/** Newest first within a second: chain order when both have it, else a wallet's sell of a coin after its buy. */
function sameSecond(a: BnbTrade, b: BnbTrade): number {
  if (a.pos != null && b.pos != null) return b.pos - a.pos;
  return a.wallet === b.wallet && a.coin === b.coin && a.side !== b.side ? (a.side === "sell" ? -1 : 1) : 0;
}

/**
 * `list` (newest first) into `kept` (newest first, at most `max`). A trade we have takes the fields it lacked. Past a
 * full list, trades older than its last are not new: GMGN's list reaches further back and repeats them every poll.
 * `changed` is what to log. In one second: see sameSecond (holdOf needs it).
 */
export function mergeTrades(kept: BnbTrade[], list: BnbTrade[], max: number): { trades: BnbTrade[]; changed: BnbTrade[] } {
  const have = new Map(kept.map((t) => [tradeKey(t), t]));
  const floor = kept.length >= max ? kept[kept.length - 1]!.at : -Infinity;
  const fresh: BnbTrade[] = [];
  const changed: BnbTrade[] = [];
  for (const t of list) {
    const old = have.get(tradeKey(t));
    if (!old) {
      if (t.at <= floor) continue;
      have.set(tradeKey(t), t);
      fresh.push(t);
      changed.push(t);
    } else if ((!old.symbol && t.symbol) || (old.price == null && t.price != null) || (old.usd == null && t.usd != null)) {
      // A price marks GMGN's row: its size replaces our estimate.
      if (t.usd != null && (old.usd == null || (old.price == null && t.price != null))) old.usd = t.usd;
      old.symbol ??= t.symbol;
      old.price ??= t.price;
      changed.push(old);
    }
  }
  if (changed.length === 0) return { trades: kept, changed };
  const trades = [...fresh, ...kept].sort((a, b) => b.at - a.at || sameSecond(a, b)).slice(0, max);
  return { trades, changed };
}

export type BnbWallet = { name: string; seenAt: number; pinned?: boolean; muted?: boolean; pnl7d?: number | null; pnlAt?: number };

/** Most wallets watched at once. */
export const WATCH_MAX = 150;
const FORGET_MS = 30 * 24 * 60 * 60_000;

/** Drops wallets GMGN has not listed for 30 days, so the list does not grow for ever. Yours and muted ones stay. */
export function forgetOld(all: Record<string, BnbWallet>, now: number): void {
  for (const [a, w] of Object.entries(all)) if (!w.pinned && !w.muted && now - w.seenAt > FORGET_MS) delete all[a];
}

/** The wallets to watch: yours first, then by 7-day profit. */
export function watchList(all: Record<string, BnbWallet>, max: number): string[] {
  return Object.entries(all)
    .filter(([, w]) => !w.muted && (w.pinned || (w.pnl7d ?? 0) >= 0))
    .sort(([, a], [, b]) => Number(b.pinned ?? false) - Number(a.pinned ?? false) || (b.pnl7d ?? 0) - (a.pnl7d ?? 0) || b.seenAt - a.seenAt)
    .slice(0, max)
    .map(([address]) => address);
}

/** A coin's facts for the page. Null anywhere means GMGN did not say: shown as "—", never as safe. */
export type BnbCoin = CoinFacts & {
  symbol: string | null;
  logo: string | null;
  priceUsd: number | null;
  capUsd: number | null;
  supply: number | null;
  decimals: number | null;
  launchpad: string | null;
  twitter: string | null;
  website: string | null;
  buyTaxPct: number | null;
  sellTaxPct: number | null;
  honeypot: boolean | null;
  openSource: boolean | null;
  renounced: boolean | null;
};

const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
/** GMGN's own docs say "yes"/"no". Anything else: unknown. */
export const bool = (...vs: unknown[]): boolean | null => {
  for (const v of vs) {
    if (v === true || v === 1 || v === "yes") return true;
    if (v === false || v === 0 || v === "no") return false;
  }
  return null;
};
const web = (v: unknown) => (typeof v === "string" && /^https?:\/\//i.test(v.trim()) ? v.trim() : null);
export const taxPct = (v: unknown) => {
  const n = num(v);
  return n == null ? null : Number((n * 100).toFixed(2));
};

/** Pure: `token info` and `token security` bodies to facts. A failed read is null. */
export function parseBnbCoin(info: unknown, security: unknown): BnbCoin {
  const i = (info ?? {}) as Record<string, unknown>;
  const s = (security ?? {}) as Record<string, unknown>;
  const price = num((i.price as { price?: unknown } | undefined)?.price ?? null);
  const supply = num(i.circulating_supply) ?? num(i.total_supply);
  const link = (i.link ?? {}) as Record<string, unknown>;
  return {
    ...parseFacts(info, null),
    symbol: text(i.symbol),
    logo: web(i.logo),
    priceUsd: price,
    capUsd: price != null && supply != null ? price * supply : null,
    supply,
    decimals: num(i.decimals),
    launchpad: text(i.launchpad_platform) ?? text(i.launchpad),
    twitter: text(link.twitter_username),
    website: web(link.website),
    buyTaxPct: taxPct(s.buy_tax),
    sellTaxPct: taxPct(s.sell_tax),
    honeypot: bool(s.is_honeypot, s.honeypot),
    openSource: bool(s.is_open_source, s.open_source),
    renounced: bool(s.is_renounced, s.owner_renounced, s.renounced),
  };
}

const HIGH_TAX_PCT = 5;

/** After a failed security read: the old read's dangers stay, its passes do not (a tax can be raised later). */
export function keepDangers(now: BnbCoin, old: BnbCoin): BnbCoin {
  const high = (t: number | null) => (t != null && t > HIGH_TAX_PCT ? t : null);
  return {
    ...now,
    honeypot: now.honeypot ?? (old.honeypot || null),
    openSource: now.openSource ?? (old.openSource === false ? false : null),
    renounced: now.renounced ?? (old.renounced === false ? false : null),
    buyTaxPct: now.buyTaxPct ?? high(old.buyTaxPct),
    sellTaxPct: now.sellTaxPct ?? high(old.sellTaxPct),
  };
}

/** Reasons to be careful, and what is not known: an unread check must never look like a pass. */
export function coinWarnings(c: BnbCoin): { bad: string[]; unknown: string[] } {
  const bad: string[] = [];
  const unknown: string[] = [];
  if (c.honeypot) bad.push("honeypot: cannot be sold");
  else if (c.honeypot == null) unknown.push("honeypot");
  const taxes = [c.buyTaxPct, c.sellTaxPct];
  if (taxes.some((t) => t != null && t > HIGH_TAX_PCT)) bad.push(`tax ${c.buyTaxPct ?? "?"}% buy, ${c.sellTaxPct ?? "?"}% sell`);
  if (taxes.some((t) => t == null)) unknown.push("tax");
  if (c.openSource === false) bad.push("contract source not public");
  else if (c.openSource == null) unknown.push("source");
  if (c.renounced === false) bad.push("owner not renounced");
  else if (c.renounced == null) unknown.push("owner");
  if (c.top10Pct != null && c.top10Pct > 50) bad.push(`top 10 hold ${Math.round(c.top10Pct)}%`);
  return { bad, unknown };
}
