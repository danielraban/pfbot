import { gmgn, gmgnBackoff } from "./gmgn";
import { parseWalletProfits, type WalletProfit } from "./wallet-score";

/**
 * GMGN P/L for many wallets at once (`portfolio profits`, up to 100 a call), for the Wallets table. One wallet's answer is reused for 5 minutes; a 429 pauses all calls for 5.
 */

export type ProfitPeriod = "1d" | "7d";

const FRESH_MS = 5 * 60_000;
// A 429 waits 5 min; any other failure (CLI missing, bad key, timeout) waits 1 min instead of retrying every request.
const PAUSE_MS = 5 * 60_000;
const ERROR_PAUSE_MS = 60_000;
const BATCH = 100;

// p null: GMGN had no row for the wallet. Kept with its time, so it is not asked again every request.
type Held = { rows: Map<string, { at: number; p: WalletProfit | null }>; pausedUntil: number; inFlight?: Promise<void> };

function held(period: ProfitPeriod): Held {
  const g = globalThis as typeof globalThis & { __pfbotProfits?: Partial<Record<ProfitPeriod, Held>> };
  g.__pfbotProfits ??= {};
  return (g.__pfbotProfits[period] ??= { rows: new Map(), pausedUntil: 0 });
}

async function refresh(h: Held, stale: string[], period: ProfitPeriod): Promise<void> {
  try {
    for (let i = 0; i < stale.length; i += BATCH) {
      const batch = stale.slice(i, i + BATCH);
      const got = parseWalletProfits(await gmgn(["portfolio", "profits", "--chain", "sol", "--period", period, "--wallet", ...batch], "display"));
      const now = Date.now();
      for (const w of batch) h.rows.set(w, { at: now, p: got.get(w) ?? null });
    }
  } catch (err) {
    h.pausedUntil = Date.now() + (gmgnBackoff(err) === "pause" ? PAUSE_MS : ERROR_PAUSE_MS);
    console.error("GMGN profits failed:", err instanceof Error ? err.message.split("\n")[0] : err);
  }
}

/** P/L for these wallets over the period: fresh ones from memory, the rest in batches. A wallet GMGN has no row for is left out. */
export async function walletProfits(wallets: string[], period: ProfitPeriod): Promise<Record<string, WalletProfit>> {
  const h = held(period);
  // One refresh at a time. Callers that waited on one look again before starting another.
  while (h.inFlight) await h.inFlight;
  const stale = wallets.filter((w) => Date.now() - (h.rows.get(w)?.at ?? 0) >= FRESH_MS);
  if (stale.length > 0 && Date.now() >= h.pausedUntil) {
    h.inFlight = refresh(h, stale, period).finally(() => {
      h.inFlight = undefined;
    });
    await h.inFlight;
  }
  const out: Record<string, WalletProfit> = {};
  for (const w of wallets) {
    const p = h.rows.get(w)?.p;
    if (p) out[w] = p;
  }
  return out;
}
