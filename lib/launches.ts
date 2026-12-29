import { num as numOrNull } from "./gmgn-facts.ts";

/** Newest pump.fun creates, plus the warnings shown on each row. */

export const DUP_WINDOW_MS = 10 * 60 * 1000;
export const LARGE_DEV_SOL = 2;
// About 8-9 minutes of launches: long enough for the auto-buyer to see a coin climb into its band.
export const TAPE_CAP = 100;

/** Real quote on the curve when a coin graduates. */
export const GRAD_SOL = 85;
/** Blink the percent once the curve is this full. */
export const CLOSE_PROGRESS = 80;

/** Saved mints first, so a full tape cannot crowd out the above-$30k caps. */
export function mintsToPoll(rows: string[], watch: string[], cap = 100): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const mint of [...watch, ...rows]) {
    if (!mint || seen.has(mint)) continue;
    seen.add(mint);
    out.push(mint);
    if (out.length >= cap) break;
  }
  return out;
}

export type Launch = {
  mint: string;
  name: string;
  symbol: string;
  devBuySol: number;
  marketCapSol: number;
  launchCapSol: number;
  logo: string | null;
  /** Mint and freeze authority are both gone. Null until the chain is checked. */
  ca: boolean | null;
  mayhem: boolean;
  ts: number;
  warnings: string[];
  progress: number | null;
  boost: boolean;
  /** The dev's wallet (PumpPortal traderPublicKey on the create), for DEV_WATCH. */
  creator?: string;
};

/** The warning for a coin whose metadata j7tracker.io hosts (metadata.j7tracker.io): it was launched through j7tracker. */
export const J7_TAG = "j7tracker";

/** Was this coin launched through j7tracker.io? Read from its metadata link's host. */
export function isJ7Uri(uri: string | undefined): boolean {
  try {
    const host = new URL(uri ?? "").hostname;
    return host === "j7tracker.io" || host.endsWith(".j7tracker.io");
  } catch {
    return false;
  }
}

/** An older coin under the same ticker must have reached this cap for a new one to count as its vamp. */
export const VAMP_MIN_CAP_USD = 100_000;
/** ...and be at least this much older: a coin minutes apart is a clone wave (cloneWave), not a vamp. */
export const VAMP_MIN_AGE_MS = 60 * 60 * 1000;

const usdShort = (v: number) => (v >= 1e9 ? `$${(v / 1e9).toFixed(1)}B` : v >= 1e6 ? `$${(v / 1e6).toFixed(1)}M` : `$${Math.round(v / 1e3)}k`);

/**
 * "vamp of BONK $184M" when DexScreener search rows show an older Solana coin under this exact ticker (nameKey) that
 * reached VAMP_MIN_CAP_USD, created VAMP_MIN_AGE_MS or more before this one. The biggest such coin. Null otherwise.
 * createdAt: when this coin launched; unknown (null) falls back to its own pair's creation in the rows, then now.
 */
export function vampOf(search: unknown, mint: string, symbol: string, createdAt: number | null, now = Date.now()): string | null {
  const key = nameKey(symbol);
  const pairs = (search as { pairs?: unknown } | null)?.pairs;
  if (!key || !Array.isArray(pairs)) return null;
  type Pair = { chainId?: unknown; baseToken?: { address?: unknown; symbol?: unknown }; marketCap?: unknown; fdv?: unknown; pairCreatedAt?: unknown };
  const rows = (pairs as Pair[]).filter((p) => p?.chainId === "solana" && typeof p.baseToken?.address === "string");
  const own = rows.filter((p) => p.baseToken!.address === mint).map((p) => Number(p.pairCreatedAt)).filter((t) => t > 0);
  const born = createdAt ?? (own.length ? Math.min(...own) : now);
  let best: { symbol: string; cap: number } | null = null;
  for (const p of rows) {
    if (p.baseToken!.address === mint || typeof p.baseToken!.symbol !== "string" || nameKey(p.baseToken!.symbol) !== key) continue;
    const at = Number(p.pairCreatedAt);
    if (!(at > 0) || born - at < VAMP_MIN_AGE_MS) continue;
    const cap = Number(p.marketCap ?? p.fdv);
    if (!(cap >= VAMP_MIN_CAP_USD) || (best && best.cap >= cap)) continue;
    best = { symbol: p.baseToken!.symbol, cap };
  }
  return best ? `vamp of ${best.symbol} ${usdShort(best.cap)}` : null;
}

