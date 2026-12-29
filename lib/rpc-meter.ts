/**
 * RPC calls per source over the last minute (who uses the Helius limit), shown in the Settings status. No
 * imports: tested directly.
 */
export type RpcSource = "main" | "trade" | "tape";

const WINDOW_MS = 60_000;

type Meter = { hits: Record<RpcSource, { at: number; limited: boolean }[]> };

function meter(): Meter {
  const g = globalThis as typeof globalThis & { __pfbotRpcMeter?: Meter };
  return (g.__pfbotRpcMeter ??= { hits: { main: [], trade: [], tape: [] } });
}

/** One HTTP call to the RPC; limited = it answered 429. */
export function noteRpc(source: RpcSource, limited: boolean, now = Date.now()): void {
  const list = meter().hits[source];
  list.push({ at: now, limited });
  while (list.length > 0 && list[0]!.at < now - WINDOW_MS) list.shift();
}

/** Calls and 429s per source in the last minute. */
export function rpcCounts(now = Date.now()): Record<RpcSource, { calls: number; limited: number }> {
  const out = {} as Record<RpcSource, { calls: number; limited: number }>;
  for (const [source, list] of Object.entries(meter().hits) as [RpcSource, { at: number; limited: boolean }[]][]) {
    const recent = list.filter((h) => h.at >= now - WINDOW_MS);
    out[source] = { calls: recent.length, limited: recent.filter((h) => h.limited).length };
  }
  return out;
}
