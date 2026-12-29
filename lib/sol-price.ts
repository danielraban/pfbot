// Coinbase stays as the fallback. One call a minute, keyless (lite-api), so it never spends the swap path's
// JUPITER_API_KEY budget.
const SOURCES: [string, (body: unknown) => unknown][] = [
  ["https://lite-api.jup.ag/price/v3?ids=So11111111111111111111111111111111111111112", (b) => (b as Record<string, { usdPrice?: number }>)?.So11111111111111111111111111111111111111112?.usdPrice],
  ["https://api.coinbase.com/v2/prices/SOL-USD/spot", (b) => (b as { data?: { amount?: string } })?.data?.amount],
];

type Cache = { usd: number; at: number; pending?: Promise<number> };

function cache(): Cache {
  const g = globalThis as typeof globalThis & { __pfbotSol?: Cache };
  if (!g.__pfbotSol) g.__pfbotSol = { usd: 0, at: 0 };
  return g.__pfbotSol;
}

/** SOL/USD, cached for a minute. 0 until the first quote lands. */
export function solUsd(): Promise<number> {
  const slot = cache();
  if (slot.usd > 0 && Date.now() - slot.at < 60_000) return Promise.resolve(slot.usd);
  // One fetch at a time: a burst of callers shares it.
  slot.pending ??= fetchUsd(slot).finally(() => {
    slot.pending = undefined;
  });
  return slot.pending;
}

async function fetchUsd(slot: Cache): Promise<number> {
  for (const [url, pick] of SOURCES) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(4_000) });
      const usd = Number(pick(await res.json()));
      if (Number.isFinite(usd) && usd > 0) {
        slot.usd = usd;
        slot.at = Date.now();
        return usd;
      }
    } catch {
      // try the next source; if all fail, keep the last price
    }
  }
  return slot.usd;
}

/** Last SOL/USD without waiting (0 before the first quote); refreshes in the background when stale. */
export function solUsdNow(): number {
  void solUsd();
  return cache().usd;
}