export function warnings(
  launch: { name: string; devBuySol: number; mayhem: boolean; ts: number; metaUri?: string },
  earlier: { name: string; ts: number }[],
): string[] {
  const out: string[] = [];
  if (launch.mayhem) out.push("mayhem");
  if (isJ7Uri(launch.metaUri)) out.push(J7_TAG);
  if (launch.devBuySol > LARGE_DEV_SOL) {
    out.push(`dev buy ${launch.devBuySol} SOL`);
  }
  const key = launch.name.trim().toLowerCase();
  if (!key) return out;
  const reused = earlier.some(
    (row) =>
      row.name.trim().toLowerCase() === key &&
      launch.ts > row.ts &&
      launch.ts - row.ts <= DUP_WINDOW_MS,
  );
  if (reused) out.push("name reused");
  return out;
}

/**
 * Market cap in SOL: price (virtual SOL / virtual tokens) times total supply.
 * Layout after the 8-byte discriminator: virtual tokens @8, virtual SOL @16, total supply @40.
 */
export function marketCapSolFromCurve(data: Uint8Array): number | null {
  if (data.length < 48) return null;
  // Graduated: its price lives on the pool.
  if (curveComplete(data)) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const vTok = Number(view.getBigUint64(8, true));
  const vSol = Number(view.getBigUint64(16, true)) / 1e9;
  const supply = Number(view.getBigUint64(40, true));
  if (vTok <= 0 || vSol <= 0 || supply <= 0) return null;
  const cap = (vSol * supply) / vTok;
  return Number.isFinite(cap) ? cap : null;
}

/**
 * A curve priced in another coin: its quote mint, and its market cap in that coin's raw units
 * (virtual quote reserves are raw quote units, not lamports). Null for SOL curves.
 */
/** The curve's quote mint bytes (83..115), or null for a SOL curve. */
export function curveQuoteMint(data: Uint8Array): Uint8Array | null {
  return curveNonSol(data) ? data.subarray(83, 115) : null;
}

export function curveQuoteCap(data: Uint8Array): { quote: Uint8Array; capRaw: number } | null {
  if (!curveNonSol(data) || data.length < 115) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const vTok = Number(view.getBigUint64(8, true));
  const vQuote = Number(view.getBigUint64(16, true));
  const supply = Number(view.getBigUint64(40, true));
  if (vTok <= 0 || vQuote <= 0 || supply <= 0) return null;
  return { quote: curveQuoteMint(data)!, capRaw: (vQuote * supply) / vTok };
}

/** A non-SOL curve's cap in SOL: raw quote cap, quote decimals, quote and SOL prices in dollars. */
export function quotedCapSol(capRaw: number, decimals: number, quoteUsd: number, solUsd: number): number {
  return ((capRaw / 10 ** decimals) * quoteUsd) / solUsd;
}

export const MIN_PAIR_LIQ_USD = 1_000;

/**
 * A PumpSwap pool's cap in SOL, as the pool prices a trade: (quote vault + virtual_quote_reserves) / base vault,
 * times 1B (every value and exit reads cap / 1e9 as the token price) and the quote coin's price in SOL.
 * Null when empty or too thin. Liquidity counts the real quote only, both sides, as DexScreener does.
 */
export function poolCapSol(p: { baseRaw: number; baseDecimals: number; quoteRaw: number; virtualRaw: number; quoteDecimals: number; quoteSol: number; solUsd: number }): number | null {
  const tokens = p.baseRaw / 10 ** p.baseDecimals;
  const real = p.quoteRaw / 10 ** p.quoteDecimals;
  const priced = (p.quoteRaw + p.virtualRaw) / 10 ** p.quoteDecimals;
  if (!(tokens > 0) || !(priced > 0) || !(p.quoteSol > 0) || real * p.quoteSol * p.solUsd * 2 < MIN_PAIR_LIQ_USD) return null;
  return (priced / tokens) * p.quoteSol * 1e9;
}

