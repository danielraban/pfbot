import { kolHoldStats, type KolTrade } from "./kols.ts";
import type { WalletProfit } from "./wallet-score.ts";

/**
 * Wallets worth bringing in that are not on our list, from tracked trades (GMGN KOL log + smart-money feed)
 * and the tape's top wallets, with GMGN P/L on top. Pure: kol-feed.ts gathers the inputs.
 */

export type Source = "smart" | "kol" | "tape";

export type Candidate = {
  wallet: string;
  who: string;
  sources: Source[];
  closed: number;
  winRate: number;
  medianHoldSec: number | null;
  copyPct: number | null;
  coins: number;
  /** Share of its first buys of a coin made before any other tracked wallet bought it. */
  firstBuyerPct: number;
  /** Share of its first buys made within PILE_ON_MS after another tracked wallet's. */
  pileOnPct: number;
  medianBuyUsd: number | null;
  medianEntryCapUsd: number | null;
  lastAt: number;
  d1: WalletProfit | null;
  d7: WalletProfit | null;
  score: number;
  /** What the score is made of, for the desk. */
  parts: { copy: number; win: number; early: number; pileOn: number; week: number; today: number };
};

export const PILE_ON_MS = 2 * 60_000;
export const FINDER = { minHoldSec: 10, minCoins: 10, activeMs: 3 * 24 * 60 * 60_000 };

export type Seed = { wallet: string; who: string; source: Source; closed: number; winRate: number; medianHoldSec: number | null; bot: boolean };

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/**
 * Ranked wallets not in `ours` (wallets.json, dropped ones included). trades: tracked trades with their source;
 * seeds: wallets known without trades in view (tape top wallets). minBuyUsd: our copy gate's minimum buy, in USD.
 */
export function rankCandidates(x: {
  trades: (KolTrade & { source: Source })[];
  seeds: Seed[];
  profits: { d1: Record<string, WalletProfit>; d7: Record<string, WalletProfit> };
  ours: Set<string>;
  minBuyUsd: number;
  now: number;
}): Candidate[] {
  const trades = x.trades.filter((t) => t.ts > 0).sort((a, b) => a.ts - b.ts);
  // Who bought each coin first, and when: per maker, its first buy of each coin only.
  const firstBuys = new Map<string, number[]>();
  const seenBuy = new Set<string>();
  const per = new Map<string, { who: string; sources: Set<Source>; buysUsd: number[]; caps: number[]; mints: Set<string>; lastAt: number; first: number; pile: number; opens: number }>();
  for (const t of trades) {
    const p = per.get(t.maker) ?? { who: t.who, sources: new Set<Source>(), buysUsd: [], caps: [], mints: new Set<string>(), lastAt: 0, first: 0, pile: 0, opens: 0 };
    per.set(t.maker, p);
    p.who = t.who || p.who;
    p.sources.add(t.source);
    p.lastAt = Math.max(p.lastAt, t.ts);
    p.mints.add(t.mint);
    if (t.side !== "buy") continue;
    if (t.usd > 0) p.buysUsd.push(t.usd);
    if (t.mint.endsWith("pump") && t.priceUsd > 0) p.caps.push(t.priceUsd * 1e9);
    const key = `${t.maker}|${t.mint}`;
    if (seenBuy.has(key)) continue;
    seenBuy.add(key);
    const before = firstBuys.get(t.mint) ?? [];
    p.opens++;
    if (before.length === 0) p.first++;
    else if (before.some((ts) => t.ts - ts <= PILE_ON_MS)) p.pile++;
    before.push(t.ts);
    firstBuys.set(t.mint, before);
  }
  const stats = new Map(kolHoldStats(trades).map((s) => [s.maker, s]));
  const seeds = new Map(x.seeds.map((s) => [s.wallet, s]));
  const out: Candidate[] = [];
  for (const wallet of new Set([...per.keys(), ...seeds.keys()])) {
    if (x.ours.has(wallet)) continue;
    const p = per.get(wallet);
    const s = stats.get(wallet);
    const seed = seeds.get(wallet);
    if (seed?.bot) continue;
    const medianHoldSec = s?.medianHoldSec ?? seed?.medianHoldSec ?? null;
    if (medianHoldSec != null && medianHoldSec < FINDER.minHoldSec) continue;
    const medianBuyUsd = median(p?.buysUsd ?? []);
    if (medianBuyUsd != null && medianBuyUsd < x.minBuyUsd) continue;
    const d7 = x.profits.d7[wallet] ?? null;
    const coins = Math.max(p?.mints.size ?? 0, seed?.closed ?? 0, d7?.buys ?? 0);
    if (coins < FINDER.minCoins) continue;
    const lastAt = p?.lastAt ?? (seed ? x.now : 0);
    if (x.now - lastAt > FINDER.activeMs) continue;
    const d1 = x.profits.d1[wallet] ?? null;
    // Losing both today and over the week (GMGN realized): not "doing well", whatever its old trips say.
    if ((d1?.realizedUsd ?? 0) < 0 && (d7?.realizedUsd ?? 0) < 0) continue;
    const opens = p?.opens ?? 0;
    const firstBuyerPct = opens ? p!.first / opens : 0;
    const pileOnPct = opens ? p!.pile / opens : 0;
    const winRate = s?.priced ? s.winRate : (seed?.winRate ?? 0);
    const roi7 = d7?.realizedUsd != null && d7.costUsd ? d7.realizedUsd / d7.costUsd : null;
    const parts = {
      copy: s?.copyPct != null ? ((clamp(s.copyPct, -20, 20) + 20) / 40) * 30 : 0,
      win: winRate * 20,
      early: firstBuyerPct * 25,
      pileOn: -pileOnPct * 15,
      week: roi7 != null ? clamp(roi7, -1, 1) * 15 : 0,
      today: d1?.realizedUsd == null ? 0 : d1.realizedUsd > 0 ? 10 : -5,
    };
    const score = Object.values(parts).reduce((a, b) => a + b, 0);
    out.push({
      wallet,
      who: p?.who || seed?.who || wallet.slice(0, 6),
      sources: [...new Set([...(p?.sources ?? []), ...(seed ? [seed.source] : [])])],
      closed: s?.closed ?? seed?.closed ?? 0,
      winRate,
      medianHoldSec,
      copyPct: s?.copyPct ?? null,
      coins,
      firstBuyerPct,
      pileOnPct,
      medianBuyUsd,
      medianEntryCapUsd: median(p?.caps ?? []),
      lastAt,
      d1,
      d7,
      score: Math.round(score * 10) / 10,
      parts,
    });
  }
  return out.sort((a, b) => b.score - a.score);
}
