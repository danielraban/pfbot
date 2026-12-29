// The auto engine's state: its types, the one Engine per process, and the log appenders every part writes through.
import type { WalletCheck } from "./copy-check";
import type { ExitReason, SizedBy } from "./cost";
import type { PushedTx } from "./tx-stream";
import { Connection } from "@solana/web3.js";
import { type BookRow, type CopyBook, newBook } from "./copy-book";
import type { HolderSnapshot } from "./tape";
import { boot } from "./auto";
import type { AddBook } from "./launches";
import { settings } from "./env";
import { appendFile, mkdir } from "node:fs/promises";


export type Position = {
  mint: string;
  symbol: string;
  entry: number;
  tokens: number;
  pct: number | null;
  selling: boolean;
  /** A trim (partial copy sell) is running. Separate from selling, so it never blocks a full exit. */
  trimming?: boolean;
  /** Share of a partial sell that arrived while a trim was going out: run right after it. */
  queuedShare?: number;
  retryAt: number;
  openedAt: number;
  /** Highest P/L seen, for the trailing take profit. */
  peakPct: number | null;
  /** Priced by a poll, not on every trade (paired or pool coin): its tick count says nothing about trading. */
  slowPrice?: boolean;
  /** When peakPct was last raised by a tick (the stall sell's clock). */
  peakAt?: number;
  /** Slippage failures in a row on this position's losing exit: the next try sends wider (exitSlippage). */
  slipSteps?: number;
  /** A fake-looking jump (fakeJump) waiting for a second tick near it before it counts. */
  suspectSol?: number;
  /**
   * A copy's runner trim: trimming (going out, or queued to retry; no other exit or runner trim meanwhile, `at` for
   * RUNNER_TRIM_STUCK_MS), or failed (sold nothing for good: normal exits, a full sell, never a runner). Once it
   * sold its share the runner is on: e.runners, rebuilt from runner trim rows at boot.
   */
  runner?: { state: "trimming" | "failed"; at: number };
  /** The COPY_FREE_AT_PCT trim: going out (other exits but the stop loss wait; a slippage fail sent again stays going
   * out), or sold nothing (not tried again). */
  free?: { state: "trimming" | "failed"; at: number };
  /** Free trim slippage fails so far: sent again after TRIM_RETRY_MS, wider, up to FREE_SLIP_TRIES, then failed as above. */
  freeSlipFails?: number;
  /** The stall sell (SNIPE_STALL_SELL_PCT) went out once: never again on this position. */
  stallTrimmed?: boolean;
  /** No stall sell before this (after one that sold nothing). */
  stallRetryAt?: number;
  /** Which rule bought it. Each rule has its own exits (ruleExits). */
  rule?: Rule;
  /** For copies: the wallet it came from. Its time stop and trail apply; its sells only exit a runner. */
  copiedFrom?: string;
  /** A forced exit (the copied wallet sold or added) still owed: retried until it lands. */
  exitWanted?: ExitReason;
  /** A full exit sent but not confirmed in time. Its signature is checked before any resell. */
  pendingExit?: PendingExit;
  /** The exit rule that fired on it (even if the sell failed and is being retried): never add to it again. */
  exitFired?: ExitReason;
  /** A snipe add landed after an exit fired: once that sell lands, the add's tokens are sold too. */
  addAfterExit?: boolean;
  /** Time stop clock, when it differs from openedAt (a snipe add restarts it). */
  timeStopFrom?: number;
  /** A snipe add's own tokens and cost, kept while an exit may still need to sell them apart. */
  addCost?: { tokens: number; sol: number };
  /** When a wallet read first came back without this coin (see MISSING_MS in sync()). */
  missingAt?: number;
  /** Sells refused in a row by the RPC rate limit (429), for the short retry backoff. */
  rateLimited?: number;
  /** Price moves seen since it opened, and whether the dead-coin check (SNIPE_DEAD_SEC) has passed it. */
  ticks?: number;
  /** When this process started tracking it (a restart rebuilds positions with an old openedAt): the no-price alert counts from here. */
  loadedAt?: number;
  /** openedAt is the load time, not a buy time (no buy found in the wallet's history): no hold odds on the desk. */
  openedGuess?: boolean;
  aliveChecked?: boolean;
  /** A full desk sell not confirmed in time (no bot exit goes on top of it until its signature shows it dropped): the bot's tokens it sold and their quoted P/L (booked if tokens stay). landedAt: first seen landed. */
  manualSell?: { at: number; signature?: string; tokens?: number; quotePnlSol?: number | null; landedAt?: number; leftAfter?: number | null };
  checkingManual?: boolean;
  /** The last bot sell went out and may have sold (sent and not failed, or threw): a coin gone now is that exit, not yours. */
  exitMaybeSent?: boolean;
  /** When a sell threw (exitMaybeSent unknown): past BUY_MAY_LAND_MS nothing from it can land. */
  exitThrewAt?: number;
  /** Closed by a confirmed desk sell (bookManualSell), not by sync(): a bot sell that lands after it is not booked. */
  closedByDesk?: boolean;
};