/** A pool's two vault balances and the slot each was last seen in. */
export type VaultPair = { baseRaw: number; quoteRaw: number; baseSlot: number; quoteSlot: number };

/**
 * One vault's websocket tick. True when both vaults are now from the same slot, the only time they may be priced
 * together: a trade moves both, but they notify one at a time, and one new balance against one old reads as a
 * false spike that could fire a stop. An older slot arriving late is ignored.
 */
export function vaultTick(pair: VaultPair, side: "base" | "quote", raw: number, slot: number): boolean {
  if (slot < (side === "base" ? pair.baseSlot : pair.quoteSlot)) return false;
  if (side === "base") {
    pair.baseRaw = raw;
    pair.baseSlot = slot;
  } else {
    pair.quoteRaw = raw;
    pair.quoteSlot = slot;
  }
  return pair.baseSlot === pair.quoteSlot;
}

/** After migration the curve reserves are zero and the cap lives on the pool. */
export function curveComplete(data: Uint8Array): boolean {
  return data.length > 48 && data[48] === 1;
}

/** BondingCurve.is_mayhem_mode, right after the 32-byte creator. */
export function curveMayhem(data: Uint8Array): boolean {
  return data.length > 81 && data[81] === 1;
}

// WSOL and Token-2022 native SOL. An all-zero quote mint is a legacy SOL curve.
const SOL_QUOTES = [
  "069b8857feab8184fb687f634618c035dac439dc1aeb3b5598a0f00000000001",
  "830dfc9fde5fe6b8aa7c04a476e91e8ac6bb264aad90fa19c9df49d85c3e5b5e",
];

/**
 * BondingCurve.quote_mint sits at byte 83. A curve priced in another token reads its quote reserves
 * as if they were SOL, so an untraded coin looks like $100k. The desk only trades SOL curves.
 */
export function curveNonSol(data: Uint8Array): boolean {
  if (data.length < 115) return false;
  const quote = data.subarray(83, 115);
  if (quote.every((b) => b === 0)) return false;
  const hex = Array.from(quote, (b) => b.toString(16).padStart(2, "0")).join("");
  return !SOL_QUOTES.includes(hex);
}

/** How full the bonding curve is. 100 means it has graduated. */
export function curveProgress(data: Uint8Array): number | null {
  if (data.length <= 48) return null;
  if (data[48] === 1) return 100;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const real = Number(view.getBigUint64(32, true)) / 1e9;
  if (!Number.isFinite(real) || real < 0) return null;
  return Math.min(100, (real / GRAD_SOL) * 100);
}

/** PumpSwap pool virtual quote. Non-zero while the post-graduation boost is running. */
export function poolBoost(data: Uint8Array): boolean {
  if (data.length < 261) return false;
  for (let i = 245; i < 261; i++) if (data[i] !== 0) return true;
  return false;
}

const PINATA = "https://gateway.pinata.cloud/ipfs/";

