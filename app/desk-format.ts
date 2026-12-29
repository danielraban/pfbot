// The desk's shared types and plain formatting helpers (no React).
import type { WalletScore } from "@/lib/wallet-score";
import type { DeckState } from "./setup-deck";
import type { CopyStats } from "@/lib/copy-book";
import type { CopyExits } from "@/lib/cost";
import type { CallerStats } from "@/lib/gmgn-callouts";
import type { TradeResult } from "@/lib/trade";
import { chainText } from "@/lib/live-feed";

export type Scored = { ok: boolean; score?: WalletScore; error?: string; at?: number };

// A wallet's GMGN score older than this is read again when the page opens (one GMGN call each).
export const SCORE_STALE_MS = 24 * 60 * 60_000;

// At most this many wallets re-scored per page open: the rest wait for the next open or Score all.
export const SCORE_AUTO_MAX = 10;

export const whole = (n: number) => String(Math.round(n));

/** A link in a new tab, from a click (opened later, after an await, a pop-up blocker would stop it). */
export const openTab = (url: string) => void window.open(url, "_blank", "noopener,noreferrer");

/** Signed whole dollars: +$1,234 / −$56, or "?" with no number. */
export const usd = (n: number | null) => (n == null ? "?" : `${n >= 0 ? "+" : "−"}$${Math.abs(Math.round(n)).toLocaleString()}`);

export const dollars = (n: number) => (n > 0 ? `$${n.toFixed(2)}` : "—");

export type Config = {
  live: boolean;
  maxBuySol: string;
  slippageBps: number;
  tipLamports: number;
  hasWallet: boolean;
};

