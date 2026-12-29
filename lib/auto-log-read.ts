// Reading data/auto.jsonl back for the desk: today's rows, closed positions and one coin's story, cached briefly.
import { type ClosedPosition, closedPositions, parseAutoLog, skipRows } from "./auto-log";
import { engine, LOG, today } from "./auto-engine";
import { open, stat } from "node:fs/promises";

// Today's rows are at the end of the file: this much of its tail is plenty for 500 of them.
export const LOG_TAIL_BYTES = 2 * 1024 * 1024;

// The page asks every 10 s: the log it shows is at most this old.
export const LOG_CACHE_MS = 30_000;

// Rows the Log tab gets: today's log lines, and as many skip lines.
export const LOG_ROWS = 500;

/** The log rows plus today's rule skips, each capped at `limit` (so up to twice that in all): thousands of skips a day must not push buys and sells out. */
export function withSkips(rows: ReturnType<typeof parseAutoLog>, limit = LOG_ROWS) {
  const skips = engine()?.buySkips;
  return skips ? [...rows, ...skipRows(skips, today(), limit)].sort((a, b) => b.at - a.at) : rows;
}

// The desk's P/L curve and closed panel, and the agent's closed tool (at most 50).
export const CLOSED_SHOWN = 50;

export type LogCache = { key: string; at: number; rows: ReturnType<typeof parseAutoLog>; closed: ClosedPosition[] };

/**
 * Today's log rows and the last closed positions from data/auto.jsonl, parsed from the file's tail and
 * cached: the page asks for both every 10 s. Empty with no log file yet (fresh data dir).
 */
export async function readLogCache(): Promise<Pick<LogCache, "rows" | "closed">> {
  const g = globalThis as typeof globalThis & { __pfbotLogCache?: LogCache };
  try {
    // The log grows on nearly every poll, so a size/mtime key alone missed every time: a fresh cache is
    // kept LOG_CACHE_MS regardless, so the 2 MB parse runs at most that often on the exits' event loop.
    // ponytail: TTL, not an incremental tail read; read only the appended bytes if this still shows up.
    const cached = g.__pfbotLogCache;
    if (cached && Date.now() - cached.at < LOG_CACHE_MS && cached.key.endsWith(`:${today()}`)) return cached;
    const st = await stat(LOG);
    const key = `${st.size}:${st.mtimeMs}:${today()}`;
    if (cached?.key === key) return cached;
    const fh = await open(LOG, "r");
    try {
      const len = Math.min(st.size, LOG_TAIL_BYTES);
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, st.size - len);
      // A tail that starts mid-line drops that first, partial line.
      let text = buf.toString("utf8");
      if (len < st.size) text = text.slice(text.indexOf("\n") + 1);
      const next: LogCache = { key, at: Date.now(), rows: parseAutoLog(text, today(), LOG_ROWS), closed: closedPositions(text, CLOSED_SHOWN) };
      g.__pfbotLogCache = next;
      return next;
    } finally {
      await fh.close();
    }
  } catch {
    return { rows: [], closed: [] };
  }
}

/**
 * Today's (UTC) buys, skips, adds and sells from data/auto.jsonl, newest first: the Settings tab log.
 * Reads only the file's tail, and only when it changed (the tab asks every 10 s). The rules' in-memory skips are added.
 */
export async function todayLog() {
  return withSkips((await readLogCache()).rows);
}

/** The last CLOSED_SHOWN closed positions, newest first, from the same log read (and cache) as todayLog. */
export async function closedLog(): Promise<ClosedPosition[]> {
  return (await readLogCache()).closed;
}

/** Why a coin was skipped: the reasons kept for it, oldest first. For "why did we miss X". */
export async function explain(mint: string) {
  const e = engine();
  if (!e) return { mint, verdict: "auto engine is off" };
  const skips = e.buySkips?.get(mint);
  return skips ? { mint, verdict: "skipped", reasons: skips.reasons.map((x) => x.why) } : { mint, verdict: "no rule saw it" };
}