/** Token art. ipfs.io is dead, so those CIDs go through Pinata. */
export function fetchableUrl(raw: string): string | null {
  const text = raw.trim();
  if (text.startsWith("ipfs://")) {
    const cid = text.slice("ipfs://".length).replace(/^ipfs\//, "").split("?")[0];
    return cid ? PINATA + cid : null;
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  const cid = url.pathname.split("/ipfs/")[1]?.split(/[/?#]/)[0];
  if (cid) return PINATA + cid;
  return url.toString();
}

/** Later PumpPortal buy/sell on a coin already on the tape. */
export function parseCap(raw: string): { mint: string; marketCapSol: number } | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || typeof data !== "object") return null;
  const row = data as Record<string, unknown>;
  if (row.txType !== "buy" && row.txType !== "sell") return null;
  if (row.pool != null && row.pool !== "pump") return null;
  if (typeof row.mint !== "string") return null;
  const cap = typeof row.marketCapSol === "number" ? row.marketCapSol : Number(row.marketCapSol);
  if (!Number.isFinite(cap) || cap <= 0) return null;
  return { mint: row.mint, marketCapSol: cap };
}

export type Trade = { mint: string; trader: string; side: "buy" | "sell"; sol: number; tokens: number; capSol: number };

/** A held coin's dev and top-10 holders when we started watching it: owner -> role, rank (0 = dev) and tokens then. */
export type BigHolders = Map<string, { role: "dev" | "top"; rank: number; tokens: number }>;

/** Null for buys and anyone else. */
export function bigSellRow(t: Trade, holders: BigHolders | undefined, at: number): Record<string, unknown> | null {
  const h = t.side === "sell" ? holders?.get(t.trader) : undefined;
  if (!h) return null;
  return { at, mint: t.mint, role: h.role, rank: h.rank, trader: t.trader, tokens: t.tokens, sol: t.sol, capSol: t.capSol, bagPct: h.tokens > 0 ? Math.min(100, Number(((t.tokens / h.tokens) * 100).toFixed(1))) : null };
}

/** A PumpPortal trade message (curve trades only), with who traded. Null for anything else. */
export function parseTrade(raw: string): Trade | null {
  let row: Record<string, unknown>;
  try {
    row = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!row || (row.txType !== "buy" && row.txType !== "sell")) return null;
  if (row.pool != null && row.pool !== "pump") return null;
  const num = (v: unknown) => (typeof v === "number" ? v : Number(v));
  const sol = num(row.solAmount);
  const tokens = num(row.tokenAmount);
  const capSol = num(row.marketCapSol);
  if (typeof row.mint !== "string" || typeof row.traderPublicKey !== "string") return null;
  if (!(sol > 0) || !(tokens > 0)) return null;
  return { mint: row.mint, trader: row.traderPublicKey, side: row.txType, sol, tokens, capSol: capSol > 0 ? capSol : 0 };
}

/** The creator's wallet from a PumpPortal create message, or null. */
export function parseCreator(raw: string): { mint: string; creator: string } | null {
  try {
    const row = JSON.parse(raw) as Record<string, unknown>;
    if (row.txType !== "create" || typeof row.mint !== "string" || typeof row.traderPublicKey !== "string") return null;
    return { mint: row.mint, creator: row.traderPublicKey };
  } catch {
    return null;
  }
}

export const LAUNCHLAB_ID = "LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj";

/**
 * A LaunchLab PoolState still on its curve (status 0 or 1): cap in SOL (price x 1B, as every cap here) and % of its
 * quote fund raised. Null once it migrates (its pool is priced elsewhere) or for a pool quoted in another coin.
 * Layout after the 8-byte discriminator: epoch u64, auth_bump, status, base_decimals, quote_decimals, migrate_type
 * (u8 each), supply, total_base_sell, virtual_base, virtual_quote, real_base, real_quote, total_quote_fund (u64 each).
 * Price is constant product on virtual + real reserves: (virtual_quote + real_quote) / (virtual_base - real_base).
 */
export function launchLabCap(data: Uint8Array): { capSol: number; progress: number } | null {
  if (data.length < 77) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const u64 = (at: number) => Number(view.getBigUint64(at, true));
  // 0 trading, 1 fund raised and waiting to migrate (still the last curve price), 2 migrated.
  // Quoted in SOL by construction: callers derive the pool from (mint, WSOL).
  if (data[17] !== 0 && data[17] !== 1) return null;
  const baseDec = data[18]!;
  const [vBase, vQuote, rBase, rQuote, fund] = [u64(37), u64(45), u64(53), u64(61), u64(69)];
  const baseLeft = (vBase - rBase) / 10 ** baseDec;
  if (!(baseLeft > 0)) return null;
  const price = (vQuote + rQuote) / 1e9 / baseLeft;
  if (!(price > 0)) return null;
  // Same scale as pump's curveProgress (SOL raised / SOL to graduate). Under 100: a curve tick, not a pool's.
  return { capSol: price * 1e9, progress: fund > 0 ? Math.min(99.9, (rQuote / fund) * 100) : 0 };
}

/** PumpPortal create messages for pool "pump". Anything else is ignored. */
export function parseCreate(raw: string, ts: number): (Omit<Launch, "warnings"> & { metaUri: string }) | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || typeof data !== "object") return null;
  const row = data as Record<string, unknown>;
  if (row.txType !== "create" || row.pool !== "pump") return null;
  if (typeof row.mint !== "string" || typeof row.name !== "string" || typeof row.symbol !== "string") {
    return null;
  }
  const dev = typeof row.solAmount === "number" ? row.solAmount : Number(row.solAmount ?? 0);
  const cap = typeof row.marketCapSol === "number" ? row.marketCapSol : Number(row.marketCapSol ?? 0);
  return {
    mint: row.mint,
    name: row.name,
    symbol: row.symbol,
    devBuySol: Number.isFinite(dev) ? dev : 0,
    marketCapSol: Number.isFinite(cap) && cap > 0 ? cap : 0,
    launchCapSol: Number.isFinite(cap) && cap > 0 ? cap : 0,
    logo: null,
    ca: null,
    metaUri: typeof row.uri === "string" ? row.uri : "",
    mayhem: row.is_mayhem_mode === true,
    progress: null,
    boost: false,
    ts,
    ...(typeof row.traderPublicKey === "string" ? { creator: row.traderPublicKey } : {}),
  };
}

