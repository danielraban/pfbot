// Pure pieces of the auto engine, kept apart so node --test can load them (lib/auto.ts imports the whole bot).
import type { DeskSell } from "./auto-exits";
import type { Engine, Position, Rule } from "./auto-engine";
import { changePct, copyRuleExits } from "./cost.ts";
import type { settings } from "./env";

// Rent-exempt minimum for an account of n data bytes is (128 + n) * 6960 lamports: any other amount is not rent.
export const isRent = (lamports: number): boolean => lamports % 6960 === 0 && lamports / 6960 >= 128;

/** A skip reason without its numbers ("4 holders" and "7 holders" are both "N holders"), for counting. */
export function reasonKind(why: string): string {
  // Only a sign not right after a number: "1.5-3 min" is a range and stays "N-N".
  return why.replace(/(?<![\d.])[+-](?=\d)/g, "").replace(/\d+(\.\d+)?/g, "N");
}

/**
 * Each rule's own exits, over the main ones (STOP_LOSS_PCT, TRAIL_*, TAKE_PROFIT_PCT, TIME_STOP_*). A new
 * rule adds one case here.
 */
export function ruleExits(s: ReturnType<typeof settings>, rule: Rule): Partial<ReturnType<typeof settings>> {
  switch (rule) {
    case "copy":
      return copyRuleExits(s);
    case "hand":
      return { stopLossPct: s.handStopLossPct, takeProfitPct: Infinity, trailStartPct: 0, timeStopSec: 0 };
    default:
      return {};
  }
}

/** The position's % now, or null with no price yet. pos.pct is null right after an add (and before the first tick): the coin's last cap tick then. */
export function pctKnown(e: Engine, pos: Position): number | null {
  if (pos.pct != null) return pos.pct;
  const last = e.trails.get(pos.mint)?.at(-1)?.sol;
  return last ? changePct(pos.entry, last) : null;
}

export function pctNow(e: Engine, pos: Position): number {
  return pctKnown(e, pos) ?? 0;
}

/** The bot's `ours` tokens of a desk sell that sold `result.tokens`: their SOL, P/L and % against the entry. */
export function deskShare(pos: Pick<Position, "entry">, result: DeskSell, ours: number): { pnlSol: number | null; pct: number | null } {
  const sold = Number(result.tokens ?? 0);
  if (!result.sol || !(sold > 0) || !(ours > 0)) return { pnlSol: null, pct: null };
  const proceeds = Number(result.sol) * (ours / sold);
  const cost = pos.entry * ours;
  return { pnlSol: proceeds - cost, pct: cost > 0 ? (proceeds / cost - 1) * 100 : null };
}

export const POINT_MS = 500;

/** Add a tick to a recorded path, keeping at most the low and the high of each POINT_MS window, in time order. */
export function addPoint(points: [number, number][], t: number, cap: number): void {
  const w = Math.floor(t / POINT_MS);
  const inW = (p?: [number, number]) => p != null && Math.floor(p[0] / POINT_MS) === w;
  const n = points.length;
  if (!inW(points[n - 1]) || !inW(points[n - 2])) {
    points.push([t, cap]);
    return;
  }
  const [a, b] = [points[n - 2]!, points[n - 1]!];
  const lo = Math.min(a[1], b[1]);
  const hi = Math.max(a[1], b[1]);
  if (cap >= lo && cap <= hi) return;
  // The new tick is the window's new low or high: drop whichever kept point it replaces.
  const drop = cap < lo ? (a[1] === lo ? n - 2 : n - 1) : a[1] === hi ? n - 2 : n - 1;
  points.splice(drop, 1);
  points.push([t, cap]);
}

// Up this many times in this long is not trusted alone.
export const FAKE_JUMP_X = 20;
export const FAKE_JUMP_MS = 10_000;

/** An upward tick too far above the last one to trust until a second tick confirms it. Drops are always trusted. */
export function fakeJump(prevSol: number | undefined, nextSol: number, msSince: number): boolean {
  return prevSol != null && prevSol > 0 && msSince <= FAKE_JUMP_MS && nextSol > prevSol * FAKE_JUMP_X;
}

/** Exit slippage, basis points, for a losing exit's 1st, 2nd and 3rd try after slippage fails: EXIT_SLIPPAGE_BPS, then wider. */
export const EXIT_SLIP_STEPS = [0, 2_000, 4_000];

/** The slippage a losing exit sends with after `steps` slippage failures: never under EXIT_SLIPPAGE_BPS. */
export function exitSlippage(baseBps: number, steps: number): number {
  return steps <= 0 ? baseBps : Math.max(baseBps, EXIT_SLIP_STEPS[Math.min(steps, EXIT_SLIP_STEPS.length - 1)]!);
}
