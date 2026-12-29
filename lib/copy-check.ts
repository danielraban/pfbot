// Check wallet trades (Wallets tab): each watched wallet's latest first buys from GMGN, and whether a copy would buy
// them now. Pure: the GMGN rows in, the coins and their verdicts out. The engine side is checkWalletTrades (auto-copy).

/** Coins per wallet the check looks at: its latest opening buys. */
export const CHECK_COINS = 5;

const SOL = "So11111111111111111111111111111111111111112";

/** One `portfolio activity` row, the fields used. Amounts come as strings. */
export type Activity = {
  timestamp: number;
  event_type: string;
  token: { address: string; symbol?: string; total_supply?: string };
  token_amount?: string;
  quote_amount?: string;
  quote_address?: string;
  price_usd?: string;
  /** GMGN: 1 on a buy that opens a position or a sell that closes it, 0 on an add or a part sell. */
  is_open_or_close?: number;
};

export type CheckedCoin = {
  mint: string;
  symbol: string;
  /** Its opening buy, ms. */
  at: number;
  /** SOL it paid; null when it paid in another coin. */
  sol: number | null;
  /** Market cap at its price, USD; null when GMGN left the price out. */
  capUsd: number | null;
  /** It closed this position after the buy. */
  soldOut: boolean;
  /** Its close of an earlier position in this coin, just before this buy (ms): a buy back, not a first buy. */
  soldBeforeAt: number | null;
};

/** `{ activities: [...] }`, maybe under `data`, to its rows; anything else is none. */
export function activityRows(raw: unknown): Activity[] {
  const body = (raw && typeof raw === "object" && "data" in raw ? (raw as { data: unknown }).data : raw) as { activities?: unknown } | null;
  return Array.isArray(body?.activities) ? (body.activities as Activity[]).filter((r) => r && typeof r.token?.address === "string" && Number.isFinite(r.timestamp)) : [];
}

/**
 * The wallet's latest `n` coins it opened a position in (GMGN's opening buy), newest first. A coin it only added to
 * here, or bought as a leg of a trade paid in another coin, has no opening buy in the page and is left out.
 */
export function latestCoins(rows: Activity[], n = CHECK_COINS, skip: Set<string> = new Set()): CheckedCoin[] {
  const oldestFirst = [...rows].sort((a, b) => a.timestamp - b.timestamp);
  const byMint = new Map<string, Activity[]>();
  for (const r of oldestFirst) if (!skip.has(r.token.address)) byMint.set(r.token.address, [...(byMint.get(r.token.address) ?? []), r]);
  const coins: CheckedCoin[] = [];
  for (const [mint, trades] of byMint) {
    const i = trades.findLastIndex((t) => t.event_type === "buy" && t.is_open_or_close === 1);
    if (i < 0) continue;
    const buy = trades[i]!;
    const price = Number(buy.price_usd);
    const supply = Number(buy.token.total_supply);
    const paid = Number(buy.quote_amount);
    const closeBefore = trades.slice(0, i).findLast((t) => t.event_type === "sell");
    coins.push({
      mint,
      symbol: buy.token.symbol || mint.slice(0, 6),
      at: buy.timestamp * 1000,
      sol: buy.quote_address === SOL && paid > 0 ? paid : null,
      capUsd: price > 0 && supply > 0 ? price * supply : null,
      soldOut: trades.slice(i + 1).some((t) => t.event_type === "sell" && t.is_open_or_close === 1),
      soldBeforeAt: closeBefore ? closeBefore.timestamp * 1000 : null,
    });
  }
  return coins.sort((a, b) => b.at - a.at).slice(0, n);
}

/** What the bot knows about a coin now, per the live copy gates (onCopyDeltas). */
export type CheckState = {
  /** Bought before, held, being bought, or copied by another wallet right now. */
  taken: boolean;
  handTraded: boolean;
  /** buyBlocked's reason (MAX_OPEN, daily loss, blocked mint), or null. */
  blocked: string | null;
  noRoute: boolean;
  /** cloneWave's reason, or null. */
  wave: string | null;
  /** The wallet's min buy, SOL (0 = none). */
  minSol: number;
  minCapUsd: number;
  maxCapUsd: number;
  /** COPY_REENTRY_MIN (0 = off). */
  reentryMin: number;
  /** Cap now, USD; null = unknown. */
  capNowUsd: number | null;
};

/** Every reason a copy would not buy this coin now; empty = buy. Age and the move since its buy are shown, not judged. */
export function checkVerdict(c: CheckedCoin, s: CheckState): string[] {
  const k = (n: number) => `$${(n / 1000).toFixed(1)}k`;
  const why: string[] = [];
  if (s.taken) why.push("already bought or being bought");
  if (s.handTraded) why.push("you traded it by hand in the last day");
  if (c.soldOut) why.push("the wallet sold out of it");
  if (c.soldBeforeAt != null && s.reentryMin > 0 && c.at - c.soldBeforeAt < s.reentryMin * 60_000) {
    why.push(`a buy back ${Math.round((c.at - c.soldBeforeAt) / 60_000)} min after it sold (COPY_REENTRY_MIN ${s.reentryMin})`);
  }
  if (s.minSol > 0 && c.sol != null && c.sol < s.minSol) why.push(`it paid ${c.sol.toFixed(3)} SOL (copies only buys of ${s.minSol}+ SOL)`);
  if (s.capNowUsd == null || !(s.capNowUsd > 0)) {
    if (s.minCapUsd > 0 || s.maxCapUsd > 0) why.push("cap unknown now (a cap limit is on)");
  } else {
    if (s.minCapUsd > 0 && s.capNowUsd < s.minCapUsd) why.push(`cap ${k(s.capNowUsd)} now (copies only ${k(s.minCapUsd)}+)`);
    if (s.maxCapUsd > 0 && s.capNowUsd > s.maxCapUsd) why.push(`cap ${k(s.capNowUsd)} now (copies only under ${k(s.maxCapUsd)})`);
  }
  if (s.noRoute) why.push("no route to buy it");
  if (s.wave) why.push(s.wave);
  if (s.blocked) why.push(s.blocked.replace(/^auto: /, ""));
  return why;
}

/** One coin in a check: the wallet's buy, its cap now and launch time (DexScreener, once the wallets are read). */
export type CheckRow = CheckedCoin & { wallet: string; kol?: string; copy: boolean; capNowUsd: number | null; bornAt: number | null };

/** A check run: wallets read so far, the coins found, and what went wrong. Kept on the engine till the next run. */
export type WalletCheck = { startedAt: number; doneAt: number | null; total: number; read: number; rows: CheckRow[]; errors: string[]; note: string | null };