/** Wallets with a non-zero balance. One wallet with two token accounts counts once. */
export function holderOwners(accounts: unknown, into = new Set<string>()): Set<string> {
  if (!Array.isArray(accounts)) return into;
  for (const acc of accounts) {
    if (!acc || typeof acc !== "object") continue;
    const { owner, amount } = acc as { owner?: unknown; amount?: unknown };
    if (typeof owner === "string" && Number(amount) > 0) into.add(owner);
  }
  return into;
}

/** Holder limits, the same lines the desk's red tiles use. */
export const HOLDERS = { maxTopWalletPct: 8, maxTop10Pct: 30, maxDevPct: 5, devSoldBelowPct: 0.1, devBuyCountsSol: 0.1 };

/** Undefined: no cap (gap 0, or nothing known of its fill). */
export function copyMaxPrice(their: { solPerToken: number; postSolPerToken?: number } | undefined, gapPct: number, from: "average" | "post"): number | undefined {
  if (!their || !(gapPct > 0)) return undefined;
  const base = from === "post" && their.postSolPerToken ? their.postSolPerToken : their.solPerToken;
  return base > 0 ? base * (1 + gapPct / 100) : undefined;
}

/** The fields of one GMGN `market trenches` new_creation row that the snipe rule reads. */
export type SnipeRow = {
  address: string;
  symbol: string;
  created_timestamp: number;
  market_cap?: number;
  holder_count?: number;
  twitter?: string;
  website?: string;
  image_dup?: number;
  twitter_dup?: number;
  creator_created_open_count?: number;
  name?: string;
  /** The dev's wallet, and every coin it ever launched (GMGN). */
  creator?: string;
  creator_created_count?: number;
  rug_ratio?: number;
  /** Since launch (GMGN calls them 24h; a snipe is minutes old). */
  buys_24h?: number;
  sells_24h?: number;
  top_10_holder_rate?: number;
  top70_sniper_hold_rate?: number;
  /** Bundled buying (GMGN), 0-1. */
  bundler_trader_amount_rate?: number;
  is_wash_trading?: boolean;
  quote_address?: string;
};

/** Wrapped SOL's mint: a pool or curve quoted in it is priced in SOL. lib/jupiter.ts re-exports it. */
export const SOL_MINT = "So11111111111111111111111111111111111111112";

/**
 * A snipe row from GMGN's token info, for a launch Trenches never listed (nobrainer, ALTCOIN: GMGN knew
 * them, its Trenches feed left them out). Token info has no reused-X count or rug ratio: those stay
 * unknown, and the caller decides (considerSnipe passes them only for SNIPE_UNLISTED). Null when unusable.
 */
