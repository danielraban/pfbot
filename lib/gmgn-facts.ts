/** GMGN facts about one coin, logged next to each copy to find which ones predict a losing copy. */
export type CoinFacts = {
  /** Launch time, ms. */
  createdAt: number | null;
  holders: number | null;
  /** Share of supply in the top 10 wallets, %. */
  top10Pct: number | null;
  /** What the creator did with its tokens, e.g. "creator_close" (sold out). */
  devStatus: string | null;
  /** Other coins using the same image. */
  imageDup: number | null;
  buys1h: number | null;
  sells1h: number | null;
  liqUsd: number | null;
  /** Bonding curve progress, 0 to 1. */
  progress: number | null;
  // Shares of supply held by tagged wallets among the top 100 holders (pool left out), %.
  sniperPct: number | null;
  bundlerPct: number | null;
  ratPct: number | null;
  freshPct: number | null;
  /** Smart-money wallets among the top 100 holders. */
  smartDegens: number | null;
  /** Coins the creator wallet has launched, this one included, and how many of them graduated. */
  devCoins: number | null;
  devGrads: number | null;
  /** Share of supply the creator still holds, %. */
  devHoldPct: number | null;
};

/** A number, or null when the field is missing, blank or not a number (shown as "—", never as 0). */
export const num = (v: unknown): number | null => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

/** Pure: `gmgn-cli token info` and `token holders` bodies to facts. A missing field is null, never 0. */
export function parseFacts(info: unknown, holders: unknown): CoinFacts {
  const i = (info ?? {}) as {
    creation_timestamp?: unknown;
    holder_count?: unknown;
    image_dup_count?: unknown;
    liquidity?: unknown;
    launchpad_progress?: unknown;
    price?: { buys_1h?: unknown; sells_1h?: unknown };
    dev?: { creator_token_status?: unknown; top_10_holder_rate?: unknown; creator_open_count?: unknown };
    stat?: { creator_created_count?: unknown; creator_hold_rate?: unknown };
  };
  const list = (holders as { list?: unknown })?.list;
  const rows = Array.isArray(list)
    ? (list as { addr_type?: unknown; amount_percentage?: unknown; maker_token_tags?: unknown; tags?: unknown }[]).filter((h) => h && h.addr_type !== 2)
    : null;
  const tagsOf = (h: { maker_token_tags?: unknown; tags?: unknown }) => [
    ...(Array.isArray(h.maker_token_tags) ? h.maker_token_tags : []),
    ...(Array.isArray(h.tags) ? h.tags : []),
  ];
  const share = (tag: string) =>
    rows ? Number((rows.filter((h) => tagsOf(h).includes(tag)).reduce((sum, h) => sum + (num(h.amount_percentage) ?? 0), 0) * 100).toFixed(2)) : null;
  const created = num(i.creation_timestamp);
  const top10 = num(i.dev?.top_10_holder_rate);
  const devHold = num(i.stat?.creator_hold_rate);
  return {
    createdAt: created && created > 0 ? created * 1000 : null,
    holders: num(i.holder_count),
    top10Pct: top10 == null ? null : Number((top10 * 100).toFixed(2)),
    devStatus: typeof i.dev?.creator_token_status === "string" ? i.dev.creator_token_status : null,
    imageDup: num(i.image_dup_count),
    buys1h: num(i.price?.buys_1h),
    sells1h: num(i.price?.sells_1h),
    liqUsd: num(i.liquidity),
    progress: num(i.launchpad_progress),
    sniperPct: share("sniper"),
    bundlerPct: share("bundler"),
    ratPct: share("rat_trader"),
    freshPct: share("fresh_wallet"),
    smartDegens: rows ? rows.filter((h) => tagsOf(h).includes("smart_degen")).length : null,
    devCoins: num(i.stat?.creator_created_count),
    devGrads: num(i.dev?.creator_open_count),
    devHoldPct: devHold == null ? null : Number((devHold * 100).toFixed(2)),
  };
}

/**
 * When to send GMGN the next request after this error text, or null for an error that is not a rate limit: the stated
 * reset ("~123s remaining") plus 5 s, else 60 s for a bare 429. The command line is not passed in, so an address with
 * "429" in it cannot trip this. Our own refusals (the display budget, waiting out a ban) sent nothing: they do not extend it.
 */
export function banUntil(text: string, now: number): number | null {
  const secs = /~(\d+)s remaining/.exec(text);
  if (secs) return now + (Number(secs[1]) + 5) * 1000;
  return /RATE_LIMIT_BANNED|\b429\b|rate.?limit/i.test(text) && !/display reads capped|nothing sent/.test(text) ? now + 60_000 : null;
}

