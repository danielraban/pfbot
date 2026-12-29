// GMGN coin facts on copied coins (GMGN_SHADOW), logged to data/gmgn.jsonl for the replay. Shadow data: never gates a trade.
import { appendJsonl, type Engine, today } from "./auto-engine";
import { settings } from "./env";
import { coinFacts, gmgnBackoff, gmgnError } from "./gmgn";

export const GMGN_PAUSE_MS = 5 * 60_000;

// Paper lookups running at once: past this, new ones are dropped (shadow data only), never queued behind a buy.
export const GMGN_IN_FLIGHT = 2;

/**
 * GMGN facts for a copied coin, in the background (about 0.6s, too slow to gate a copy). Once a day per real
 * coin, and per (paper wallet, coin).
 */
export function shadowGmgn(e: Engine, mint: string, from: { wallet: string; paper: boolean; signalAt: number }): void {
  const s = settings();
  if (!s.gmgnShadow) return;
  if (e.gmgnSeen?.day !== today()) e.gmgnSeen = { day: today(), keys: new Set(), real: 0, paper: 0, pausedUntil: 0, inFlight: 0 };
  const seen = e.gmgnSeen;
  const key = from.paper ? `${from.wallet}:${mint}` : `real:${mint}`;
  // The in-flight limit is for paper lookups only: a real copy (rare, the rows the replay is for) is never dropped for them.
  if (seen.keys.has(key) || Date.now() < seen.pausedUntil || (from.paper && seen.inFlight >= GMGN_IN_FLIGHT)) return;
  // Real copies get the full cap; paper copies their own half on top, so neither crowds the other out.
  if (from.paper ? seen.paper >= s.gmgnMaxPerDay / 2 : seen.real >= s.gmgnMaxPerDay) return;
  seen.keys.add(key);
  if (from.paper) seen.paper++;
  else seen.real++;
  seen.inFlight++;
  const startedAt = Date.now();
  // sinceSignalMs: real rows are read after our buy, paper rows at the signal; compare with care.
  const log = (row: Record<string, unknown>) =>
    appendJsonl("data/gmgn.jsonl", {
      ts: startedAt,
      mint,
      wallet: from.wallet,
      paper: from.paper,
      sinceSignalMs: startedAt - from.signalAt,
      ...row,
    });
  const backOff = (err: unknown) => {
    const how = gmgnBackoff(err);
    if (how === "off") seen.pausedUntil = Infinity; // no CLI or key: off until tomorrow
    else if (how === "pause") seen.pausedUntil = Date.now() + GMGN_PAUSE_MS;
  };
  coinFacts(mint)
    .then(
      (got) => {
        if (got.failed) backOff(got.failed);
        log({ facts: got.facts, ...(got.error ? { error: got.error } : {}) });
      },
      (err: unknown) => {
        backOff(err);
        log({ error: gmgnError(err, "GMGN read failed") });
      },
    )
    .finally(() => seen.inFlight--);
}
