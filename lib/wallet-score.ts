/** A quick look at a wallet before copying it: GMGN's 7-day trading stats (no Helius calls). Pure: the route calls GMGN. */

export type WalletScore = {
  wallet: string;
  /** Realized profit over 7 days, USD. */
  realizedUsd: number;
  roi: number;
  /** Share of coins that made money (0-1). */
  winrate: number;
  buys: number;
  sells: number;
  /** Distinct coins traded. */
  coins: number;
  avgHoldSec: number | null;
  avgBuyUsd: number | null;
  name: string | null;
  tags: string[];
  /** Plain-language reasons to be careful. Empty means nothing stood out. */
  warnings: string[];
};

/** Average hold under this many seconds looks like a sniper or bundler bot, not a trader to copy. */
const BOT_AVG_HOLD_SEC = 10;
const FEW_COINS = 10;

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** `gmgn-cli portfolio stats --raw` for one wallet: an object, or a batch array, maybe under `data`. */
export function parseWalletStats(wallet: string, raw: unknown): WalletScore | null {
  let d = raw && typeof raw === "object" && "data" in raw ? (raw as { data: unknown }).data : raw;
  // A batch: only the entry for this wallet. One entry with no address is taken as it; anything else is no answer.
  if (Array.isArray(d)) {
    const of = (x: unknown) => (x && typeof x === "object" ? (x as { wallet_address?: unknown }).wallet_address : undefined);
    d = d.find((x) => of(x) === wallet) ?? (d.length === 1 && of(d[0]) == null ? d[0] : null);
  }
  if (!d || typeof d !== "object") return null;
  const r = d as Record<string, unknown>;
  const pnl = (r.pnl_stat && typeof r.pnl_stat === "object" ? r.pnl_stat : {}) as Record<string, unknown>;
  const common = (r.common && typeof r.common === "object" ? r.common : {}) as Record<string, unknown>;
  const buys = num(r.buy ?? r.buy_count);
  const sells = num(r.sell ?? r.sell_count);
  const cost = num(r.bought_cost ?? r.total_cost);
  const hold = num(pnl.avg_holding_period);
  const tags = Array.isArray(common.tags) ? common.tags.filter((t): t is string => typeof t === "string") : [];
  const name = [common.twitter_username, common.twitter_name, common.name].find((v): v is string => typeof v === "string" && v.trim() !== "") ?? null;
  const s: WalletScore = {
    wallet,
    realizedUsd: num(r.realized_profit),
    roi: num(r.realized_profit_pnl ?? r.pnl),
    winrate: num(pnl.winrate ?? r.winrate),
    buys,
    sells,
    coins: num(pnl.token_num),
    avgHoldSec: hold > 0 ? hold : null,
    avgBuyUsd: buys > 0 && cost > 0 ? cost / buys : null,
    name,
    tags,
    warnings: [],
  };
  if (buys + sells === 0) s.warnings.push("no trades in 7 days");
  if (s.realizedUsd < 0) s.warnings.push("lost money over 7 days");
  if (s.avgHoldSec != null && s.avgHoldSec < BOT_AVG_HOLD_SEC) s.warnings.push(`holds ${Math.round(s.avgHoldSec)}s on average: bot-like, copies land too late`);
  if (s.coins > 0 && s.coins < FEW_COINS) s.warnings.push(`only ${s.coins} coins: too few to judge`);
  return s;
}

/** One wallet's P/L over a period from `gmgn-cli portfolio profits` (USD). Null where GMGN left the field out. */
export type WalletProfit = { realizedUsd: number | null; unrealizedUsd: number | null; costUsd: number | null; buys: number | null; sells: number | null };

/** Pure: a `portfolio profits` body (`{ list: [...] }`, maybe under `data`) to wallet -> P/L. Amounts come as strings. */
export function parseWalletProfits(raw: unknown): Map<string, WalletProfit> {
  const d = raw && typeof raw === "object" && "data" in raw ? (raw as { data: unknown }).data : raw;
  const list = Array.isArray(d) ? d : (d as { list?: unknown })?.list;
  const out = new Map<string, WalletProfit>();
  if (!Array.isArray(list)) return out;
  const n = (v: unknown) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
  for (const row of list as Record<string, unknown>[]) {
    if (!row || typeof row.wallet_address !== "string") continue;
    out.set(row.wallet_address, {
      realizedUsd: n(row.realized_profit),
      unrealizedUsd: n(row.unrealized_profit),
      costUsd: n(row.realized_profit_cost),
      buys: n(row.buy),
      sells: n(row.sell),
    });
  }
  return out;
}

/** A wallet's GMGN profile: X handle and name, X followers, GMGN followers. */
export type WalletX = { handle: string | null; name: string | null; fans: number | null; gmgnFollowers: number | null; at: number };

/** Pure: the profile in a `gmgn-cli portfolio stats` body (under `common`). */
export function parseWalletX(raw: unknown, at: number): WalletX {
  const c = ((raw as { common?: unknown })?.common ?? {}) as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const count = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : null);
  return {
    handle: text(c.twitter_username),
    name: text(c.twitter_name) ?? text(c.name) ?? text(c.nick_name),
    fans: text(c.twitter_username) ? count(c.twitter_fans_num) : null,
    gmgnFollowers: count(c.follow_count),
    at,
  };
}
