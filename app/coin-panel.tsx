"use client";

// The trade panel's coin facts: the cap trail behind its sparkline, curve flags, market links and intel tiles.
import { useCallback, useSyncExternalStore } from "react";
import { type Flow, noSells } from "@/lib/intel";
import { CLOSE_PROGRESS } from "@/lib/launches";
import { coinUrl, formatUsd } from "@/lib/format";
import type { CoinIntel } from "@/lib/tape";

/** Market cap ticks per mint, in SOL, kept for the sparkline. */
export const capTrail = new Map<string, { t: number; sol: number }[]>();

/** A coin with no tick this long loses its trail: the tape brings new coins all day and the Map never shrank. */
const TRAIL_IDLE_MS = 30 * 60_000;
let trailPruned = Date.now();

export function trail(mint: string, sol: number) {
  if (!(sol > 0)) return;
  const now = Date.now();
  if (now - trailPruned > 60_000) {
    trailPruned = now;
    // A coin with a card on screen keeps its trail: its last cap is the card's price.
    for (const [m, list] of capTrail) if (now - (list.at(-1)?.t ?? 0) > TRAIL_IDLE_MS && !capFns.has(m)) capTrail.delete(m);
  }
  const list = capTrail.get(mint) ?? [];
  if (list.at(-1)?.sol === sol) return;
  list.push({ t: now, sol });
  if (list.length > 240) list.shift();
  capTrail.set(mint, list);
  if (!capFns.get(mint)?.size) return;
  dirty.add(mint);
  frame ??= requestAnimationFrame(notify);
}

// Each card listens to its own coin: a tick redraws that card only, at most once a frame (not the whole desk).
const capFns = new Map<string, Set<() => void>>();
const dirty = new Set<string>();
let frame: number | null = null;

function notify() {
  frame = null;
  const mints = [...dirty];
  dirty.clear();
  for (const m of mints) for (const fn of capFns.get(m) ?? []) fn();
}

function subscribeCap(mint: string, fn: () => void): () => void {
  const fns = capFns.get(mint) ?? new Set();
  capFns.set(mint, fns);
  fns.add(fn);
  return () => {
    fns.delete(fn);
    // Only its own set: a later card on the same coin may have made a new one.
    if (fns.size === 0 && capFns.get(mint) === fns) capFns.delete(mint);
  };
}

/**
 * A coin's cap: the trail's last tick, else the wallet read. The trail is never stale against the read: the server
 * sends every cap change as a tick, a (re)connecting page first gets the last tick of each held coin (sentCaps), a
 * coin back in the wallet set after a gap gets its last tick again, and a mayhem tick clears the trail.
 * Reads carry no time, so they never go into the trail: one in flight could land behind a newer tick.
 */
export function liveCap(mint: string, read?: number | null): number | null {
  return capTrail.get(mint)?.at(-1)?.sol ?? read ?? null;
}

/** Drops a coin's trail (mayhem: no SOL price) and redraws its cards. */
export function untrail(mint: string) {
  if (!capTrail.delete(mint) || !capFns.get(mint)?.size) return;
  dirty.add(mint);
  frame ??= requestAnimationFrame(notify);
}

/** The coin's last trail point; the caller re-renders when a new one lands. */
export function useCapTick(mint: string): { t: number; sol: number } | undefined {
  const subscribe = useCallback((fn: () => void) => subscribeCap(mint, fn), [mint]);
  return useSyncExternalStore(
    subscribe,
    () => capTrail.get(mint)?.at(-1),
    () => undefined,
  );
}

export function CurveFlags({ progress, boost }: { progress?: number | null; boost?: boolean }) {
  const pct = progress == null ? null : Math.round(progress);
  const close = pct != null && pct >= CLOSE_PROGRESS && pct < 100;
  return (
    <span className="curve">
      {pct != null && pct > 0 ? (
        <span className={`meter${close ? " blink" : ""}${pct >= 100 ? " done" : ""}`} aria-label={pct >= 100 ? "graduated" : `${pct}% to graduation`}>
          <span style={{ width: `${Math.min(100, Math.max(0, pct))}%` }} />
        </span>
      ) : null}
      {close || pct === 100 ? <span className={close ? "chip blink" : "chip"}>{pct === 100 ? "graduated" : `${pct}%`}</span> : null}
      {boost ? <span className="chip blink">boost</span> : null}
    </span>
  );
}

export function MarketLinks({ mint }: { mint: string }) {
  return (
    <span className="links">
      <a href={`https://dexscreener.com/solana/${mint}`} target="_blank" rel="noreferrer">
        Dexscreener
      </a>
      <a href={coinUrl(mint)} target="_blank" rel="noreferrer">
        Pump
      </a>
    </span>
  );
}

/** Loose on purpose: these colour a tile, they never hide a coin. grokbot's tighter cuts starved it of coins. */
export const TOP_WALLET_WARN = 8;

export const TOP10_WARN = 60;

export const DEV_WARN = 10;

export function pctOf(n: number | null | undefined): string {
  return n == null ? "—" : `${n < 10 ? n.toFixed(1) : Math.round(n)}%`;
}

export function IntelGrid({ info, flow }: { info?: CoinIntel; flow?: Flow }) {
  const tile = (label: string, value: string, bad = false, title?: string) => (
    <div className={bad ? "tile bad" : "tile"} title={title}>
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
  return (
    <div className="intel">
      {tile("Holders", info?.holders != null ? `${info.holders.toLocaleString()}${info.holdersMore ? "+" : ""}` : "—")}
      {tile("Top wallet", pctOf(info?.topWalletPct), (info?.topWalletPct ?? 0) > TOP_WALLET_WARN, "Biggest wallet, not counting the curve or pool")}
      {tile("Top 10", pctOf(info?.top10Pct), (info?.top10Pct ?? 0) > TOP10_WARN)}
      {tile("Dev", pctOf(info?.devPct), (info?.devPct ?? 0) > DEV_WARN, "Creator's share, from GeckoTerminal")}
      {tile("B/S 5m", flow ? `${flow.buys5m}/${flow.sells5m}` : "—", noSells(flow), flow ? `1h: ${flow.buys1h}/${flow.sells1h}` : undefined)}
      {tile("Liquidity", flow?.liqUsd ? formatUsd(flow.liqUsd) : "—")}
      {info?.xHandle ? (
        <a className="tile link" href={`https://x.com/${info.xHandle}`} target="_blank" rel="noreferrer">
          <span>X</span>
          <strong>@{info.xHandle}</strong>
        </a>
      ) : null}
    </div>
  );
}