/** "40s", "12m 5s", "3h 20m", "2d 4h". */
/** A hold time: 42s, 3m 10s, 2h 5m. */
export function holdFor(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ${sec % 60}s`;
  return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
}

export function age(ts: number, now: number): string {
  const s = Math.max(0, Math.floor((now - ts) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  return `${Math.floor(s / 86_400)}d ${Math.floor((s % 86_400) / 3600)}h`;
}


export type WalletKey = "seen" | "mode" | "ours" | "gap" | "paper" | "d1" | "d7" | "calls" | "last";

/** key null: the default order (copied first, then best edge). */
export type WalletSort = { key: WalletKey | null; dir: 1 | -1 };

export const WALLET_SORTS: [WalletKey, string][] = [["ours", "our copies"], ["paper", "if copied"], ["d1", "1 day"], ["d7", "7 days"], ["gap", "entry gap"], ["calls", "calls"], ["last", "last trade"], ["seen", "trades seen"]];

export type AutoState = {
  on: boolean;
  autoBuy: boolean;
  autoBuySol: string;
  takeProfitPct: number;
  stopLossPct: number;
  handStopLossPct: number;
  trailStartPct: number;
  trailGivebackPct: number;
  timeStopSec: number;
  timeStopMinPct: number;
  maxOpen: number;
  maxDailyLossSol: number;
  lossToday: number;
  /** SOL: booked on today's exits, and open positions at their live P/L. */
  pnl?: { today: number; open: number };
  positions: { mint: string; symbol: string; pct: number | null; peakPct?: number | null; stopPct?: number | null; selling: boolean; tokens: number; unpricedMs?: number; rule?: string; entry?: number; openedAt?: number; openedGuess?: boolean; adds?: number; held?: boolean; capUsd?: number; tags?: string[] }[];
  buys: { at: number; mint: string; symbol: string; ok: boolean; note: string; rule?: string; capUsd?: number; copiedFrom?: string; add?: boolean }[];
  exits: { at: number; mint: string; symbol: string; reason: string; pct: number; ok: boolean; pnlSol: number | null; note: string }[];
  switches?: { key: string; label: string; env: string; note: string; envOn: boolean; off: boolean }[];
  /** Helius Sender region picked on the Settings tab; null = HELIUS_SENDER_URL as .env has it. */
  senderRegion?: string | null;
  /** Hostnames in use: RPC reads and websockets (move on restart) and sends (move at once). */
  restartMovesReads?: boolean;
  buying?: DeckState["buying"];
  breakout: { scanned: number; listed: number; near: { mint: string; symbol: string; rise5m: number; why: string }[] } | null;
  copy: {
    wallet: string;
    seen: number;
    last: string | null;
    name?: string | null;
    book?: CopyStats | null;
    paused?: string | null;
    /** Its copies are sold in full this many seconds after our buy (desk or COPY_WALLET_TIME_STOP); null = off. */
    timeStopSec?: number | null;
    /** The desk's own time stop (0 = off on purpose); null = none set on the desk. */
    deskTimeStopSec?: number | null;
    /** Its own trail from the desk (start %, giveback %), or null = COPY_TRAIL's; 0 = no trail for it. */
    trailStartPct?: number | null;
    trailGivebackPct?: number | null;
    /** % of its copy kept past the time stop / take profit, sold on its first sell (0 = off). */
    runnerPct?: number;
    /** What really sells its copies (lib/cost.ts resolvedCopyExits), and its price gap limit. */
    exits?: CopyExits | null;
    maxGapPct?: number;
    /** Its own limits from the desk: null = the .env ones. */
    deskMaxGapPct?: number | null;
    deskMinWalletSol?: number | null;
    deskMinAgeSec?: number | null;
    autoCopy?: boolean;
    paperDay?: { n: number; avgPct: number | null } | null;
    /** Switched on by Watch all (ms), dropped again once idle: auto copy is refused for it. */
    idleOff?: number;
    /** false = watch only. */
    copy?: boolean;
    /** Listed but switched off: not watched, nothing copied. */
    disabled?: boolean;
    /** Display name, when it came from Wallets to try. */
    kol?: string;
    /** GMGN profile: X handle and followers. */
    x?: { handle: string | null; name: string | null; fans: number | null } | null;
    trades?: { at: number; mint: string; symbol: string; side: "buy" | "sell"; sol?: number; note?: string }[];
  }[];
  copyErrors?: string[];
  txStream?: boolean | null;
  txStreamDrops?: number;
  sellErrors?: { at: number; mint: string; error: string }[];
  /** RPC calls and 429s per source in the last minute. */
  rpc?: Record<"main" | "trade" | "tape", { calls: number; limited: number }>;
  copyStopLossPct: number;
  copyDeck?: DeckState["copyDeck"];
  /** COPY_MIN_CAP_USD, and the desk's delay for one recheck of a copy skipped under it (0 = off). */
  copyMinCapUsd?: number;
  /** COPY_MAX_CAP_USD (0 = off). */
  copyMaxCapUsd?: number;
  /** COPY_MIN_AGE_SEC: the default a wallet's own min age falls back to. */
  copyMinAgeSec?: number;
  copyRecheckSec?: number;
  copyMaxAgeMin?: number;
  /** COPY_TRAIL: the copy trail for wallets with no trail of their own. */
  copyTrail?: boolean;
  /** COPY_TIME_STOP_MAX_CAP_USD: per-wallet time stops apply only to copies bought under this cap (0 = all). */
  copyTimeStopMaxCapUsd?: number;
  recording: number;
  /** Price paths written to data/paths.jsonl since boot, and the last write error. */
  paths?: { written: number; at?: number; error: string | null } | null;
  /** Every setting, grouped (lib/env.ts describeSettings). */
  setup?: { group: string; items: { label: string; on: boolean | null; value: string; env: string; note: string }[] }[];
  /** Last snipe poll: launches read, how many passed, why the rest did not. */
  copyOn: boolean;
  sizeProblem: string | null;
};

/** A wallet's 30-day call-outs: how many, and the share that reached 2x. Null with no calls (or not read yet). */
export function callRate(s: CallerStats | undefined): { calls: number; rate: number; w: NonNullable<CallerStats["d30"]> } | null {
  const w = s?.d30;
  return w && w.calls > 0 ? { calls: w.calls, rate: w.hit2x / w.calls, w } : null;
}

// Fewer calls than this sort below every wallet that has enough: 1 of 1 hitting 2x proves nothing.
export const MIN_CALLS = 10;

/** The Wallets "Calls" column: each listed wallet's GMGN call-out record (trade action "callers"). */
export type Callers = Record<string, CallerStats>;


/** What is switched off, and the .env line that switches it on. Empty when everything runs. */
export function autoHints(state: AutoState | null, live: boolean): { what: string; env: string }[] {
  const out: { what: string; env: string }[] = [];
  if (!live) out.push({ what: "Quotes only: Buy and Sell send nothing.", env: "PUMP_LIVE=1" });
  if (!state?.on) {
    out.push({ what: "Auto mode is off: no automatic buys or sells.", env: "AUTO_EXIT=1 and AUTO_BUY=1" });
    return out;
  }
  if (!state.autoBuy) {
    out.push({ what: "Auto buying is off: only exits on your own buys run.", env: "AUTO_BUY=1" });
    return out;
  }
  if (state.sizeProblem) out.push({ what: `Auto buying is stuck: ${state.sizeProblem}.`, env: "AUTO_BUY_SOL equal to or below MAX_BUY_SOL" });
  if (!state.copyOn) out.push({ what: "Auto buying is on, but no wallet is copied. Copy one in the Wallets panel.", env: "Wallets panel" });
  return out;
}

/** Newest buys and exits, merged, for the trade panel. */
export function autoEvents(state: AutoState): { at: number; text: string; bad: boolean }[] {
  return [
    ...state.buys.map((b) => ({ at: b.at, text: `buy ${b.symbol}: ${chainText(b.note)}`, bad: !b.ok })),
    ...state.exits.map((x) => ({
      at: x.at,
      text: `${x.reason} ${x.symbol} at ${x.pct >= 0 ? "+" : ""}${x.pct.toFixed(1)}%${x.pnlSol != null ? ` (${x.pnlSol >= 0 ? "+" : ""}${x.pnlSol.toFixed(4)} SOL)` : ""}: ${chainText(x.note)}`,
      bad: !x.ok,
    })),
  ]
    .sort((a, b) => b.at - a.at)
    .slice(0, 4);
}

export type LeaderRow = {
  wallet: string;
  trades: number;
  closed: number;
  wins: number;
  realizedSol: number;
  openSol: number;
  medianHoldSec: number | null;
  coins: number;
  dev: boolean;
};

/** How our copies of one wallet did, one line. */
export function bookLine(b: CopyStats): string {
  const sol = (v: number) => `${v >= 0 ? "+" : ""}${v.toFixed(3)}`;
  return (
    `our copies: ${b.closed} closed · ${b.wins}w · ${sol(b.netSol)} SOL (today ${sol(b.todayNetSol)})` +
    (b.streak > 0 ? ` · ${b.streak} losses in a row` : "") +
    (b.lagMs != null ? ` · lag ${(b.lagMs / 1000).toFixed(1)}s` : "") +
    (b.skipped > 0 ? ` · ${b.skipped} missed${b.lastSkip ? ` (last: ${b.lastSkip})` : ""}` : "")
  );
}

/** Watch-only: what copying it would have earned, at our buy size. */
export function paperLine(p: CopyStats["paper"], buySol: number): string {
  const sol = (p.sumPct / 100) * buySol;
  return `if copied: ${p.closed} round trips · ${p.wins}w · avg ${p.sumPct / p.closed >= 0 ? "+" : ""}${(p.sumPct / p.closed).toFixed(1)}% · ≈ ${sol >= 0 ? "+" : ""}${sol.toFixed(3)} SOL at ${buySol} SOL (estimate: curve or DexScreener prices, no stop)`;
}

/** GMGN's 7-day stats for a wallet, one line. Information only: it never blocks Copy. */
export function scoreLine(s: WalletScore): string {
  const short = `${s.wallet.slice(0, 4)}…${s.wallet.slice(-4)}`;
  const hold = s.avgHoldSec == null ? "?" : s.avgHoldSec < 120 ? `${Math.round(s.avgHoldSec)}s` : `${Math.round(s.avgHoldSec / 60)}m`;
  return (
    `${s.name ? `${s.name} · ` : ""}${short} 7d: ${s.realizedUsd >= 0 ? "+" : "−"}$${Math.abs(Math.round(s.realizedUsd)).toLocaleString()} realized` +
    ` (${s.roi >= 0 ? "+" : ""}${Math.round(s.roi * 100)}%) · ${Math.round(s.winrate * 100)}% wins · ${s.coins} coins · ${s.buys} buys` +
    ` · avg hold ${hold}${s.avgBuyUsd != null ? ` · avg buy $${Math.round(s.avgBuyUsd)}` : ""}` +
    (s.warnings.length > 0 ? ` · careful: ${s.warnings.join("; ")}` : " · nothing stood out")
  );
}

export function holdLabel(sec: number | null): string {
  if (sec == null) return "—";
  return sec < 90 ? `${Math.round(sec)}s` : `${Math.round(sec / 60)}m`;
}

// Stablecoins count at $1; every other wallet coin is priced off its live pump market cap.
export { USD_STABLES as STABLES } from "@/lib/cost";

// Significant digits, so a dust balance reads 0.00012 rather than 0.
export const tokenCount = new Intl.NumberFormat("en-US", { notation: "compact", maximumSignificantDigits: 3 });

export const BASE58_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;


export function shortMint(mint: string): string {
  return `${mint.slice(0, 4)}…${mint.slice(-4)}`;
}

export function describe(result: TradeResult): string {
  // A send that did not land still has a signature worth checking on Solscan.
  if (!result.ok) return [result.error ?? "failed", result.signature ?? ""].filter(Boolean).join(" · ");
  const parts = [
    !result.sent ? "not sent" : result.pending ? "sent, not confirmed" : `landed in ${result.landMs}ms (sender ack ${result.sendMs}ms)`,
    result.tokens ? `${result.tokens} tokens` : "",
    result.sol ? `${result.sol} SOL` : "",
    result.venue ?? "",
    result.note ?? "",
    result.signature ?? "",
  ];
  return parts.filter(Boolean).join(" · ");
}

/** Closed trades on the P/L curve, and in the side panel. */
export const CURVE_TRADES = 40;

export const CLOSED_PANEL = 10;

/** The rail's order, also keys 1-7. */
export const RAIL = [
  { key: "live", label: "Live", icon: "live" },
  { key: "wallets", label: "Wallets", icon: "wallet" },
  { key: "accounts", label: "Accounts", icon: "accounts" },
  { key: "agent", label: "Agent", icon: "agent" },
  { key: "launch", label: "Launch", icon: "launch" },
  { key: "launched", label: "Launched", icon: "launched" },
  { key: "settings", label: "Settings", icon: "settings", bottom: true },
] as const;

export const PAGES = RAIL.map((r) => r.key);