/** What a GMGN route costs (its docs, 2026-12). Unlisted: 3. */
const GMGN_COST: Record<string, number> = {
  "token info": 1,
  "token security": 1,
  "token holders": 5,
  "market search": 1,
  "market trenches": 2,
  "track kol": 1,
  "track smartmoney": 1,
  "portfolio stats": 3,
  "portfolio profits": 3,
  "portfolio activity": 3,
};
/**
 * The rest of the window is for calls that start late: a CLI start is ~0.5 s, more on a busy Mac, and an
 * in-process call has none.
 */
const GMGN_UNITS = 5;
const GMGN_WINDOW_MS = 2_000;

/** Calls let through, oldest first: when each was due and its cost. */
export type GmgnSent = { at: number; cost: number }[];

/**
 * When a call may go so that no GMGN_WINDOW_MS holds over GMGN_UNITS, in the order asked; `sent` with it
 * added.
 */
export function gmgnTurn(sent: GmgnSent, args: string[], now: number): { at: number; sent: GmgnSent } {
  const cost = Math.min(GMGN_COST[`${args[0]} ${args[1]}`] ?? 3, GMGN_UNITS);
  let at = Math.max(now, sent.at(-1)?.at ?? 0);
  const inWindow = () => sent.filter((c) => c.at > at - GMGN_WINDOW_MS);
  for (let held = inWindow(); held.reduce((sum, c) => sum + c.cost, cost) > GMGN_UNITS; held = inWindow()) at = held[0]!.at + GMGN_WINDOW_MS;
  return { at, sent: [...sent.filter((c) => c.at > now - GMGN_WINDOW_MS), { at, cost }] };
}

/** Paper round trips in 24 h before a wallet's form counts. */
export const PAPER_DAY_MIN_N = 5;

/** What the Live feed knows about one wallet buy, for its signal. Null: unknown (that signal does not count). */
export type RowFacts = {
  wallet: { n: number; avgPct: number | null } | null;
  /** Other watched wallets that bought the coin in the 15 min before. */
  others: number;
  grad: boolean | null;
  holders: number | null;
  /** Coin age at the wallet's buy, minutes. */
  ageMin: number | null;
  sniperPct: number | null;
  smartDegens: number | null;
};
export type RowReason = { key: string; text: string; good: boolean };

/**
 * The feed's signal: signals for minus signals against, clipped to -2..+2. Display only: nothing trades on
 * it.
 */
export function rowSignal(f: RowFacts): { score: number; reasons: RowReason[] } {
  const reasons: RowReason[] = [];
  const w = f.wallet;
  if (w && w.n >= PAPER_DAY_MIN_N && w.avgPct != null && w.avgPct > 5) reasons.push({ key: "form", text: `wallet +${Math.round(w.avgPct)}% 24h`, good: true });
  if (w && w.n >= PAPER_DAY_MIN_N && w.avgPct != null && w.avgPct < -5) reasons.push({ key: "form", text: `wallet ${Math.round(w.avgPct)}% 24h`, good: false });
  if (f.others > 0) reasons.push({ key: "others", text: `${f.others} wallet${f.others > 1 ? "s" : ""} before`, good: true });
  if (f.grad) reasons.push({ key: "grad", text: "graduated", good: true });
  if (f.smartDegens != null && f.smartDegens >= 1) reasons.push({ key: "smart", text: "smart wallet", good: true });
  if (f.holders != null && f.holders < 50) reasons.push({ key: "holders", text: `${f.holders} holders`, good: false });
  if (f.ageMin != null && f.ageMin < 2) reasons.push({ key: "age", text: "under 2 min old", good: false });
  if (f.sniperPct != null && f.sniperPct >= SNIPER_WARN_PCT) reasons.push({ key: "snipers", text: `snipers ${Math.round(f.sniperPct)}%`, good: false });
  const raw = reasons.reduce((a, r) => a + (r.good ? 1 : -1), 0);
  return { score: Math.max(-2, Math.min(2, raw)), reasons };
}

export const SCORE_REPLAY: Record<number, { mean: number; won: number; n: number }> = {
  [-2]: { mean: -5.7, won: 31, n: 262 },
  [-1]: { mean: -2.7, won: 26, n: 600 },
  0: { mean: 6.4, won: 38, n: 1424 },
  1: { mean: 10.7, won: 41, n: 1194 },
  2: { mean: 15.5, won: 42, n: 285 },
};

/** The same, scored without GMGN's facts (snipers, smart wallets, age; `--fast`): the score shown before GMGN answers.
 * It sorts as well as the full score in both halves, so it is shown at once rather than waited on. */
export const SCORE_REPLAY_FAST: Record<number, { mean: number; won: number; n: number }> = {
  [-2]: { mean: -8.7, won: 24, n: 71 },
  [-1]: { mean: -5.5, won: 28, n: 659 },
  0: { mean: 6.5, won: 38, n: 1596 },
  1: { mean: 10.9, won: 41, n: 1205 },
  2: { mean: 17.2, won: 44, n: 234 },
};

export const SNIPER_WARN_PCT = 10;
