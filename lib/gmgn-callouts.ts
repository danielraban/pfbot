import { num } from "./gmgn-facts.ts";

/**
 * GMGN call-out records (`gmgn-cli callout record`): how a wallet's public token calls did, for the Wallets
 * "Calls" column; nothing trades on them. Pure, so tests import it without the CLI.
 */

export type CallerWindow = { calls: number; avgX: number | null; bestX: number | null; hit2x: number };
/** One caller's record: last 7 and 30 days. */
export type CallerStats = { d7: CallerWindow | null; d30: CallerWindow | null };


/** Pure: the `summary` of a `callout record` body. Null windows where GMGN sent none. */
export function parseCallerStats(raw: unknown): CallerStats {
  const d = raw && typeof raw === "object" && "data" in raw ? (raw as { data: unknown }).data : raw;
  const s = ((d as { summary?: unknown } | null)?.summary ?? {}) as Record<string, Record<string, unknown> | undefined>;
  const win = (w: Record<string, unknown> | undefined): CallerWindow | null =>
    w ? { calls: num(w.total_calls) ?? 0, avgX: num(w.avg_multiplier), bestX: num(w.best_multiplier), hit2x: num(w.hit_2x_count) ?? 0 } : null;
  return { d7: win(s["7d"]), d30: win(s["30d"]) };
}
