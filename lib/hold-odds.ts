/** Display only: nothing trades on it. Rerun the script and paste its "all" table here. */
export type HoldOdds = { atSec: number; band: string; n: number; higherPct: number; stopPct: number; endMed: number; endAvg: number };

/** Upper edge of each band (pct <= edge), in the script's order. */
const BANDS: [number, string][] = [
  [-20, "≤ −20%"],
  [0, "−20..0%"],
  [30, "0..+30%"],
  [100, "+30..+100%"],
  [Infinity, "> +100%"],
];

const ROWS: [number, number, number, number, number, number, number][] = [
  [10, 0, 107, 60, 53, -50, -24.5],
  [10, 1, 992, 67, 23, -9.8, -0.4],
  [10, 2, 929, 70, 21, -5.6, 9.9],
  [10, 3, 94, 82, 30, -2.0, 29.9],
  [30, 0, 166, 55, 52, -50, -25.8],
  [30, 1, 855, 62, 21, -10.1, -2.4],
  [30, 2, 850, 63, 19, -2.8, 9.3],
  [30, 3, 193, 84, 23, 12.3, 40.0],
  [60, 0, 195, 52, 53, -50, -33.9],
  [60, 1, 704, 52, 21, -13.9, -6.7],
  [60, 2, 830, 59, 15, -0.3, 9.5],
  [60, 3, 280, 78, 20, 24.6, 44.5],
  [60, 4, 48, 85, 17, 111.2, 123.0],
  [120, 0, 300, 43, 49, -48.3, -34.8],
  [120, 1, 588, 47, 17, -13.3, -8.8],
  [120, 2, 700, 52, 11, 1.0, 13.0],
  [120, 3, 321, 73, 14, 25.0, 42.9],
  [120, 4, 84, 77, 13, 116.7, 125.4],
  [300, 0, 368, 34, 36, -39.0, -34.1],
  [300, 1, 473, 37, 9, -11.5, -9.5],
  [300, 2, 529, 41, 6, 3.4, 8.2],
  [300, 3, 281, 59, 8, 33.9, 47.9],
  [300, 4, 126, 69, 3, 164.5, 166.7],
];

const CHECKS = [300, 120, 60, 30, 10];
/** Paths end 10 min after the buy, so there is nothing to say past that. */
const MAX_SEC = 600;

/** The odds for a copy at `pct` `heldSec` after its buy, or null when too early, too late, past the stop or too few copies. */
export function holdOdds(pct: number | null | undefined, heldSec: number | null | undefined): HoldOdds | null {
  if (pct == null || heldSec == null || !Number.isFinite(pct) || !Number.isFinite(heldSec) || pct <= -50 || heldSec > MAX_SEC) return null;
  const atSec = CHECKS.find((c) => heldSec >= c);
  if (atSec == null) return null;
  const band = BANDS.findIndex(([edge]) => pct <= edge);
  const row = ROWS.find((r) => r[0] === atSec && r[1] === band);
  if (!row) return null;
  return { atSec, band: BANDS[band][1], n: row[2], higherPct: row[3], stopPct: row[4], endMed: row[5], endAvg: row[6] };
}

const signed = (v: number) => `${v >= 0 ? "+" : "−"}${Math.abs(Math.round(v))}%`;

/** Short label, e.g. */
export function holdOddsText(o: HoldOdds): string {
  return `${o.higherPct}% higher · med ${signed(o.endMed)}`;
}

/** The tooltip: what the numbers mean and how many copies they rest on. */
export function holdOddsTitle(o: HoldOdds): string {
  return `Past copies at ${o.band} after ${o.atSec} s (n ${o.n}): ${o.higherPct}% later went 10+ points higher, ${o.stopPct}% fell to −50%. 10 min after the buy: median ${signed(o.endMed)}, average ${signed(o.endAvg)}. Replay of 2,197 copy paths, display only.`;
}
