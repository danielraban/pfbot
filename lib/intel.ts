/** Parsers for the extra coin data: DexScreener trade flow, GeckoTerminal info, largest holders. */

export type Flow = {
  mint: string;
  /** The coin's symbol and name as DexScreener lists them. */
  symbol?: string;
  name?: string;
  buys5m: number;
  sells5m: number;
  buys1h: number;
  sells1h: number;
  vol5m: number;
  vol1h: number;
  liqUsd: number;
  /** Earliest pair creation DexScreener knows for this coin (ms), i.e. about when it launched. */
  createdAt?: number;
  /** Price change over 5 minutes, %, on the most liquid pair. */
  chg5m?: number;
  /** Market cap in USD on the most liquid pair. */
  capUsd?: number;
  /** Has a pair off the pump.fun curve (PumpSwap, Meteora...): the coin graduated. */
  graduated?: boolean;
};

/** Best pair per mint by liquidity, from a DexScreener `/latest/dex/tokens/a,b,c` body. */
export function parseDexFlow(body: unknown): Flow[] {
  const pairs = (body as { pairs?: unknown })?.pairs;
  if (!Array.isArray(pairs)) return [];
  const best = new Map<string, Flow>();
  for (const pair of pairs) {
    if (!pair || typeof pair !== "object") continue;
    const p = pair as {
      baseToken?: { address?: unknown; symbol?: unknown; name?: unknown };
      txns?: Record<string, { buys?: unknown; sells?: unknown }>;
      volume?: Record<string, unknown>;
      liquidity?: { usd?: unknown };
      pairCreatedAt?: unknown;
      priceChange?: Record<string, unknown>;
      marketCap?: unknown;
      priceUsd?: unknown;
      dexId?: unknown;
    };
    const mint = p.baseToken?.address;
    if (typeof mint !== "string") continue;
    const n = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
    const row: Flow = {
      mint,
      ...(typeof p.baseToken?.symbol === "string" ? { symbol: p.baseToken.symbol } : {}),
      ...(typeof p.baseToken?.name === "string" ? { name: p.baseToken.name } : {}),
      buys5m: n(p.txns?.m5?.buys),
      sells5m: n(p.txns?.m5?.sells),
      buys1h: n(p.txns?.h1?.buys),
      sells1h: n(p.txns?.h1?.sells),
      vol5m: n(p.volume?.m5),
      vol1h: n(p.volume?.h1),
      liqUsd: n(p.liquidity?.usd),
    };
    const created = Number(p.pairCreatedAt);
    const old = best.get(mint);
    // Keep the earliest creation across all pairs: the pumpfun curve pair is the launch itself.
    const createdAt = Math.min(old?.createdAt ?? Infinity, Number.isFinite(created) && created > 0 ? created : Infinity);
    const chg = Number(p.priceChange?.m5);
    const listed = Number(p.marketCap);
    const priceUsd = Number(p.priceUsd);
    const cap = listed > 0 ? listed : p.dexId === "pumpfun" && mint.endsWith("pump") && priceUsd > 0 ? priceUsd * 1e9 : 0;
    const priced = { ...row, chg5m: Number.isFinite(chg) ? chg : undefined, capUsd: cap > 0 ? cap : undefined };
    const keep = !old || row.liqUsd > old.liqUsd ? priced : old;
    const graduated = Boolean(old?.graduated) || (typeof p.dexId === "string" && p.dexId !== "pumpfun");
    best.set(mint, { ...keep, graduated, ...(Number.isFinite(createdAt) ? { createdAt } : {}) });
  }
  return [...best.values()];
}

/** Lots of buys and no sells in the hour usually means the coin cannot be sold. */
export function noSells(flow: Flow | undefined): boolean {
  return flow != null && flow.sells1h === 0 && flow.buys1h > 20;
}

export type GtInfo = {
  holders: number | null;
  top10Pct: number | null;
  devPct: number | null;
  /** True when GT says both authorities are gone. Null when it does not say. */
  ca: boolean | null;
  xHandle: string | null;
};

const off = (v: unknown) => v == null || v === "" || v === "no" || v === false;

export function parseGtInfo(body: unknown): GtInfo | null {
  const a = (body as { data?: { attributes?: Record<string, unknown> } })?.data?.attributes;
  if (!a) return null;
  const holders = (a.holders ?? {}) as { count?: unknown; distribution_percentage?: { top_10?: unknown } | null };
  const num = (v: unknown) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
  const handle = typeof a.twitter_handle === "string" ? a.twitter_handle.trim().replace(/^@/, "").split(/[/?]/)[0] : "";
  return {
    holders: num(holders.count),
    top10Pct: num(holders.distribution_percentage?.top_10),
    devPct: num(a.developer_holding_percentage),
    ca: "mint_authority" in a || "freeze_authority" in a ? off(a.mint_authority) && off(a.freeze_authority) : null,
    xHandle: /^[A-Za-z0-9_]{1,15}$/.test(handle) ? handle : null,
  };
}

/**
 * Biggest wallet and top ten as a percent of supply, leaving out pool and curve accounts.
 * `largest` is getTokenLargestAccounts: token accounts, biggest first, raw amounts as strings.
 */
export function holderShares(
  largest: { address: string; amount: string }[],
  supply: string,
  exclude: Set<string>,
): { topWalletPct: number; top10Pct: number } | null {
  const total = Number(supply);
  if (!(total > 0)) return null;
  const rest = largest.filter((acc) => !exclude.has(acc.address)).map((acc) => Number(acc.amount));
  if (rest.length === 0) return null;
  const pct = (n: number) => (n / total) * 100;
  return { topWalletPct: pct(rest[0]), top10Pct: pct(rest.slice(0, 10).reduce((a, b) => a + b, 0)) };
}
