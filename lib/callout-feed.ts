import { gmgn, gmgnBackoff } from "./gmgn";
import { parseCallerStats, type CallerStats } from "./gmgn-callouts";

/**
 * Watched wallets' GMGN call-out records for the Wallets "Calls" column, each read at most every 6 hours.
 * Read only when the page asks: no timer.
 */

const STATS_MS = 6 * 60 * 60_000;
const PAUSE_MS = 5 * 60_000;
// Records read per background run, a second apart: a cold start with many wallets must not burst GMGN.
const STATS_PER_RUN = 10;
const STATS_GAP_MS = 1_000;
// A wallet whose record failed for its own reason (timeout, bad output) is tried again after this.
const STATS_RETRY_MS = 60_000;

type Slot = {
  stats: Map<string, { at: number; s: CallerStats }>;
  statsPausedUntil: number;
  statsRun?: Promise<void>;
};

function slot(): Slot {
  const g = globalThis as typeof globalThis & { __pfbotCallouts?: Slot };
  return (g.__pfbotCallouts ??= { stats: new Map(), statsPausedUntil: 0 });
}

/** How long to wait after a failed call: a rate limit 5 min, no CLI or key 30 min, anything else 1 min. */
function pauseFor(err: unknown): number {
  console.error("GMGN call-outs failed:", err instanceof Error ? err.message.split("\n")[0] : err);
  const how = gmgnBackoff(err);
  return how === "off" ? 6 * PAUSE_MS : how === "pause" ? PAUSE_MS : 60_000;
}

/** 7d / 30d call records for these wallets: fresh ones from memory, stale ones read one at a time in the background. */
export function callerStats(wallets: string[]): Record<string, CallerStats> {
  const h = slot();
  const stale = wallets.filter((w) => Date.now() - (h.stats.get(w)?.at ?? 0) >= STATS_MS);
  if (stale.length > 0 && !h.statsRun && Date.now() >= h.statsPausedUntil) {
    h.statsRun = (async () => {
      for (const [i, w] of stale.slice(0, STATS_PER_RUN).entries()) {
        if (i > 0) await new Promise((done) => setTimeout(done, STATS_GAP_MS));
        try {
          h.stats.set(w, { at: Date.now(), s: parseCallerStats(await gmgn(["callout", "record", "--chain", "sol", "--wallet", w, "--limit", "1"], "display")) });
        } catch (err) {
          const wait = pauseFor(err);
          // Rate limit or no CLI: stop the queue. Any other error is this wallet's own: skip it so the
          // wallets after it still load, and try it again in a minute (no record shown meanwhile).
          if (gmgnBackoff(err)) {
            h.statsPausedUntil = Date.now() + wait;
            return;
          }
          // Keep a record already loaded: a one-off timeout must not blank a good one.
          h.stats.set(w, { at: Date.now() - STATS_MS + STATS_RETRY_MS, s: h.stats.get(w)?.s ?? { d7: null, d30: null } });
        }
      }
    })().finally(() => {
      h.statsRun = undefined;
    });
  }
  const out: Record<string, CallerStats> = {};
  for (const w of wallets) {
    const s = h.stats.get(w)?.s;
    if (s) out[w] = s;
  }
  return out;
}
