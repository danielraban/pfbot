/** A copy skipped under COPY_MIN_CAP_USD gets one recheck (desk delay): bought only inside this band. */
export const RECHECK_MAX_X = 3; // ponytail: fixed 3x the min cap; make it a setting if it ever needs tuning

export type RecheckState = {
  /** Cap now in USD; null = no open SOL curve (graduated, or priced in another coin). */
  capUsd: number | null;
  minCapUsd: number;
  /** COPY_MAX_CAP_USD (0 = off): the band's top when under 3x the min. */
  maxCapUsd?: number;
  /** The copied wallet sold out of it after the skip. */
  soldOut: boolean;
  /** Already bought, held, pending or being copied by another rule. */
  taken: boolean;
};

/** The recheck's top: 3x the min cap, or COPY_MAX_CAP_USD when that is lower. */
export function recheckTop(minCapUsd: number, maxCapUsd = 0): number {
  return maxCapUsd > 0 ? Math.min(minCapUsd * RECHECK_MAX_X, maxCapUsd) : minCapUsd * RECHECK_MAX_X;
}

/** "buy", or why not: on the wallet's line as "rechecked <coin>: <why>". */
export function recheckVerdict(s: RecheckState): "buy" | string {
  if (s.taken) return "already bought or being bought";
  if (s.soldOut) return "the wallet sold out of it";
  if (s.minCapUsd <= 0) return "COPY_MIN_CAP_USD is off";
  if (s.capUsd == null || !(s.capUsd > 0)) return "no market cap for it (left its curve: graduated, mayhem or off-pump)";
  const k = (n: number) => `$${(n / 1000).toFixed(1)}k`;
  if (s.capUsd < s.minCapUsd) return `still ${k(s.capUsd)} (min ${k(s.minCapUsd)})`;
  if (s.capUsd > s.minCapUsd * RECHECK_MAX_X) return `${k(s.capUsd)}, over ${RECHECK_MAX_X}x the min`;
  const max = s.maxCapUsd ?? 0;
  if (max > 0 && s.capUsd > max) return `${k(s.capUsd)}, over the max ${k(max)}`;
  return "buy";
}

/** The desk's copy age limit: 0 (any age) or whole minutes up to a day; anything else is refused. Bought marks last a day: past that a coin could be rebought. */
export function validMaxAgeMin(min: unknown): min is number {
  return typeof min === "number" && Number.isInteger(min) && min >= 0 && min <= 1_440;
}

/** The desk's delay: 0 (off) or 5-60 s; anything else is refused. */
export function validRecheckSec(sec: unknown): sec is number {
  return typeof sec === "number" && Number.isInteger(sec) && (sec === 0 || (sec >= 5 && sec <= 60));
}