/** "hand": a desk buy with its stop loss box ticked (HAND_STOP_LOSS_PCT only). */
export type Rule = "launch" | "copy" | "hand";

/** Rules whose coins GMGN's figures chose: no RPC holder check, and they never wait for another rule's. */
export type PendingExit = { reason: ExitReason; pct: number; pnlSol: number | null; signature?: string; at: number; symbol?: string; tokens?: number };

/** One signalled coin's price after the signal. Written to data/paths.jsonl when RECORD_MS is up. */
export type Recording = {
  mint: string;
  symbol: string;
  rule: Rule;
  at: number;
  capUsdAtSignal: number;
  solUsd: number;
  bought: boolean;
  why: string | null;
  until: number;
  /** The copied wallet whose buy started it: the review's join to its skip. */
  wallet?: string;
  sampleMs?: number;
  /** [ms since signal, market cap in SOL] */
  points: [number, number][];
};

export type AutoBuy = {
  at: number;
  /** When the buy started (a new entry; `at` is when it was logged, after landing): the replay orders walletLeft rows by it. */
  startedAt?: number;
  mint: string;
  symbol: string;
  capUsd: number;
  change1m: number;
  ok: boolean;
  note: string;
  /** A "name reused" coin: compare these against the rest. */
  copy: boolean;
  /** Tokens bought and SOL spent (quote, tip included): the bot's own share, so it never sells yours. */
  tokens?: number;
  spentSol?: number;
  /** Which rule bought it: "copy", or "launch" on old rows ("scale" rows are read back as "copy"). */
  rule: Rule;
  /** An add: more of a coin the bot already holds, bought because it kept rising. */
  add?: boolean;
  /** For snipes: which GMGN list the coin came from (new_creation or near_completion). */
  source?: string;
  /** For snipes: the coin it is priced in when not SOL (OPENAI, CARDS…): bought and sold through Jupiter. */
  quote?: string;
  /** For copies: the wallet copied. */
  copiedFrom?: string;
  /** For copies: where the time went, in ms (see gateAndBuy). */
  timing?: { seenMs: number | null; gateMs: number; prepMs: number | null; sendMs: number | null; landMs: number | null; slotsAfter?: number; ageMs?: number; reentryMs?: number };
  gapAvgPct?: number;
  gapPostPct?: number;
  /** COPY_LOW_CAP or COPY_SIZE_DOWN cut this buy from that size to sizedSol (SOL). Named before COPY_LOW_CAP existed. */
  sizedDownFrom?: number;
  sizedSol?: number;
  sizedBy?: SizedBy;
  /** An add that was due and not sent (noteAddSkip): not an entry. */
  skip?: boolean;
};

export type Exit = {
  at: number;
  mint: string;
  symbol: string;
  reason: ExitReason;
  pct: number;
  ok: boolean;
  pnlSol: number | null;
  note: string;
  /** Tokens this sell took, when it was a trim (so a restart knows what the bot still owns). */
  tokens?: number;
};

/** A wallet on the watchlist. Watch-only (copy false) shows its trades and never buys. */
export type Watched = {
  wallet: string;
  seen: number;
  last: string | null;
  /** Buy when it buys. Our copies of it follow its sells whatever this says. */
  copy: boolean;
  /** Its latest trades, newest first: what it paid or got (SOL, when the logs said) and what the bot did. */
  /** watch: seen while the wallet was watch-only, so the row stays a watched one after a switch to copy (or back). */
  trades: { at: number; mint: string; symbol: string; side: "buy" | "sell"; sol?: number; note?: string; watch?: true; /** Cap in SOL when it traded (tape or its curve event), for the Live row's change since. */ capSol?: number }[];
  /** Display name, when it came from Wallets to try. */
  kol?: string;
  /** The log subscription, for removing it. */
  sub?: number;
  /** When its log subscription opened (ms): every trade since is in copyBought. */
  since?: number;
  /** Listed, not watched: no subscription, never copied. */
  disabled?: boolean;
  /** When Watch all switched it on (ms): disabled WATCH_ALL_IDLE_MS later unless it trades first. Saved, so a restart keeps it. */
  idleOff?: number;
};

