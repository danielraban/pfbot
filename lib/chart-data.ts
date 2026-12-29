/** The sums behind the desk's d3 graphics. Pure, so they can be tested. */

export type ChartLine = { key: "entry" | "peak" | "stop" | "tp"; label: string; v: number };

/** A held coin's lines on its market cap chart. Null: not known, or that exit is not set. */
/** tpPct: a take profit line (extra wallets' orders). */
export function positionLines(entryCap: number | null, peakPct: number | null, stopPct: number | null, tpPct: number | null = null): ChartLine[] {
  if (!(entryCap && entryCap > 0)) return [];
  const out: ChartLine[] = [{ key: "entry", label: "entry", v: entryCap }];
  if (peakPct != null && peakPct > 0) out.push({ key: "peak", label: `peak +${Math.round(peakPct)}%`, v: entryCap * (1 + peakPct / 100) });
  if (stopPct != null) out.push({ key: "stop", label: `stop −${stopPct}%`, v: entryCap * (1 - stopPct / 100) });
  if (tpPct != null) out.push({ key: "tp", label: `take +${tpPct}%`, v: entryCap * (1 + tpPct / 100) });
  return out;
}

export type CurvePoint = { t: number; mint: string; sol: number; symbol: string; pnlSol: number };

/** Running SOL over closed positions, oldest first. A list comes newest first. */
export function pnlCurve(closed: { closedAt: number; mint: string; symbol: string; pnlSol: number }[]): CurvePoint[] {
  let sum = 0;
  return [...closed]
    .sort((a, b) => a.closedAt - b.closedAt)
    .map((c) => {
      sum += c.pnlSol;
      return { t: c.closedAt, mint: c.mint, sol: sum, symbol: c.symbol, pnlSol: c.pnlSol };
    });
}

/** The bot bought this trade too: a buy's note says so, a recheck buy's after its own words. */
export const tradeCopied = (note?: string) => !!note && /^copied:|: copied:/.test(note);

/** The time the desk's pulse strip covers. */
export const PULSE_MS = 15 * 60_000;

/**
 * A wallet's trades worth keeping, newest first: its last 20, plus any inside the window, up to max. The server keeps
 * an hour for the agent's trades1h; the desk gets the pulse window, since this goes out on every 3 s poll.
 */
export function keptTrades<T extends { at: number }>(trades: T[], now: number, windowMs = 3_600_000, max = 200): T[] {
  return trades.filter((t, i) => i < 20 || t.at >= now - windowMs).slice(0, max);
}
