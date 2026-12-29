/** Pure: callers read data/paths.jsonl, data/copy-skips.jsonl and data/auto.jsonl. */

import { copyTimeStopSec } from "./cost.ts";

/** A recorded copy signal: [ms since signal, market cap in SOL] points, SOL price then. */
export type PathRow = { mint: string; at: number; rule?: string; bought?: boolean; solUsd: number; points: [number, number][]; wallet?: string };
export type SkipRow = { mint: string; at: number; reason: string; wallet?: string };

/**
 * smallStopSec: the time stop under bigCapUsd (0 = none), or a wallet's own from walletStops. A copy with no time stop
 * has no big-cap one either (copyTimeStopSec). Only stops and time stops: no trail, take profit, hold or grace.
 */
export type Exits = { smallStopSec: number; bigCapUsd: number; bigHoldSec: number; stopPct: number; costPct: number; walletStops?: Record<string, number> };
export const EXITS: Exits = { smallStopSec: 30, bigCapUsd: 15_000, bigHoldSec: 600, stopPct: 35, costPct: 3 };

const MAX_TICK_JUMP = 20;

/** The replay's exits from the live settings and wallets' own time stops: one place for the agent and the desk. */
export function liveExits(s: { copyTimeStopSec: number; copyStopLossPct: number; copyTimeStopMaxCapUsd: number; copyBigCapMaxSec: number }, walletStops: Record<string, number>): Exits {
  return { ...EXITS, smallStopSec: s.copyTimeStopSec, stopPct: s.copyStopLossPct, bigCapUsd: s.copyTimeStopMaxCapUsd, bigHoldSec: s.copyBigCapMaxSec, walletStops };
}

/** The exits for one path: its wallet's own time stop when it has one on record. */
export function exitsFor(x: Exits, wallet: string | undefined): Exits {
  const own = wallet ? x.walletStops?.[wallet] : undefined;
  return own == null ? x : { ...x, smallStopSec: own };
}

export function badPath(points: [number, number][]): boolean {
  return points.some(([, cap], i) => i > 0 && Math.max(cap / points[i - 1]![1], points[i - 1]![1] / cap) > MAX_TICK_JUMP);
}

/** The skip behind a path: its own wallet's first, then the nearest in time within 2 min. */
export function skipFor<T extends SkipRow>(p: PathRow, skips: T[] | undefined): T | undefined {
  const near = (skips ?? []).filter((s) => Math.abs(s.at - p.at) < 120_000).sort((a, b) => Math.abs(a.at - p.at) - Math.abs(b.at - p.at));
  return near.find((s) => p.wallet && s.wallet === p.wallet) ?? near[0];
}

/** % result of a copy bought at the path's first point and sold by these exits. Null for a path with a bad price. */
export function simExit(points: [number, number][], solUsd: number, x: Exits): number | null {
  if (points.length < 2 || !(points[0]![1] > 0) || badPath(points)) return null;
  const [t0, base] = points[0]!;
  // The live rule itself: no time stop at all = held to the last tick.
  const hold = copyTimeStopSec(base * solUsd, x.smallStopSec > 0 ? x.smallStopSec : undefined, x.bigCapUsd, x.bigHoldSec) ?? Infinity;
  for (const [ms, cap] of points) {
    const pct = (cap / base - 1) * 100;
    if (pct <= -x.stopPct) return -x.stopPct - x.costPct;
    if (ms - t0 >= hold * 1000) return pct - x.costPct;
  }
  return (points[points.length - 1]![1] / base - 1) * 100 - x.costPct;
}