/**
 * One entry in data/wallets.json. dropped: a wallet you removed, kept so COPY_WALLET skips it.
 * disabled: listed in the Wallets panel but not watched (no subscription, nothing copied or recorded).
 */
/**
 * A copied wallet's own exits from the desk (data/wallet-exits.json). trailStartPct/trailGivebackPct: its own trailing
 * stop, over COPY_TRAIL (0 = no trail for this wallet; unset = COPY_TRAIL's).
 */
export type WalletExit = { timeStopSec?: number; runnerPct?: number; trailStartPct?: number; trailGivebackPct?: number; maxGapPct?: number; minWalletSol?: number; minAgeSec?: number; autoCopy?: boolean };

export type SavedWallet = { copy?: boolean; kol?: string; dropped?: boolean; disabled?: boolean; idleOff?: number | true };

export type Engine = {
  started: number;
  positions: Map<string, Position>;
  exits: Exit[];
  day: string;
  lossToday: number;
  /** Net SOL on every exit today (UTC), wins and losses: the desk's live P/L. */
  pnlToday?: number;
  timer?: ReturnType<typeof setInterval>;
  syncing?: boolean;
  /** The missing-coin re-read (see MISSING_MS in sync()): one timer queued, and a re-run owed after the running sync. */
  recheckQueued?: boolean;
  syncAgain?: boolean;
  /** Cap ticks per mint for the 1-minute rise. */
  trails: Map<string, { t: number; sol: number }[]>;
  /** Mints the bot already bought (or tried): never twice. */
  tried: Set<string>;
  /** Mints the bot bought, including before a restart: always managed while held. */
  ownBuys: Set<string>;
  /** Coins traded by hand from this wallet, and when: copies skip them for HAND_SKIP_MS. */
  handTraded?: Map<string, number>;
  /** Hand-held coins at the last sync: a coin newly in this set is stamped in handTraded. */
  handHeldPrev?: Set<string>;
  /** "wallet:mint" a copied wallet already held when it bought (an add we skipped), and when: a buy back within
   * HAND_SKIP_MS is a re-entry. */
  heldEarlier?: Map<string, number>;
  /**
   * Mint -> tokens the bot bought and SOL it spent on them. Exits sell only these, so tokens you bought
   * by hand in the same coin are never sold. Missing for buys logged before this was tracked.
   */
  own?: Map<string, { tokens: number; sol: number }>;
  /** Mint -> when the bot's last buy of it went out. A buy can land up to ~90s later. */
  sentAt?: Map<string, number>;
  /** Mint -> the rule that bought it (from the log too, so it survives a restart). */
  ruleOf: Map<string, Rule>;
  /** Copy trading: signatures already handled, the live subscription, and what it has seen. */
  copySeen: Set<string>;
  /** Copied wallets' txs the stream pushed, by signature, kept STREAM_KEEP_MS: the log path takes its read from here. */
  streamTxs?: Map<string, { tx: PushedTx; at: number }>;
  /** Log paths waiting on the stream's copy of a tx, by signature (several: two copied wallets in one tx). */
  streamWaiters?: Map<string, ((tx: PushedTx | "failed" | null) => void)[]>;
  /** One entry per watched wallet: trades seen, the last thing it did, and whether we copy it. */
  copy: Watched[];
  /** Wallets you dropped from the Wallets list: COPY_WALLET does not add them back. Saved in data/wallets.json. */
  kolDropped?: Set<string>;
  /** Saved wallets that could not be subscribed at boot: kept in data/wallets.json, never silently deleted. */
  unsubscribed?: Record<string, SavedWallet>;
  /** The connection every copy subscription shares. */
  copyConn?: Connection;
  /** Mint -> the wallet we copied it from (also rebuilt from the log on restart). */
  copiedFromOf: Map<string, string>;
  /** Copies: mint -> market cap (USD) at the copied wallet's price from the buy row, then at our fill once read: picks its time stop. */
  copyCapOf?: Map<string, number>;
  /** Copies bought by the under-cap recheck: their time stop is at least RECHECK_MIN_STOP_SEC (memory only). */
  rechecked?: Set<string>;
  freed?: Set<string>;
  /** Copies held past their time stop, by rule or the desk's Hold button: trail and stop loss only. */
  timeHeld?: Map<string, number>;
  /** How our copies of each wallet did (from the log too), and today's pause limits. */
  copyBook: CopyBook;
  /** Watch-only round trips still open: `wallet:mint` -> curve cap just after its buy (0 while being read). */
  paperOpen?: Map<string, { cap: number; at: number; symbol: string }>;
  /** Open positions -> their coin's creator and the log subscription watching it sell. */
  /** Open copies whose entry COPY_LOW_CAP or COPY_SIZE_DOWN resized: mint -> entry size / uncut size, for its adds. Rebuilt from the log at boot. */
  entryRatio?: Map<string, { ratio: number; by: SizedBy }>;
  /** Copied buys: mint -> the copied wallet's price (SOL per token, from its trade event), for the entry gap. */
  theirEntry?: Map<string, { wallet: string; solPerToken: number; postSolPerToken?: number; tipLamports?: number }>;
  /** The trading wallet's SOL, re-read whenever the wallet changes (and every few minutes as a fallback). */
  solBal?: { sol: number; at: number };
  /** Settles once the log replay has filled copyBook: the pause check waits for it. */
  bookReady?: Promise<void>;
  /** autoCopy keys in data/wallet-exits.json already warned about: not in the Wallets list. */
  autoCopyWarned?: Set<string>;
  /** A Watch all idle sweep is running (sweepIdle): the next tick skips. */
  idleSweeping?: boolean;
  /** Coins the desk cannot buy (graduated, not SOL-priced): later copies of them are skipped quietly. */
  cantBuy: Set<string>;
  /** Mint -> when Jupiter last had no route for it. Brief: a brand-new coin is often not indexed yet. */
  noRouteAt?: Map<string, number>;
  /** Copied wallets that could not be subscribed, and why (shown on the page). */
  copyErrors?: string[];
  /** Copy buys still on their way (no position yet). */
  /** wallet:day already logged as a copyPaused row (once a day per wallet). */
  pauseLogged?: Set<string>;
  /** Copy buys still on their way (no position yet): mint -> the wallet copied. */
  copyInFlight: Map<string, string>;
  /** Mint -> last holder-check result (why not, or "ok"), the numbers, and when; rechecked after HOLDER_TTL_MS. */
  risk: Map<string, { why: string; at: number; snap?: HolderSnapshot }>;
  /** Price paths being recorded: every coin a rule signalled on, bought or not. */
  rec: Map<string, Recording>;
  /** Coins the GMGN shadow looked up today (UTC), and a pause after a 429. */
  gmgnSeen?: { day: string; keys: Set<string>; real: number; paper: number; pausedUntil: number; inFlight: number };
  /** Full exits logged as pending before a restart: handed to the position sync() rebuilds. */
  bootPending?: Map<string, PendingExit>;
  /** `wallet:mint` -> raw tokens seen bought by a copied wallet and not yet seen sold. */
  copyBought?: Map<string, number>;
  /** "wallet:mint" -> when that wallet's entry into the coin started (chain ms), while it holds some. */
  copyEntryAt?: Map<string, number>;
  /** "wallet:mint" whose holdings so far are small buys only (probes under COPY_MIN_WALLET_SOL) -> when first seen. */
  copySmallOnly?: Map<string, number>;
  /** "wallet:mint" -> when that wallet last sold out of the coin (chain ms): COPY_REENTRY_MIN without a read. */
  copySoldOutAt?: Map<string, number>;
  /** Mints the bot bought (a sent buy, not an add), from the log too: a copy never buys one again. */
  boughtMints?: Map<string, number>;
  /** Mint -> when its position was closed, so a sync that started earlier cannot bring it back. */
  closedAt: Map<string, number>;
  /** Mint -> send time, for buys not yet a position. */
  pending: Map<string, number>;
  /** A daily rotation is due (lib/rotate.ts): set when it started waiting. No new buys until it is done. */
  rotating?: number;
  /** The rotation's last word (shown on the Accounts tab). */
  rotateNote?: string;
  /** Pending buys confirmed on chain: they keep their bought mark at the pending expiry. Any other entry is checked against the wallet. */
  landedBuys?: Set<string>;
  buying: boolean;
  /** Another rule's holder check is running: other rules wait, copies do not. */
  checking?: number;
  buys: AutoBuy[];
  /** The last Check wallet trades run (Wallets tab), or the one going on. */
  walletCheck?: WalletCheck;
  /** Last late-breakout scan: how many coins it read, and the three hottest with why they were not bought. */
  breakout: { at: number; scanned: number; listed: number; near: { mint: string; symbol: string; rise5m: number; why: string }[] } | null;
  /** Price paths written to data/paths.jsonl since boot, when, and the last write error. */
  paths?: { written: number; at?: number; error: string | null };
  /**
   * Mint -> every reason a buy was skipped before it went out (a copycat of a site's CA), in order (repeats of
   * the same reason dropped), kept a day in memory, for "why did we miss X".
   */
  buySkips?: Map<string, { symbol: string; created: number; reasons: { at: number; why: string }[] }>;
  /** Mints in the wallet at the last sync, and the ones you held by hand before the bot bought them. */
  walletMints?: Set<string>;
  /** Per-wallet copy exits from the desk (data/wallet-exits.json): its time stop, seconds after our buy. */
  walletExits?: Record<string, WalletExit>;
  /** What boot dropped from that file as bad (unknown keys, bad fields): written back as is on every desk save. */
  walletExitsKept?: Record<string, unknown>;
  /** data/wallet-exits.json did not parse at boot: desk saves are refused, so your file is not overwritten. */
  walletExitsBroken?: boolean;
  bookBooting?: boolean;
  bookQueue?: BookRow[];
  /** Bumped on each copy/watch switch, auto or by hand: the desk's Copy review drops its cache when it moves. */
  modeVersion?: number;
  /** Seconds after an under-cap copy skip to look once more (desk, COPY_RECHECK_FILE); 0 = off. */
  copyRecheckSec?: number;
  /** Oldest coin a copy buys, minutes (desk, COPY_MAX_AGE_FILE); 0 = any age, unset = COPY_MAX_AGE_MIN. */
  copyMaxAgeMin?: number;
  /** "wallet:mint" already given its one recheck (or waiting for it). */
  copyRechecked?: Set<string>;
  /** Copies whose runner is on (mint -> when the rest was sold): the kept share exits on the wallet's first sell, RUNNER_STOP_PCT or RUNNER_MAX_SEC. Rebuilt from "runner trim" rows at boot. */
  runners?: Map<string, number>;
  /** When walletMints was read (the sync's start). */
  walletMintsAt?: number;
  /** Buys logged "sent, not confirmed yet" too long ago to be pending at boot: bought only if the first wallet read holds them (or an exit row sold them). */
  bootUnconfirmed?: Set<string>;
  coinsPrunedAt?: number;
  handHeld?: Set<string>;
  /** Mint -> quoted tokens of buys whose fill is still being read (settleOwn): exits sell those with SETTLE_SLACK. */
  settling?: Map<string, number>;
  /** Mint -> times the bot stopped owning it (disown). settleOwn skips a fill read across one: it belongs to a closed position. */
  ownEpoch?: Map<string, number>;
  /** Mint -> the last exit booked on it: a snipe add that lands after its position closed leaves the same way. */
  lastExit?: Map<string, ExitReason>;
  /** Mints whose copied wallet has sold some since our copy opened: no copy adds into a coin it is leaving. */
  walletLeaving?: Set<string>;
  /** COPY_RED_EXIT: copies whose wallet sold before they had a price (mint -> when); the first priced check decides. */
  redPending?: Map<string, number>;
  /** Mint -> its snipe adds: landed, tries, one in flight (see addStart / addEnd). */
  snipeAddBook?: Map<string, AddBook>;
  /** Last candidate scan, so the page can show what the buyer is looking at. */
  watching: { tape: number; inBand: number; withFlow: number; bestRise1m: number | null; near: { mint: string; symbol: string; rise1m: number; why: string }[] };
};

