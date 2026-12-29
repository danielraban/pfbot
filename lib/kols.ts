
/** GMGN KOL trades. The CLI prints the `data` object, which has a `list`. */

export type KolTrade = {
  tx: string;
  mint: string;
  symbol: string;
  side: "buy" | "sell";
  usd: number;
  priceUsd: number;
  maker: string;
  who: string;
  ts: number;
  /** GMGN hot level of the coin at trade time. 0 is normal. */
  hot: number;
};

function whoOf(row: Record<string, unknown>, maker: string): string {
  const info = row.maker_info;
  if (info && typeof info === "object") {
    const name = (info as Record<string, unknown>).twitter_username;
    if (typeof name === "string" && name.trim()) return name.trim();
  }
  if (maker.length < 8) return maker;
  return `${maker.slice(0, 4)}…${maker.slice(-4)}`;
}

function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function listOf(data: unknown): unknown[] {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== "object") return [];
  const list = (data as { list?: unknown }).list ?? (data as { rank?: unknown }).rank;
  return Array.isArray(list) ? list : [];
}

export function parseKolTrades(data: unknown): KolTrade[] {
  const out: KolTrade[] = [];
  for (const item of listOf(data)) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    if (row.side !== "buy" && row.side !== "sell") continue;
    if (typeof row.transaction_hash !== "string" || typeof row.base_address !== "string") continue;
    const token = (row.base_token && typeof row.base_token === "object" ? row.base_token : {}) as Record<string, unknown>;
    let ts = num(row.timestamp);
    if (ts > 0 && ts < 1e12) ts *= 1000;
    const maker = typeof row.maker === "string" ? row.maker : "";
    out.push({
      tx: row.transaction_hash,
      mint: row.base_address,
      symbol: typeof token.symbol === "string" ? token.symbol : "",
      side: row.side,
      usd: num(row.amount_usd),
      priceUsd: num(row.price_usd),
      maker,
      who: whoOf(row, maker),
      ts,
      hot: num(token.hot_level),
    });
  }
  return out;
}

type RoundTrip = { maker: string; who: string; mint: string; holdSec: number; pnlPct: number | null; ts: number };

function pct(from: number, to: number): number | null {
  return from > 0 && to > 0 ? (to / from - 1) * 100 : null;
}

/** First buy to the next sell, per wallet and coin. A sell with no buy in view is skipped. */
function roundTrips(trades: KolTrade[]): RoundTrip[] {
  const open = new Map<string, KolTrade>();
  const trips: RoundTrip[] = [];
  for (const t of [...trades].sort((a, b) => a.ts - b.ts)) {
    const key = `${t.maker}|${t.mint}`;
    const entry = open.get(key);
    if (t.side === "buy") {
      if (!entry) open.set(key, t);
      continue;
    }
    if (!entry) continue;
    open.delete(key);
    trips.push({
      maker: t.maker,
      who: t.who,
      mint: t.mint,
      holdSec: Math.max(0, Math.round((t.ts - entry.ts) / 1000)),
      pnlPct: pct(entry.priceUsd, t.priceUsd),
      ts: t.ts,
    });
  }
  return trips;
}

export type KolStat = {
  maker: string;
  who: string;
  closed: number;
  medianHoldSec: number;
  winRate: number;
  /** Round trips with both prices: the sample behind avgPnlPct and copyPct. */
  priced: number;
  /** Null with no priced trip. */
  avgPnlPct: number | null;
  /** What copying each round trip would have made us, %, after KOL_COPY's gap and fees. Null with no priced trip. */
  copyPct: number | null;
};

const KOL_COPY = { gapPct: 10, feePct: 2.5 };

/** One round trip as our copy: their move, bought gapPct higher, less fees. */
export function copiedPct(pnlPct: number): number {
  return ((1 + pnlPct / 100) / (1 + KOL_COPY.gapPct / 100) - 1) * 100 - KOL_COPY.feePct;
}

/** How long each KOL holds before selling. Most closed trades first. */
export function kolHoldStats(trades: KolTrade[]): KolStat[] {
  const byMaker = new Map<string, RoundTrip[]>();
  for (const trip of roundTrips(trades)) {
    const list = byMaker.get(trip.maker) ?? [];
    list.push(trip);
    byMaker.set(trip.maker, list);
  }
  const out: KolStat[] = [];
  for (const [maker, list] of byMaker) {
    const holds = list.map((trip) => trip.holdSec).sort((a, b) => a - b);
    const mid = Math.floor(holds.length / 2);
    const medianHoldSec = holds.length % 2 ? holds[mid] : Math.round((holds[mid - 1] + holds[mid]) / 2);
    const priced = list.filter((trip) => trip.pnlPct != null);
    const avg = (f: (pnl: number) => number) => (priced.length ? priced.reduce((sum, trip) => sum + f(trip.pnlPct ?? 0), 0) / priced.length : null);
    out.push({
      maker,
      who: list[list.length - 1].who,
      closed: list.length,
      medianHoldSec,
      winRate: priced.length ? priced.filter((trip) => (trip.pnlPct ?? 0) > 0).length / priced.length : 0,
      priced: priced.length,
      avgPnlPct: avg((pnl) => pnl),
      copyPct: avg(copiedPct),
    });
  }
  return out.sort((a, b) => b.closed - a.closed);
}
