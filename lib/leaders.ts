/**
 * Top wallets over the last hour, from the PumpPortal trade stream (coins on the tape only).
 * Pure: the tape feeds trades in, the route asks for the ranking.
 */

import type { Trade } from "./launches";

export const WINDOW_MS = 60 * 60_000;
const MAX_EVENTS = 300_000;
/** Median hold under this many seconds looks like a bundler or sniper bot, not a trader to copy. */
export const BOT_HOLD_SEC = 3;

export type Event = Trade & { t: number };

export type Leader = {
  wallet: string;
  trades: number;
  /** Round trips that both started and finished inside the window. */
  closed: number;
  wins: number;
  realizedSol: number;
  /** Coins still held, at their latest cap, minus what they cost. */
  openSol: number;
  medianHoldSec: number | null;
  coins: number;
  /** Median hold under BOT_HOLD_SEC. */
  bot: boolean;
  /** Created at least one of the coins it traded. */
  dev: boolean;
};

export type Leaders = { events: Event[]; creators: Map<string, string> };

export function newLeaders(): Leaders {
  return { events: [], creators: new Map() };
}

export function record(l: Leaders, trade: Trade, now: number): void {
  l.events.push({ ...trade, t: now });
  const cutoff = now - WINDOW_MS;
  let drop = 0;
  while (drop < l.events.length && (l.events[drop]!.t < cutoff || l.events.length - drop > MAX_EVENTS)) drop++;
  if (drop > 0) l.events.splice(0, drop);
}

export function noteCreator(l: Leaders, mint: string, creator: string): void {
  l.creators.set(mint, creator);
  if (l.creators.size > 20_000) l.creators.delete(l.creators.keys().next().value!);
}

/** Ranked by SOL realized in the window. minClosed drops one-hit wallets. */
export function leaderboard(l: Leaders, now: number, opts: { minClosed?: number; limit?: number; includeBots?: boolean } = {}): Leader[] {
  const { minClosed = 5, limit = 20, includeBots = false } = opts;
  const cutoff = now - WINDOW_MS;
  const lastCap = new Map<string, number>();
  type Hold = { tokens: number; cost: number; openedAt: number; pnl: number };
  type Acc = { trades: number; closed: number; wins: number; realized: number; holds: number[]; coins: Set<string>; open: Map<string, Hold>; dev: boolean };
  const acc = new Map<string, Acc>();
  for (const ev of l.events) {
    if (ev.t < cutoff) continue;
    if (ev.capSol > 0) lastCap.set(ev.mint, ev.capSol);
    let a = acc.get(ev.trader);
    if (!a) {
      a = { trades: 0, closed: 0, wins: 0, realized: 0, holds: [], coins: new Set(), open: new Map(), dev: false };
      acc.set(ev.trader, a);
    }
    a.trades++;
    a.coins.add(ev.mint);
    if (l.creators.get(ev.mint) === ev.trader) a.dev = true;
    const h = a.open.get(ev.mint);
    if (ev.side === "buy") {
      if (h) {
        h.tokens += ev.tokens;
        h.cost += ev.sol;
      } else {
        a.open.set(ev.mint, { tokens: ev.tokens, cost: ev.sol, openedAt: ev.t, pnl: 0 });
      }
      continue;
    }
    // A sell of a coin bought before the window has no known cost: skip it.
    if (!h || h.tokens <= 0) continue;
    const sold = Math.min(ev.tokens, h.tokens);
    const costSold = h.cost * (sold / h.tokens);
    const gain = ev.sol * (sold / ev.tokens) - costSold;
    h.pnl += gain;
    a.realized += gain;
    h.tokens -= sold;
    h.cost -= costSold;
    if (h.tokens <= 1e-6 * (h.tokens + sold)) {
      a.closed++;
      if (h.pnl > 0) a.wins++;
      a.holds.push((ev.t - h.openedAt) / 1000);
      a.open.delete(ev.mint);
    }
  }
  const rows: Leader[] = [];
  for (const [wallet, a] of acc) {
    if (a.closed < minClosed) continue;
    const holds = [...a.holds].sort((x, y) => x - y);
    const median = holds.length ? holds[Math.floor(holds.length / 2)]! : null;
    let openSol = 0;
    for (const [mint, h] of a.open) {
      const cap = lastCap.get(mint);
      // pump.fun supply is 1B, so a token's price in SOL is the cap over 1e9.
      if (cap) openSol += h.tokens * (cap / 1e9) - h.cost;
    }
    const bot = median != null && median < BOT_HOLD_SEC;
    if (bot && !includeBots) continue;
    rows.push({
      wallet,
      trades: a.trades,
      closed: a.closed,
      wins: a.wins,
      realizedSol: a.realized,
      openSol,
      medianHoldSec: median,
      coins: a.coins.size,
      bot,
      dev: a.dev,
    });
  }
  return rows.sort((x, y) => y.realizedSol - x.realizedSol).slice(0, limit);
}