export function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/** The engine if it is running: a read that never starts it (and its buying). */
export function peekEngine(): Engine | undefined {
  return (globalThis as typeof globalThis & { __pfbotAuto?: Engine }).__pfbotAuto;
}

export function engine(): Engine | null {
  if (!settings().autoExit) return null;
  const g = globalThis as typeof globalThis & { __pfbotAuto?: Engine };
  if (!g.__pfbotAuto) {
    g.__pfbotAuto = {
      started: Date.now(),
      positions: new Map(),
      exits: [],
      day: today(),
      lossToday: 0,
      trails: new Map(),
      tried: new Set(),
      ownBuys: new Set(),
      ruleOf: new Map(),
      copySeen: new Set(),
      copy: [],
      copiedFromOf: new Map(),
      copyBook: newBook(today()),
      cantBuy: new Set(),
      copyInFlight: new Map(),
      closedAt: new Map(),
      risk: new Map(),
      rec: new Map(),
      pending: new Map(),
      buying: false,
      buys: [],
      watching: { tape: 0, inBand: 0, withFlow: 0, bestRise1m: null, near: [] },
      breakout: null,
    };
    boot(g.__pfbotAuto);
  }
  // A dev hot reload keeps the engine object from older code: fill in fields added since, so new
  // code never reads a missing or old-shaped field. (Its timers still run the old code: restart.)
  const e = g.__pfbotAuto as Partial<Engine> & Engine;
  if (!Array.isArray(e.copy)) e.copy = [];
  for (const c of e.copy) {
    c.copy ??= true; // older entries were all copies
    c.trades ??= [];
    if (!c.copy) for (const t of c.trades) t.watch ??= true; // trades from before the watch flag
  }
  e.copiedFromOf ??= new Map();
  e.paperOpen ??= new Map();
  e.theirEntry ??= new Map();
  if (!e.copyBook) {
    // Hot reload of an engine from before the copy book: it starts empty (no stats, no pauses) until a
    // restart replays the log. Said on the page: dev mode only, npm start always boots fresh.
    e.copyBook = newBook(today());
    (e.copyErrors ??= []).push("copy stats and pauses are empty after a hot reload: restart (npm start)");
  }
  e.copyBook.openFrom ??= new Map();
  e.copyBook.recent ??= new Map();
  if (!e.copyBook.paperDay) {
    // Hot reload of an engine from before paperDay: wallets' 24 h form is empty until a restart replays the log.
    e.copyBook.paperDay = new Map();
    (e.copyErrors ??= []).push("wallets' 24 h paper form on the Live feed is empty after a hot reload: restart (npm start)");
  }
  e.copyBook.closedLate ??= new Map();
  // A book from before the opt-in mark: its autoCopy wallets count as already marked, not reset by a fresh mark now.
  e.copyBook.switched ??= new Set(Object.entries(e.walletExits ?? {}).filter(([, x]) => x.autoCopy).map(([w]) => w));
  e.cantBuy ??= new Set();
  e.noRouteAt ??= new Map();
  if (!(e.copyInFlight instanceof Map)) e.copyInFlight = new Map(); // was a Set before it named the wallet
  e.ruleOf ??= new Map();
  e.copySeen ??= new Set();
  e.rec ??= new Map();
  e.risk ??= new Map();
  e.closedAt ??= new Map();
  e.ownBuys ??= new Set();
  e.own ??= new Map();
  e.sentAt ??= new Map();
  e.trails ??= new Map();
  e.pending ??= new Map();
  e.bootPending ??= new Map();
  e.copyBought ??= new Map();
  return e;
}

/** Appends text under data/; resolves to the error message, or null once written. Failures are said in the terminal. */
export function appendText(path: string, text: string): Promise<string | null> {
  return mkdir("data", { recursive: true })
    .then(() => appendFile(path, text))
    .then(
      () => null,
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`${path} not saved:`, msg);
        return msg;
      },
    );
}

/** Append one JSON line to a data/ file, in the background. Log writes never fail a trade. */
export function appendJsonl(path: string, row: Record<string, unknown>): void {
  void appendText(path, JSON.stringify(row) + "\n");
}

/** One row appended to data/auto.jsonl (the restart replays it), stamped with today's day. Never throws. */
export function appendLog(row: Record<string, unknown>): void {
  appendJsonl(LOG, { ...row, day: today() });
}

export function logExit(e: Engine, exit: Exit, signature?: string, extra?: Record<string, unknown>): void {
  e.exits = [exit, ...e.exits].slice(0, 20);
  appendLog({ ...exit, ...extra, signature });
}

export const LOG = "data/auto.jsonl";