// First match wins: specific notes before the general ones they contain (a recheck note carries its inner reason).
export const CATEGORIES: [string, RegExp][] = [
  ["bought", /copied: bought|^bought, landed/],
  ["wallet already held / later buy", /already holds it|bought before|already held|held this coin earlier/],
  ["traded by hand", /you traded it by hand/],
  ["re-entry within the window", /sold out of this coin|traded this coin/],
  ["under the min cap", /copies only coins at/],
  ["over the max cap", /copies only coins under \$|a cap limit is on/],
  ["probe under the min wallet buy", /copies only buys of/],
  ["price ran past the wallet (gap)", /price ran too far/],
  ["too late", /too late/],
  ["too young", /s old \(copies only coins \d+s\+ old\)/],
  ["too old", /min old|launch time unknown/],
  ["same-name wave", /COPY_NAME_WAVE_MAX/],
  ["Jupiter price impact", /Jupiter route moves/],
  ["Jupiter route too long", /Jupiter route has \d+ hops/],
  ["no route", /no route|No routes found|multi-hop failed|bridge via \S+ failed|No tradable curve/i],
  ["slippage", /slippage/],
  ["rate limit", /\b429\b|rate limit/i],
  ["add not sent", /add due at/],
  ["already being bought", /a copy of it from .* is going out|already bought or being bought/],
  ["not enough SOL", /not enough SOL|SOL too low/],
  ["another buy going out", /another buy (was|is|or check)/],
  ["max open positions", /positions open, the limit is/],
  ["daily loss limit", /daily loss limit/],
  ["wallet paused", /wallet paused|paused, skipped/],
  ["blocked coin", /blocked from buying|BLOCKED_MINTS/],
  ["bundlers hold it", /bundler wallets hold it/],
  ["Jev said wait", /Jev: wait|Jev daily cap/],
  ["auto buying off", /AUTO_BUY off|wallet no longer copied|so every auto buy would be refused/],
  ["graduated / not on its curve", /graduated to PumpSwap|curve is complete|no SOL-priced PumpSwap pool|not a SOL coin|mayhem-mode|Bonding curve account not found|mint account not found|curve is not visible/],
  ["recheck: no price", /left its curve|no market cap for it|curve read failed/],
  ["recheck: still under the min cap", /still \$[\d.]+k \(min/],
  ["recheck: ran past the band", /over \d+x the min|over the max \$/],
  ["wallet sold out", /the wallet sold out of it/],
  ["previous trade pending", /may still land/],
  ["failed on chain", /failed on chain/],
  ["send refused", /tx too large|Sender HTTP|route simulation|quote is zero|quote chain deeper/],
  ["timeout", /aborted due to timeout|timed out/i],
  ["Jupiter busy", /Jupiter busy/],
  ["recheck", /rechecked/],
];

/** Which copy rule a skip or refusal note came from. */
export function skipCategory(reason: string): string {
  for (const [name, re] of CATEGORIES) if (re.test(reason)) return name;
  return "other";
}

export type Stats = { n: number; avgPct: number; medianPct: number; winPct: number };

export function stats(xs: number[]): Stats | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  const r = (v: number) => Math.round(v * 10) / 10;
  return { n: xs.length, avgPct: r(xs.reduce((a, b) => a + b, 0) / xs.length), medianPct: r(s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2), winPct: Math.round((xs.filter((v) => v > 0).length / xs.length) * 100) };
}

/**
 * What each skip reason would have made, bought at the signal and sold by `exits`: unbought copy paths joined to the skip
 * or refusal note for the same coin within 2 min. Gap refusals are also split by how far past the wallet's price.
 */
export function replaySkips(paths: PathRow[], skips: SkipRow[], exits: Exits, since = 0): { byReason: Record<string, Stats>; byGap: Record<string, Stats> } {
  const byMint = new Map<string, SkipRow[]>();
  for (const s of skips) byMint.set(s.mint, [...(byMint.get(s.mint) ?? []), s]);
  const reason = new Map<string, number[]>();
  const gap = new Map<string, number[]>();
  for (const p of paths) {
    if (p.rule !== "copy" || p.bought || p.at < since) continue;
    const skip = skipFor(p, byMint.get(p.mint));
    if (!skip) continue;
    const pct = simExit(p.points, p.solUsd, exitsFor(exits, p.wallet));
    if (pct == null) continue;
    const cat = skipCategory(skip.reason);
    reason.set(cat, [...(reason.get(cat) ?? []), pct]);
    const m = /cap ([\d.e+-]+) SOL\/token, now ([\d.e+-]+)/.exec(skip.reason);
    if (m) {
      // The cap is the wallet's price + the gap setting then; 8% when the note does not say.
      const past = (Number(m[2]) / Number(m[1])) * 1.08 * 100 - 100;
      const band = past < 12 ? "8-12%" : past < 20 ? "12-20%" : past < 40 ? "20-40%" : "40%+";
      gap.set(band, [...(gap.get(band) ?? []), pct]);
    }
  }
  const out = (m: Map<string, number[]>) => Object.fromEntries([...m].map(([k, v]) => [k, stats(v)!] as const).sort((a, b) => b[1].n - a[1].n));
  return { byReason: out(reason), byGap: out(gap) };
}

/** Bought copies by entry cap band, sold at each hold length (or held to the end): which time stop each band wants. */
export function replayTimeStops(paths: PathRow[], x: Exits, since = 0, holds = [30, 60, 120, 300, 600]): Record<string, Record<string, Stats>> {
  const out: Record<string, Record<string, number[]>> = {};
  for (const p of paths) {
    if (p.rule !== "copy" || !p.bought || p.at < since || p.points.length < 3) continue;
    // A wallet set to no time stop rides its trail: a time stop is not its question.
    if (p.wallet && x.walletStops?.[p.wallet] === 0) continue;
    const cap = p.points[0]![1] * p.solUsd;
    // Split at the live cap limit, so each band is one time-stop rule.
    const limit = `$${x.bigCapUsd.toLocaleString("en-US")}`;
    const band = !(x.bigCapUsd > 0) ? "all" : cap < x.bigCapUsd ? `<${limit}` : `${limit}+`;
    for (const h of holds) {
      const pct = simExit(p.points, p.solUsd, { ...x, smallStopSec: h, bigHoldSec: h });
      if (pct != null) ((out[band] ??= {})[`${h}s`] ??= []).push(pct);
    }
  }
  return Object.fromEntries(Object.entries(out).map(([band, hs]) => [band, Object.fromEntries(Object.entries(hs).map(([h, v]) => [h, stats(v)!]))]));
}