export function snipeRowFromInfo(raw: unknown): SnipeRow | null {
  const d = ((raw as { data?: unknown })?.data ?? raw) as Record<string, unknown> | null;
  if (!d || typeof d.address !== "string") return null;
  const created = Number(d.creation_timestamp);
  if (!(created > 0)) return null;
  const link = (d.link ?? {}) as Record<string, unknown>;
  const dev = (d.dev ?? {}) as Record<string, unknown>;
  const stat = (d.stat ?? {}) as Record<string, unknown>;
  const price = Number((d.price as Record<string, unknown> | undefined)?.price);
  const supply = Number(d.total_supply);
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const num = (v: unknown) => numOrNull(v) ?? undefined;
  return {
    address: d.address,
    symbol: str(d.symbol),
    name: str(d.name),
    created_timestamp: created,
    market_cap: price > 0 && supply > 0 ? price * supply : undefined,
    holder_count: num(d.holder_count) ?? num(stat.holder_count),
    twitter: str(link.twitter_username),
    website: str(link.website),
    // Not in token info: left unknown (the snipe filter blocks unknown data unless SNIPE_UNLISTED skips these two).
    image_dup: num(d.image_dup_count),
    twitter_dup: undefined,
    rug_ratio: undefined,
    creator_created_open_count: num(dev.creator_open_count),
    creator: str(dev.creator_address) || undefined,
    creator_created_count: num(stat.creator_created_count),
  };
}

/** Symbol key for copycat waves: letters and digits only, lower case ("$UBC" and "ubc" match). */
export function nameKey(symbol: string | undefined): string {
  return (symbol ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * How many other coins launched under this exact name within windowMs: a clone wave. Exact name only, so DINU
 * and PAWLITINU are separate names, however many coins end in INU.
 */
export function nameWave(rows: { mint: string; symbol: string; ts: number }[], mint: string, symbol: string, now: number, windowMs: number): number {
  const key = nameKey(symbol);
  if (!key) return 0;
  return rows.filter((row) => row.mint !== mint && now - row.ts <= windowMs && nameKey(row.symbol) === key).length;
}

/**
 * One coin's snipe adds. landed: adds that bought (limit COPY_MAX_ADDS). tries: adds handed to the buy
 * step, landed or not (limit maxTries: each failed send can cost the fee and tip). inFlight: one is going
 * out now, so price ticks arriving meanwhile cannot send a second.
 */
export type AddBook = { landed: number; tries: number; inFlight: boolean; /** When the last add landed (ms). */ lastAt?: number };

/** May an add go out now? If so, marks it in flight and counts the try. */
export function addStart(b: AddBook, maxAdds: number, maxTries: number): boolean {
  if (b.inFlight || b.landed >= maxAdds || b.tries >= maxTries) return false;
  b.inFlight = true;
  b.tries++;
  return true;
}

/** An add came back: "ok" bought, "failed" was tried and bought nothing, false never reached the buy step (not a try). */
export function addEnd(b: AddBook, outcome: false | "ok" | "failed"): void {
  b.inFlight = false;
  if (outcome === "ok") {
    b.landed++;
    b.lastAt = Date.now();
  }
  if (outcome === false) b.tries = Math.max(0, b.tries - 1);
}

/** 0 = no gap. */
export function snipeAddDue(pos: { pct: number | null; peakPct: number | null; adds: number; heldMs?: number; sinceAddMs?: number }, addPct: number, maxAdds: number, minHeldMs = 0, minGapMs = 0): boolean {
  if (!(addPct > 0) || pos.adds >= maxAdds || pos.pct == null) return false;
  if ((pos.heldMs ?? Infinity) < minHeldMs) return false;
  if ((pos.sinceAddMs ?? Infinity) < minGapMs) return false;
  return pos.pct >= addPct && pos.pct >= (pos.peakPct ?? pos.pct);
}

export type HolderInput = { topWalletPct: number | null; top10Pct: number | null; devPct: number | null; devBuySol: number };

/** Why the holder picture blocks a buy, or null. Unknown data blocks too: a buy is never worth guessing. */
export function holderMiss(h: HolderInput): string | null {
  if (h.topWalletPct == null || h.top10Pct == null || h.devPct == null) return "holder check unavailable";
  if (h.devBuySol >= HOLDERS.devBuyCountsSol && h.devPct < HOLDERS.devSoldBelowPct) return "dev already sold";
  if (h.devPct > HOLDERS.maxDevPct) return `dev holds ${h.devPct.toFixed(1)}%`;
  if (h.topWalletPct > HOLDERS.maxTopWalletPct) return `top wallet ${h.topWalletPct.toFixed(1)}%`;
  if (h.top10Pct > HOLDERS.maxTop10Pct) return `top10 ${h.top10Pct.toFixed(0)}%`;
  return null;
}
