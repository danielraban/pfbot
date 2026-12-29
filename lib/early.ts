/**
 * Reads started ahead of the step that needs them (a copy's curve read at its signal, lib/trade.ts curveEarly),
 * handed over once and only while young. Not a cache: each is taken by the one use it was started for, or dropped.
 * Pure: no sibling imports, so tests load it directly.
 */
export class EarlyReads<T> {
  private reads = new Map<string, { at: number; read: Promise<T> }>();
  private readonly maxMs: number;
  constructor(maxMs: number) {
    this.maxMs = maxMs;
  }

  /** Start-time noted; a failed read never becomes an unhandled rejection. */
  put(key: string, read: Promise<T>, now = Date.now()): void {
    read.catch(() => undefined);
    this.reads.set(key, { at: now, read });
    for (const [k, v] of this.reads) if (now - v.at > this.maxMs) this.reads.delete(k);
  }

  /** The read for key if it is younger than maxMs, once (it is gone after). */
  take(key: string, now = Date.now()): Promise<T> | undefined {
    const hit = this.reads.get(key);
    if (!hit) return undefined;
    this.reads.delete(key);
    return now - hit.at < this.maxMs ? hit.read : undefined;
  }
}
