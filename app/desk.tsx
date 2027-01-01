"use client";

import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Bag, TradeResult } from "@/lib/trade";
import { changePct } from "@/lib/cost";
import type { ClosedPosition } from "@/lib/auto-log";
import type { WalletProfit } from "@/lib/wallet-score";
import { AgentView } from "./agent-view";
import { LaunchedView, LaunchView } from "./launch-view";
import { type Account, AccountsView, CopyFunding, GroupTrade, OrderBox, post as postAccounts, WalletTrade, walletLabel as accountLabel } from "./accounts-view";
import type { WalletOrder } from "@/lib/wallet-orders";
import { CopyReview } from "./copy-review";
import { WalletCheck } from "./wallet-check";
import { WhyView } from "./why-view";
import type { Candidate } from "@/lib/wallet-finder";
import type { Flow } from "@/lib/intel";
import { LIVE_COPY_RULE } from "@/lib/copy-book";
import type { CoinIntel } from "@/lib/tape";
import { CapSpark, MiniSpark, PnlCurve, PositionChart, Ticker, WalletBars } from "./charts";
import { WalletDrawer, type WalletFact } from "./wallet-drawer";
import { pnlCurve, positionLines } from "@/lib/chart-data";
import { CapTarget, CoinLogo, Kpi, PositionCard, Rail, useCapTarget, useFlash, useView, ViewToggle } from "./cards";
import { SetupDeck } from "./setup-deck";
import { coinUrl, pumpCoinIn, walletUrl } from "@/lib/format";
import { Alerts } from "./alerts";
import { BnbFeed } from "./bnb-feed";
import { LiveFeed, type FeedBuy } from "./live-feed";
import { TechFeed } from "./tech-feed";
import { LegitCard } from "./legit-card";
import { SameNameCard } from "./same-name";
import { feedTag } from "@/lib/live-feed";
import { SCORE_STALE_MS, SCORE_AUTO_MAX, type Callers, type AutoState, BASE58_ADDRESS, CLOSED_PANEL, CURVE_TRADES, type Config, type LeaderRow, MIN_CALLS, PAGES, RAIL, STABLES, type Scored, WALLET_SORTS, type WalletKey, type WalletSort, age, autoEvents, autoHints, bookLine, callRate, describe, dollars, holdLabel, openTab, paperLine, scoreLine, shortMint, tokenCount, usd } from "./desk-format";
import { fetchAuto, fetchBalance, listBags, listEntries, postTrade, trade } from "./desk-api";
import { SortTh } from "./sort-th";
import { capTrail, CurveFlags, IntelGrid, liveCap, MarketLinks, trail, untrail, useCapTick } from "./coin-panel";
import { ClosedPanel } from "./closed-panel";
import { holdOdds } from "@/lib/hold-odds";
import { SettingsView } from "./settings-view";





/** Redraws its children on each new tick of one coin, without the rest of the desk. */
function LiveCap({ mint, children }: { mint: string; children: () => ReactNode }) {
  useCapTick(mint);
  return children();
}

/** Symbols of coins bought from the Live page, kept for labels until bags name them. */
const FEED_SYMBOLS_MAX = 200;

export function Desk({ config }: { config: Config }) {
  const [now, setNow] = useState(() => Date.now());
  const [mint, setMint] = useState<string | null>(null);
  // The open coin, for the live feed's handlers (set up once, so they cannot read `mint` itself).
  const mintRef = useRef(mint);
  mintRef.current = mint;
  const [sol, setSol] = useState(config.maxBuySol);
  // Desk Buy with a stop loss: the bot sells that buy at HAND_STOP_LOSS_PCT down. Off: the coin is yours alone.
  const [buyStop, setBuyStop] = useState(false);
  // Trade panel: "main" (the bot's wallet, the normal Buy) or an extra wallet's pubkey (Accounts tab).
  const [tradeFrom, setTradeFrom] = useState("main");
  // Coins with a desk trade in flight: only that coin's buttons wait.
  const [busyMints, setBusyMints] = useState<ReadonlySet<string>>(() => new Set());
  const busyOn = (m: string, on: boolean) =>
    setBusyMints((prev) => {
      const next = new Set(prev);
      if (on) next.add(m);
      else next.delete(m);
      return next;
    });
  const locked = (m: string) => busyMints.has(m) || !config.hasWallet;
  /** A trade's result on the status line, naming its coin; a failure on another coin in the last 30 s stays beside it. */
  // One line per coin traded from the desk, newest first, each in its own colour: trades on different coins
  // overlap, and a single shared line let one coin's result hide another's (a failed sell under a landed
  // buy).
  type Retry = { fraction: number; allow: number; impact: number };
  const [tradeLines, setTradeLines] = useState<{ mint: string; text: string; bad: boolean; pending: boolean; at: number; retry?: Retry }[]>([]);
  // Tickers of coins bought from the Live page before they are in the wallet: their trade lines name them too.
  const feedSymbols = useRef(new Map<string, string>());
  const coinLabel = (m: string) => bagsRef.current.find((b) => b.mint === m)?.symbol || feedSymbols.current.get(m) || shortMint(m);
  // A coin opened by a Live Buy: its buy is already out, so no prefetch quote over that buy's line.
  const skipPrefetch = useRef<string | null>(null);
  const setLine = (m: string, text: string, bad: boolean, pending: boolean, retry?: Retry) =>
    setTradeLines((prev) => [{ mint: m, text: `${coinLabel(m)}: ${text}`, bad, pending, at: Date.now(), ...(retry ? { retry } : {}) }, ...prev.filter((l) => l.mint !== m)].slice(0, 6));
  const showResult = (target: string, result: TradeResult, fraction?: number) =>
    setLine(
      target,
      describe(result),
      !result.ok,
      false,
      // Only a sell refused on price impact under the 10% hard cap is offered again.
      fraction != null && !result.sent && result.impactPct != null && result.impactCapPct != null && result.impactPct < result.impactCapPct
        ? { fraction, allow: Math.min(result.impactCapPct, Math.ceil((result.impactPct + 0.5) * 10) / 10), impact: result.impactPct }
        : undefined,
    );
  // Bumped when a trade starts: a quote that comes back after it must not overwrite the trade's line.
  const tradeSeq = useRef(0);
  const [note, setNote] = useState("");
  const [bad, setBad] = useState(false);
  const [bags, setBagsRaw] = useState<Bag[]>([]);
  // First wallet read done: until then "no coins" is unknown, not empty (the Accounts tab's Main row).
  const [bagsRead, setBagsRead] = useState(false);
  const bagsRef = useRef<Bag[]>([]);
  // Coins a Sell all just emptied -> when it landed. A wallet read that STARTED before it landed + 1.5 s (the read lags
  // the sell by a slot or two) leaves the coin out, whenever it finishes: with trades on several coins at once any read
  // (a buy, the poll, the wallet stream) could otherwise bring the sold row back and invite a second Sell all.
  const soldAt = useRef(new Map<string, number>());
  const readBags = (keep: () => boolean = () => true) => {
    const started = Date.now();
    return listBags().then((next) => {
      // A failed read keeps the rows on screen: the next wallet event reads again.
      if (!keep() || !next) return;
      for (const [m, at] of soldAt.current) if (Date.now() - at > 10_000) soldAt.current.delete(m);
      const shown = next.filter((b) => !(started < (soldAt.current.get(b.mint) ?? -Infinity) + 1_500));
      bagsRef.current = shown;
      setBagsRaw(shown);
      setBagsRead(true);
    });
  };
  // Coins of the extra wallet picked at the top ("Viewing wallet"); null while main is picked or before the first read.
  const [pickedBags, setPickedBags] = useState<Bag[] | null>(null);
  // Bumped 3 s and 10 s after an extra wallet's live trade: re-reads the picked wallet's coins.
  const [pickedTick, setPickedTick] = useState(0);
  const [pickedNote, setPickedNote] = useState<{ text: string; bad: boolean; at: number } | null>(null);
  const [pickedBusy, setPickedBusy] = useState<Set<string>>(new Set());
  // The picked wallet's entry (SOL per token) and first buy (SOL) per coin, read after its coins, as main's are.
  const [pickedEntries, setPickedEntries] = useState<Record<string, { entry: number | null; firstSol: number | null }>>({});
  // The picked wallet's take profit / stop loss orders, by coin: read with its coins (they leave when one fires).
  const [pickedOrders, setPickedOrders] = useState<Record<string, WalletOrder>>({});
  // Bumped 15 s after a failed entries read: the next try (holdings may not change for a long time).
  const [entriesRetry, setEntriesRetry] = useState(0);
  // The wallet pickedBags were read for: on a switch the old wallet's coins are still in state for one render.
  const pickedFor = useRef("");
  // Wallet coins with no position, cost or real value (stablecoins, airdrops, dust) fold under one line.
  const [showRest, setShowRest] = useState(false);
  const capTarget = useCapTarget();
  const [walletView, setWalletView] = useView("wallets");
  const [walletTab, setWalletTab] = useState<"list" | "review" | "check">("list");
  // "/" or ⌘K / Ctrl+K jumps to the coin search (not while typing in another field).
  const findRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      const typing = ev.target instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/.test(ev.target.tagName);
      if ((ev.key === "k" && (ev.metaKey || ev.ctrlKey)) || (ev.key === "/" && !typing)) {
        ev.preventDefault();
        findRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  // SOL balance: on load, every 10s, and right after each trade. Every read goes through refreshBalance: reads overlap
  // (poll, wallet event, trade refreshes) and RPC nodes lag, so a read from an older chain slot than the one shown is
  // dropped. A failed read changes nothing. alive: false once its effect is gone.
  const [solBal, setSolBal] = useState<number | null>(null);
  const balSlot = useRef(0);
  const refreshBalance = useCallback((alive: () => boolean = () => true) => {
    void fetchBalance().then((b) => {
      if (!b || !alive() || b.slot < balSlot.current) return;
      balSlot.current = b.slot;
      setSolBal(b.sol);
    });
  }, []);
  // The picked extra wallet's coins too: their caps stream like main's while its cards are shown.
  // Auto engine state, every 3s. A bot buy sent, landed (its position opens), trimmed or sold refreshes
  // the wallet card now and twice more, so a buy still landing shows up and a sold coin drops out.
  const [auto, setAuto] = useState<AutoState | null>(null);
  const autoMark = useRef("");
  useEffect(() => {
    if (!config.hasWallet) return;
    let stop = false;
    const later: ReturnType<typeof setTimeout>[] = [];
    const refresh = () => {
      if (stop) return;
      void readBags(() => !stop);
      refreshBalance(() => !stop);
    };
    // A hidden tab polls nothing: its reads share the Helius limit with buys and stop losses.
    const load = () =>
      !document.hidden &&
      void fetchAuto().then((next) => {
        if (stop || !next) return;
        setAuto(next);
        const held = next.positions.map((p) => `${p.mint}:${p.tokens}`).sort().join();
        const mark = `${next.buys[0]?.at ?? 0}:${next.exits[0]?.at ?? 0}:${held}`;
        if (autoMark.current && mark !== autoMark.current) {
          refresh();
          later.push(setTimeout(refresh, 3_000), setTimeout(refresh, 8_000));
        }
        autoMark.current = mark;
      });
    load();
    const timer = setInterval(load, 3_000);
    return () => {
      stop = true;
      clearInterval(timer);
      later.forEach(clearTimeout);
    };
  }, [config.hasWallet]);
  // Coins the bot manages: its positions, plus a buy of its own that landed in the last 30 s (the position shows on the
  // next poll). Null until the bot's state has loaded: nothing is claimed either way.
  const autoMints = auto ? new Set([...auto.positions.map((p) => p.mint), ...auto.buys.filter((b) => b.ok && Date.now() - b.at < 30_000).map((b) => b.mint)]) : null;
  // The engine knows a position's entry before the wallet's entries read comes back.
  const entryOf = (m: string) => entryByMint[m] ?? auto?.positions.find((p) => p.mint === m)?.entry;
  // Extra wallets (Accounts tab) for the position cards' wallet row, every 60 s: one balance read for all of them.
  // Also reloaded at 3 s and 10 s after an extra wallet's live trade (the RPC lags the send; a rebroadcast lands late),
  // and right after a change on the Accounts tab. A read older than one already applied is dropped; a failed read never
  // blocks an older good one. A picked wallet gone from the list sends the trade panel back to main, for good.
  const [extraWallets, setExtraWallets] = useState<Account[]>([]);
  const extraSeq = useRef(0);
  const extraApplied = useRef(0);
  const extraTimers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const loadExtraWallets = useCallback(() => {
    const seq = ++extraSeq.current;
    void postAccounts<{ ok: boolean; accounts?: Account[] }>({ action: "list" }).then((r) => {
        if (!r?.ok || seq < extraApplied.current) return;
        extraApplied.current = seq;
        const list = (r.accounts ?? []).filter((a) => !a.archived);
        setExtraWallets(list);
        setTradeFrom((t) => (t === "main" || list.some((a) => a.pubkey === t) ? t : "main"));
      });
  }, []);
  // While an extra wallet is viewed, a re-read goes through its load (balances and its coins); else balances only.
  const tradeFromRef = useRef(tradeFrom);
  tradeFromRef.current = tradeFrom;
  // Per coin, so one trade re-reads only that coin's open wallet rows (each read costs RPC calls): now, 3 s and 10 s.
  const [tradeTicks, setTradeTicks] = useState<Record<string, number>>({});
  const afterExtraTrade = useCallback((traded: string) => {
    for (const ms of [0, 3000, 10_000]) setTimeout(() => setTradeTicks((t) => ({ ...t, [traded]: (t[traded] ?? 0) + 1 })), ms);
    extraTimers.current.forEach(clearTimeout);
    extraTimers.current = [3000, 10_000].map((ms) => setTimeout(() => (tradeFromRef.current === "main" ? loadExtraWallets() : setPickedTick((n) => n + 1)), ms));
  }, [loadExtraWallets]);
  // The picked extra wallet's coins: read on pick, every 15 s, and after its trades. One wallet, two RPC reads a time.
  // A new pick starts empty, never with the last wallet's coins or its last sell's note.
  useEffect(() => {
    setPickedBags(null);
    setPickedNote(null);
    setPickedEntries({});
    setPickedOrders({});
  }, [tradeFrom]);
  // Only when its holdings change (a buy or sell), not on every 15 s coin read: each read costs RPC calls per coin.
  // Stablecoins left out: a USDC balance moving changes no entry.
  const pickedKey = (pickedBags ?? []).filter((bag) => !STABLES.has(bag.mint)).map((bag) => `${bag.mint}:${bag.ui}`).join();
  useEffect(() => {
    if (tradeFrom === "main" || !pickedKey || pickedFor.current !== tradeFrom) return;
    let stop = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    void postAccounts<{ ok: boolean; entries?: Record<string, { entry: number | null; firstSol: number | null }> }>({ action: "entries", wallet: tradeFrom }).then((r) => {
      if (stop) return;
      if (r?.ok) setPickedEntries(r.entries ?? {});
      else retry = setTimeout(() => setEntriesRetry((n) => n + 1), 15_000);
    });
    return () => {
      stop = true;
      clearTimeout(retry);
    };
  }, [tradeFrom, pickedKey, entriesRetry]);
  // The supply each held coin's cap counts, for the Entry cap and the "if cap hits" line. Read for new coins, then
  // every 10 min (burns); a coin still missing is asked again after 15 s.
  const [supplyByMint, setSupplyByMint] = useState<Record<string, number>>({});
  const supplyKey = [...new Set([...bags, ...(pickedBags ?? [])].map((bag) => bag.mint))].filter((m) => !STABLES.has(m)).sort().join();
  useEffect(() => {
    if (!supplyKey) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const mints = supplyKey.split(",");
    const load = async () => {
      let missing = document.hidden;
      // 50 a call, the route's limit: a wallet full of airdrops must not push a held coin out.
      for (let i = 0; i < mints.length && !document.hidden; i += 50) {
        const part = mints.slice(i, i + 50);
        const r = await postTrade<Record<string, unknown>>({ action: "supplies", mints: part });
        if (stop) return;
        // Only numbers for the coins asked: an error reply is an object too.
        const got = part.flatMap((m) => (typeof r?.[m] === "number" && r[m] > 0 ? [[m, r[m]] as const] : []));
        if (got.length > 0) setSupplyByMint((prev) => ({ ...prev, ...Object.fromEntries(got) }));
        if (got.length < part.length || document.hidden) missing = true;
      }
      timer = setTimeout(() => void load(), missing ? 15_000 : 10 * 60_000);
    };
    void load();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [supplyKey]);
  useEffect(() => {
    if (tradeFrom === "main") return;
    let stop = false;
    const load = () => {
      // Its SOL too, so the Wallet card's balance is as fresh as its coins (one batched balance read).
      loadExtraWallets();
      void postAccounts<{ ok: boolean; bags?: Bag[] }>({ action: "bags", wallet: tradeFrom }).then((r) => {
        if (stop || !r?.ok) return;
        pickedFor.current = tradeFrom;
        setPickedBags(r.bags ?? []);
      });
      // A local file read, no RPC.
      void postAccounts<{ ok: boolean; orders?: WalletOrder[] }>({ action: "orders", wallet: tradeFrom }).then((r) => {
        if (!stop && r?.ok) setPickedOrders(Object.fromEntries((r.orders ?? []).map((o) => [o.mint, o])));
      });
    };
    load();
    const timer = setInterval(() => !document.hidden && load(), 15_000);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, [tradeFrom, pickedTick, loadExtraWallets]);
  useEffect(() => () => extraTimers.current.forEach(clearTimeout), []);
  useEffect(() => {
    loadExtraWallets();
    const timer = setInterval(() => !document.hidden && loadExtraWallets(), 60_000);
    return () => clearInterval(timer);
  }, [loadExtraWallets]);
  // Top wallets of the last hour (PumpPortal trades on tape coins), every 15 s.
  const [leaders, setLeaders] = useState<{ leaders: LeaderRow[]; trades: number } | null>(null);
  const [leaderNote, setLeaderNote] = useState("");
  useEffect(() => {
    let stop = false;
    const load = () => void postTrade<{ leaders: LeaderRow[]; trades: number }>({ action: "leaders" }).then((r) => !stop && r && setLeaders(r));
    load();
    const timer = setInterval(() => !document.hidden && load(), 15_000);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, []);
  const watched = Array.isArray(auto?.copy) ? auto.copy : [];
  const [page, setPage] = useState<(typeof PAGES)[number]>("live");
  const [launchSeen, setLaunchSeen] = useState(false);
  if (page === "launch" && !launchSeen) setLaunchSeen(true);
  // 1-7 switch pages, Esc closes the open coin. Never while typing, and no key buys or sells.
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.metaKey || ev.ctrlKey || ev.altKey || document.querySelector("dialog[open]") || (ev.target instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/.test(ev.target.tagName))) return;
      const next = PAGES[Number(ev.key) - 1];
      if (next) setPage(next);
      else if (ev.key === "Escape") setMint(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  // A coin picked on one page would hide the next page's sidebar panels (it replaces them): close it on a page switch.
  useEffect(() => setMint(null), [page]);
  // Watched wallets' GMGN call records (the "Calls" column): read once a minute while the Wallets view is open.
  const [callers, setCallers] = useState<Callers | null>(null);
  const [closedLog, setClosedLog] = useState<ClosedPosition[] | null>(null);
  // The closed positions for the sidebar and P/L curve, on every page: a local file read (cached server side), no RPC.
  const autoOn = auto?.on === true;
  useEffect(() => {
    if (!autoOn) return;
    let stop = false;
    const load = () => void postTrade<ClosedPosition[]>({ action: "closed" }).then((list) => !stop && Array.isArray(list) && setClosedLog(list));
    load();
    const timer = setInterval(() => !document.hidden && load(), 10_000);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, [autoOn]);
  // Wallets to bring in (lib/wallet-finder.ts): rebuilt on the server at most every 15 min (3 GMGN calls); asked every
  // 5 min, only while the Wallets view is open.
  const [finds, setFinds] = useState<{ at: number; rows: Candidate[]; error?: string } | null>(null);
  const [findNote, setFindNote] = useState<string | null>(null);
  const findsWanted = page === "wallets";
  useEffect(() => {
    if (!findsWanted) return;
    let stop = false;
    const load = () => void postTrade<{ at: number; rows: Candidate[]; error?: string }>({ action: "candidates" }).then((r) => !stop && r && setFinds(r));
    load();
    const id = setInterval(load, 5 * 60_000);
    return () => {
      stop = true;
      clearInterval(id);
    };
  }, [findsWanted]);
  useEffect(() => {
    if (page !== "wallets") return;
    let stop = false;
    const load = () => void postTrade<Callers>({ action: "callers" }).then((d) => d && !stop && setCallers(d));
    load();
    const timer = setInterval(() => !document.hidden && load(), 60_000);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, [page]);
  // Copied first, then whatever has made (or would have made) the most SOL at our size.
  const buySol = Number(auto?.autoBuySol) || 0;
  const walletEdge = (c: (typeof watched)[number]) => (c.book?.netSol ?? 0) + ((c.book?.paper.sumPct ?? 0) / 100) * buySol;
  const copying = new Set(watched.filter((c) => c.copy !== false).map((c) => c.wallet));
  const [addAddr, setAddAddr] = useState("");
  const [walletNote, setWalletNote] = useState("");
  const [scored, setScored] = useState<Record<string, Scored | "pending">>({});
  const [walletSort, setWalletSort] = useState<WalletSort>({ key: null, dir: -1 });
  // GMGN P/L for every watched wallet, 1 day and 7 days: one batched call each, refreshed every 5 min.
  const [profits, setProfits] = useState<{ "1d": Record<string, WalletProfit>; "7d": Record<string, WalletProfit> } | null>(null);
  useEffect(() => {
    const load = () => void postTrade<{ "1d": Record<string, WalletProfit>; "7d": Record<string, WalletProfit> }>({ action: "walletProfits" }).then((p) => p && setProfits(p));
    load();
    const timer = setInterval(load, 5 * 60_000);
    return () => clearInterval(timer);
  }, []);
  const dayPnl = (w: string): number | null => {
    // Realized only: GMGN's unrealized is every bag still held, not just today's, and swamps the day.
    return profits?.["1d"][w]?.realizedUsd ?? null;
  };
  // A column's value for sorting; null (no data yet) always sorts last, either direction.
  const walletValue = (c: (typeof watched)[number], key: WalletKey): number | string | null => {
    const r = scored[c.wallet];
    const done = r && r !== "pending" ? r : null;
    switch (key) {
      case "seen":
        return c.seen;
      case "mode":
        return c.disabled ? -1 : c.copy === false ? 0 : 1;
      case "ours":
        return c.book && c.book.closed > 0 ? c.book.netSol : null;
      case "gap":
        return c.book && c.book.gap.n > 0 ? c.book.gap.sumPct / c.book.gap.n : null;
      case "paper":
        return c.book?.paper && c.book.paper.closed > 0 ? (c.book.paper.sumPct / 100) * buySol : null;
      case "d1":
        return dayPnl(c.wallet);
      case "calls": {
        // Rate among wallets with MIN_CALLS calls; thin records rank after them (by count), no record last.
        const cr = callRate(callers?.[c.wallet]);
        return cr == null ? null : cr.calls >= MIN_CALLS ? 1 + cr.rate : cr.calls / 1e6;
      }
      case "d7":
        return done?.ok && done.score ? done.score.realizedUsd : (profits?.["7d"][c.wallet]?.realizedUsd ?? null);
      case "last":
        return c.trades?.[0]?.at ?? null;
    }
  };
  // Active: a trade seen in the last hour, or any in GMGN's last 24h (survives a restart; ours keep only the last 20).
  const [activeOnly, setActiveOnly] = useState(false);
  const isActive = (c: (typeof watched)[number]) => (c.trades?.[0]?.at ?? 0) >= now - 60 * 60_000 || ((profits?.["1d"][c.wallet]?.buys ?? 0) + (profits?.["1d"][c.wallet]?.sells ?? 0)) > 0;
  const walletRows = [...watched].filter((c) => !activeOnly || isActive(c)).sort((x, y) => {
    const key = walletSort.key;
    // Default (cards and table): active first, then most profitable (our copies' SOL + paper), disabled last.
    if (!key) return Number(!y.disabled) - Number(!x.disabled) || Number(isActive(y)) - Number(isActive(x)) || walletEdge(y) - walletEdge(x) || Number(y.copy !== false) - Number(x.copy !== false);
    const a = walletValue(x, key);
    const b = walletValue(y, key);
    if (a == null || b == null) return a == null ? (b == null ? 0 : 1) : -1;
    const cmp = typeof a === "string" ? a.localeCompare(String(b)) : a - (b as number);
    return cmp * walletSort.dir || walletEdge(y) - walletEdge(x);
  });
  async function scoreWallet(wallet: string): Promise<Scored> {
    setScored((m) => ({ ...m, [wallet]: "pending" }));
    const r = (await postTrade<Scored>({ action: "walletScore", wallet })) ?? { ok: false, error: "request failed" };
    setScored((m) => ({ ...m, [wallet]: r }));
    return r;
  }
  function scoreText(r: Scored): string {
    return r.ok && r.score ? scoreLine(r.score) : `No score: ${r.error ?? "request failed"}`;
  }
  const [drawer, setDrawer] = useState<string | null>(null);
  const walletMaxNet = Math.max(0, ...watched.map((c) => Math.abs(c.book?.netSol ?? 0)));
  const shortWallet = (w: string) => `${w.slice(0, 4)}…${w.slice(-4)}`;
  const modeSelect = (c: (typeof watched)[number]) => (
    <select
      className={`sell sm ${c.disabled || c.copy === false ? "" : "copybtn"}`}
      title="copying: buys when it buys. watching: shows its trades, never buys. disabled: listed only, not watched."
      value={c.disabled ? "disabled" : c.copy === false ? "watching" : "copying"}
      onChange={(ev) => void setMode(c, ev.target.value as "copying" | "watching" | "disabled")}
    >
      <option value="copying">copying</option>
      <option value="watching">watching</option>
      <option value="disabled">disabled</option>
    </select>
  );
  // Copying but paused for today (COPY_PAUSE_LOSS_SOL / COPY_PAUSE_STREAK): the mode still reads "copying", so say it here.
  const pausedChip = (c: (typeof watched)[number]) =>
    c.paused ? (
      <button type="button" className="auto-chip bad" title={`Paused: ${c.paused}. Its buys are skipped until tomorrow. Click to resume now.`} onClick={() => void resumeWallet(c.wallet)}>
        paused
      </button>
    ) : null;
  const autoChip = (c: (typeof watched)[number]) =>
    c.autoCopy ? (
      <span className="auto-chip" title={c.disabled ? "Auto copy kept, but not checked while disabled: switched again once it is watched" : "Auto copy: copied while its copies win, watched while they lose"}>
        {c.disabled ? "auto · off" : "auto"}
      </span>
    ) : null;
  const walletLabel = (c: (typeof watched)[number]) => {
    const known = c.name ?? c.kol ?? c.x?.name;
    // One KOL can run several wallets: same name, so tell the rows apart.
    const twin = known && watched.filter((o) => (o.name ?? o.kol ?? o.x?.name) === known).length > 1;
    return known ? `${known}${twin ? ` ${shortWallet(c.wallet)}` : ""}` : shortWallet(c.wallet);
  };
  // Off the 1 s clock: these change with the 3 s and 10 s polls.
  const liveInput = useMemo(() => ({ wallets: watched.filter((c) => !c.disabled).map((c) => ({ wallet: c.wallet, name: walletLabel(c), trades: c.trades, paperDay: c.paperDay })), buys: auto?.buys ?? [], exits: auto?.exits ?? [] }), [auto]); // eslint-disable-line react-hooks/exhaustive-deps
  const curvePoints = useMemo(() => pnlCurve((closedLog ?? []).slice(0, CURVE_TRADES)), [closedLog]);
  const closedPanel = useMemo(() => closedLog && closedLog.slice(0, CLOSED_PANEL), [closedLog]);
  /** What a wallet's row and card show: its name, one status line, our result and its last trade. */
  const walletSummary = (c: (typeof watched)[number]) => {
    const t = c.trades?.[0];
    const exits = [c.timeStopSec ? `${c.timeStopSec}s stop` : "", c.trailStartPct ? `trail +${c.trailStartPct}%` : "", c.runnerPct ? `runner ${c.runnerPct}%` : ""].filter(Boolean);
    return {
      name: walletLabel(c),
      status: c.paused ? `paused today: ${c.paused}` : exits.length > 0 ? exits.join(" · ") : c.copy ? "no exits set" : shortWallet(c.wallet),
      ours: c.book && c.book.closed > 0 ? `${c.book.netSol >= 0 ? "+" : ""}${c.book.netSol.toFixed(2)} · ${c.book.wins}/${c.book.closed}` : "—",
      oursTone: c.book && c.book.closed > 0 ? (c.book.netSol >= 0 ? "up" : "down") : "dim",
      lastTrade: t ? `${t.side} ${t.symbol} · ${age(t.at, now)} ago` : "—",
    };
  };
  /** A wallet's full record, for its drawer. */
  const walletFacts = (c: (typeof watched)[number]): WalletFact[] => {
    const r = scored[c.wallet];
    const done = r && r !== "pending" ? r : null;
    const sc = done?.ok ? done.score : undefined;
    const p = c.book?.paper;
    const paperSol = p && p.closed > 0 ? (p.sumPct / 100) * buySol : null;
    const gap = c.book && c.book.gap.n > 0 ? c.book.gap.sumPct / c.book.gap.n : null;
    const d1 = dayPnl(c.wallet);
    const d7 = sc ? sc.realizedUsd : (profits?.["7d"][c.wallet]?.realizedUsd ?? null);
    const p1 = profits?.["1d"][c.wallet];
    const cr = callRate(callers?.[c.wallet]);
    const tone = (n: number | null) => (n == null ? "dim" : n >= 0 ? "up" : "down");
    const sign = (n: number) => (n >= 0 ? "+" : "");
    return [
      { label: "Our copies", value: walletSummary(c).ours, tone: walletSummary(c).oursTone, title: c.book ? bookLine(c.book) : "never copied" },
      { label: "If copied", value: paperSol == null || !p ? "—" : `${sign(paperSol)}${paperSol.toFixed(2)} · ${p.wins}/${p.closed}`, tone: tone(paperSol), title: p && p.closed > 0 ? paperLine(p, buySol) : "no finished round trip watched yet" },
      { label: "Entry gap", value: gap == null ? "—" : `${sign(gap)}${gap.toFixed(1)}%`, tone: gap == null ? "dim" : gap > 5 ? "down" : "", title: "How much more per token our copies paid than the wallet did, on average" },
      { label: "1 day", value: d1 == null ? "—" : usd(d1), tone: tone(d1), title: p1 ? `24h: realized ${usd(p1.realizedUsd)} on ${p1.buys ?? "?"} buys / ${p1.sells ?? "?"} sells` : "GMGN, last 24h: realized USD" },
      { label: "7 days", value: r === "pending" ? "…" : d7 == null ? "—" : usd(d7), tone: tone(d7), title: done ? scoreText(done) : "GMGN, last 7 days: realized USD" },
      { label: "Calls", value: cr ? `${cr.calls} · ${Math.round(cr.rate * 100)}% 2x` : "—", tone: !cr ? "dim" : cr.rate >= 0.3 ? "up" : "", title: "GMGN call-outs it posted, last 30 days: how many, and the share that reached 2x" },
      { label: "Trades seen", value: String(c.seen), title: c.last ?? "" },
    ];
  };
  // Earlier scores (data/wallet-scores.jsonl), so the 7d column is filled after a reload; then
  // score wallets never scored or scored over a day ago, a few per page open.
  const [savedReady, setSavedReady] = useState(false);
  const autoScored = useRef(new Set<string>());
  useEffect(() => {
    void postTrade<Record<string, Scored>>({ action: "walletScores" }).then((saved) => {
      if (saved) setScored((m) => ({ ...saved, ...m }));
      setSavedReady(true);
    });
  }, []);
  const watchedKey = watched.map((c) => c.wallet).join();
  useEffect(() => {
    if (!savedReady) return;
    const stale = watched
      .map((c) => c.wallet)
      .filter((w) => {
        if (autoScored.current.has(w)) return false;
        const r = scored[w];
        if (r === "pending") return false;
        return !r?.ok || Date.now() - (r.at ?? 0) > SCORE_STALE_MS;
      })
      .slice(0, Math.max(0, SCORE_AUTO_MAX - autoScored.current.size));
    if (stale.length === 0) return;
    for (const w of stale) autoScored.current.add(w);
    void (async () => {
      // One at a time: GMGN rate-limits bursts.
      for (const w of stale) await scoreWallet(w);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs when the wallet list or the saved scores arrive, not on every score
  }, [savedReady, watchedKey]);
  async function scoreAll() {
    // One at a time: GMGN rate-limits bursts.
    for (const c of watched) if (!c.disabled) await scoreWallet(c.wallet);
  }
  const [bulkBusy, setBulkBusy] = useState(false);
  // bulkBusy's twin as a ref, for every wallet action: a fast double click runs both handlers before a re-render.
  const walletBusy = useRef(false);
  /** Watch all: every disabled wallet to watching. Disable all: every watch-only wallet to disabled. The server picks the wallets; Disable all skips copied and autoCopy ones. */
  async function setAllModes(to: "watching" | "disabled") {
    // Each watched wallet holds a logs subscription on the RPC.
    if (to === "watching" && !window.confirm("Watch every disabled wallet? Each one adds a log subscription on the RPC. None is copied.")) return;
    if (walletBusy.current) return setWalletNote("Another wallet change is still running: try again in a moment");
    walletBusy.current = true;
    setBulkBusy(true);
    let r: { ok: boolean; error?: string; changed?: number; failed?: string[] } | null;
    try {
      r = await postTrade({ action: "walletsAll", to });
    } finally {
      walletBusy.current = false;
      setBulkBusy(false);
    }
    void fetchAuto().then((next) => next && setAuto(next));
    if (!r?.ok) return setWalletNote(`Not changed: ${r?.error ?? "request failed"}`);
    const failed = r.failed ?? [];
    setWalletNote(
      `${to === "watching" ? `Watching ${r.changed ?? 0}. Any with no trade in 3 min are disabled again.` : `Disabled ${r.changed ?? 0}.`}` +
        (failed.length ? ` Not changed: ${failed.join("; ")}` : ""),
    );
  }
  async function setWallet(wallet: string, want: { copy?: boolean; remove?: boolean; kol?: string; disabled?: boolean }): Promise<string | null> {
    const r = await postTrade<{ ok: boolean; error?: string }>({ action: "walletSet", wallet, ...want });
    void fetchAuto().then((next) => next && setAuto(next));
    return r?.ok ? null : (r?.error ?? "request failed");
  }
  async function addWallets(text: string) {
    // Pasted addresses or pump.fun profile links, one or many.
    const found = [...new Set(text.match(/[1-9A-HJ-NP-Za-km-z]{32,44}/g) ?? [])];
    if (found.length === 0) return setWalletNote("No wallet address in that.");
    const failed: string[] = [];
    for (const w of found) {
      const why = await setWallet(w, {});
      if (why) failed.push(`${w.slice(0, 4)}…${w.slice(-4)}: ${why}`);
    }
    setAddAddr("");
    setWalletNote(`Watching ${found.length - failed.length} more.${failed.length ? ` Not added: ${failed.join("; ")}` : ""}`);
  }
  async function setMode(c: { wallet: string; name?: string | null }, mode: "copying" | "watching" | "disabled") {
    // Copying spends real SOL on every buy it makes.
    if (mode === "copying" && !window.confirm(`Copy ${c.name ?? c.wallet.slice(0, 4) + "…" + c.wallet.slice(-4)} live? Every buy it makes buys ${auto?.autoBuySol ?? "?"} SOL for you.`)) return;
    const why = await setWallet(c.wallet, mode === "disabled" ? { disabled: true } : { copy: mode === "copying", disabled: false });
    setWalletNote(why ? `Not changed: ${why}` : "");
  }
  /** A copied wallet's time stop: seconds after our buy its copies are sold in full. Empty = back to .env. */
  async function setTimeStop(c: { wallet: string }, v: string) {
    // "15s" or "abc" is not a number: say so (sent as NaN, JSON makes it null, which would clear the setting).
    if (v.trim() !== "" && !Number.isFinite(Number(v.trim()))) return setWalletNote(`Time stop not set: "${v}" is not a number of seconds`);
    const r = await postTrade<{ ok: boolean; error?: string }>({ action: "walletTimeStop", wallet: c.wallet, sec: v.trim() === "" ? null : Number(v.trim()) });
    setWalletNote(r?.ok ? "" : `Time stop not set: ${r?.error ?? "request failed"}`);
    void fetchAuto().then((next) => next && setAuto(next));
  }
  /** A coin bought elsewhere: the bot takes it at the chain's entry and sells it all at the hand stop loss. */
  async function stopHeld(mint: string, pct: number | null) {
    const stop = auto?.handStopLossPct ?? 50;
    // Already past the stop: the first price tick sells it all.
    if (pct != null && pct <= -stop && !window.confirm(`${coinLabel(mint)} is already ${Math.round(pct)}%: a −${stop}% stop sells all of it right away. Set it?`)) return;
    busyOn(mint, true);
    const r = await postTrade<{ ok: boolean; error?: string }>({ action: "stopHeld", mint });
    busyOn(mint, false);
    setLine(mint, r?.ok ? `stop loss −${auto?.handStopLossPct ?? 50}% set on all of it` : `No stop: ${r?.error ?? "request failed"}`, !r?.ok, false);
    void fetchAuto().then((next) => next && setAuto(next));
  }
  /** Cancels an open copy's time stop and take profit: the trail and stop loss sell it. */
  async function holdCopy(mint: string) {
    const r = await postTrade<{ ok: boolean; error?: string }>({ action: "holdCopy", mint });
    setWalletNote(r?.ok ? "" : `Not held: ${r?.error ?? "request failed"}`);
    void fetchAuto().then((next) => next && setAuto(next));
  }
  async function setTrail(c: { wallet: string }, v: string) {
    const [a, b] = v.trim().split(/[\s,/]+/).filter(Boolean);
    if (a != null && !Number.isFinite(Number(a))) return setWalletNote(`Trail not set: "${v}" is not "start giveback" (e.g. 20 15)`);
    if (a != null && Number(a) > 0 && (b == null || !Number.isFinite(Number(b)))) return setWalletNote(`Trail not set: give a drop % too (e.g. ${a} 15)`);
    const r = await postTrade<{ ok: boolean; error?: string }>({ action: "walletTrail", wallet: c.wallet, startPct: a == null ? null : Number(a), givebackPct: b == null ? null : Number(b) });
    setWalletNote(r?.ok ? "" : `Trail not set: ${r?.error ?? "request failed"}`);
    void fetchAuto().then((next) => next && setAuto(next));
  }
  /** A copied wallet's runner: % of the copy kept at the time stop, sold on the wallet's first sell. */
  async function setRunner(c: { wallet: string }, v: string) {
    if (v.trim() !== "" && !Number.isFinite(Number(v.trim()))) return setWalletNote(`Runner not set: "${v}" is not a number`);
    const r = await postTrade<{ ok: boolean; error?: string }>({ action: "walletRunner", wallet: c.wallet, pct: v.trim() === "" ? null : Number(v.trim()) });
    setWalletNote(r?.ok ? "" : `Runner not set: ${r?.error ?? "request failed"}`);
    void fetchAuto().then((next) => next && setAuto(next));
  }
  async function setWalletLimit(c: { wallet: string }, action: "walletMinBuy" | "walletGap" | "walletMinAge", v: string) {
    const what = action === "walletGap" ? "Gap" : action === "walletMinAge" ? "Min age" : "Min buy";
    if (v.trim() !== "" && !Number.isFinite(Number(v.trim()))) return setWalletNote(`${what} not set: "${v}" is not a number`);
    const r = await postTrade<{ ok: boolean; error?: string }>({ action, wallet: c.wallet, value: v.trim() === "" ? null : Number(v.trim()) });
    setWalletNote(r?.ok ? "" : `${what} not set: ${r?.error ?? "request failed"}`);
    void fetchAuto().then((next) => next && setAuto(next));
  }
  async function setAutoCopy(wallet: string, on: boolean) {
    // A second click before the refresh would send the same stale "on" again: ignored until the drawer shows the new state.
    if (walletBusy.current) {
      setWalletNote("Another wallet change is still running: try again in a moment");
      return;
    }
    walletBusy.current = true;
    setBulkBusy(true);
    try {
      const r = await postTrade<{ ok: boolean; error?: string; warning?: string }>({ action: "walletAutoCopy", wallet, on });
      setWalletNote(r?.ok ? (r.warning ? `Auto copy ${on ? "on" : "off"}, ${r.warning}` : "") : `Auto copy not set: ${r?.error ?? "request failed"}`);
      const next = await fetchAuto();
      if (next) setAuto(next);
    } finally {
      walletBusy.current = false;
      setBulkBusy(false);
    }
  }
  /** autoCopy on for every watched wallet: each starts copying once its paper copies earn it (real SOL from then on). */
  async function autoCopyWatched() {
    if (!window.confirm(`Turn on auto copy for every watched wallet? Each one starts buying with real SOL once its paper copies since then (last 24 h) show ${LIVE_COPY_RULE}.`)) return;
    if (walletBusy.current) return setWalletNote("Another wallet change is still running: try again in a moment");
    walletBusy.current = true;
    setBulkBusy(true);
    try {
      const r = await postTrade<{ ok: boolean; error?: string; changed?: number; skipped?: number; unsaved?: string }>({ action: "autoCopyWatched" });
      setWalletNote(r?.ok ? `Auto copy on for ${r.changed ?? 0} watched wallets${r.skipped ? `; ${r.skipped} left out (switched on by Watch all, or a bad address)` : ""}${r.unsaved ? `; ${r.unsaved}` : ""}` : `Auto copy not set: ${r?.error ?? "request failed"}`);
    } finally {
      walletBusy.current = false;
      setBulkBusy(false);
    }
    void fetchAuto().then((next) => next && setAuto(next));
  }
  async function resumeWallet(wallet: string) {
    await postTrade({ action: "copyResume", wallet });
    void fetchAuto().then((next) => next && setAuto(next));
  }
  /** Start copying; says how it went, for whichever panel the click came from. */
  async function copyWallet(wallet: string, kol?: string): Promise<{ text: string; bad: boolean }> {
    // Copying spends real SOL on every buy it makes.
    if (!window.confirm(`Copy ${wallet.slice(0, 4)}…${wallet.slice(-4)} live? Every buy it makes buys ${auto?.autoBuySol ?? "?"} SOL for you.`)) return { text: "", bad: false };
    const r = await postTrade<{ ok: boolean; error?: string }>({ action: "walletSet", wallet, copy: true, kol });
    void fetchAuto().then((next) => next && setAuto(next));
    return r?.ok
      ? { text: `Copying ${wallet.slice(0, 4)}…${wallet.slice(-4)} now. Saved in the Wallets panel, so it stays after a restart.`, bad: false }
      : { text: `Not copied: ${r?.error ?? "request failed"}`, bad: true };
  }
  useEffect(() => {
    if (!config.hasWallet) return;
    let stop = false;
    const load = () => !document.hidden && refreshBalance(() => !stop);
    load();
    const timer = setInterval(load, 10_000);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, [config.hasWallet]);
  // Entry prices load after the wallet, so Sell all shows the moment a buy lands.
  const [entryByMint, setEntryByMint] = useState<Record<string, number | null>>({});
  // The first buy of each held coin, in SOL: the Add 25% / 50% buttons are sized from it.
  const [firstBuyByMint, setFirstBuyByMint] = useState<Record<string, number | null>>({});
  const bagKey = bags.map((bag) => `${bag.mint}:${bag.ui}`).join();
  useEffect(() => {
    if (!bagKey) return;
    let stop = false;
    void listEntries().then((next) => {
      if (stop) return;
      setEntryByMint(Object.fromEntries(Object.entries(next).map(([m, v]) => [m, v.entry])));
      setFirstBuyByMint(Object.fromEntries(Object.entries(next).map(([m, v]) => [m, v.firstSol])));
    });
    return () => {
      stop = true;
    };
  }, [bagKey]);
  // The server prices only what it is told about: the wallet's coins and the coin open in the trade panel.
  // The server prices only the first 10 (BAGS_CAP): the open coin, then by value, so stablecoins and dust go last.
  // Only the coins on screen: an extra wallet's while it is viewed, else main's (BAGS_CAP slots are not wasted on hidden ones).
  // By the wallet read, not liveCap: ticks would reorder it every second and churn which 10 the server prices.
  const byValue = (tradeFrom !== "main" && pickedBags ? pickedBags : bags).filter((bag) => !STABLES.has(bag.mint)).sort((a, b) => Number(b.ui) * (b.capSol ?? 0) - Number(a.ui) * (a.capSol ?? 0));
  const bagMintKey = [...new Set([...(mint ? [mint] : []), ...byValue.map((bag) => bag.mint)])].join();
  useEffect(() => {
    const send = () =>
      void fetch("/api/tape", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ bags: bagMintKey ? bagMintKey.split(",") : [] }),
      }).catch(() => undefined);
    send();
    // Again every minute: the server stops pricing them 5 minutes after the page goes quiet (closed).
    const timer = setInterval(send, 60_000);
    return () => clearInterval(timer);
  }, [bagMintKey]);
  // The Live page's chain, remembered in this browser.
  const [chain, setChain] = useState<"sol" | "bnb" | "base" | "tech">("sol");
  useEffect(() => {
    try {
      const saved = localStorage.getItem("pfbot-live-chain");
      if (saved === "bnb" || saved === "base" || saved === "tech") setChain(saved);
    } catch {
      // blocked storage: Solana
    }
  }, []);
  const pickChain = (c: "sol" | "bnb" | "base" | "tech") => {
    setChain(c);
    try {
      localStorage.setItem("pfbot-live-chain", c);
    } catch {
      // not saved: the choice holds until reload
    }
  };
  const [feed, setFeed] = useState("connecting");
  const [solPrice, setSolPrice] = useState(0);
  const [flows, setFlows] = useState<Record<string, Flow>>({});
  const [intel, setIntel] = useState<Record<string, CoinIntel>>({});
  const [query, setQuery] = useState("");
  // Curve progress and boost from the live cap ticks, for the trade panel's curve flags.
  const [curveOf, setCurveOf] = useState<Record<string, { progress: number | null; boost: boolean }>>({});

  // The open coin's curve flags wait for the clock: one render a second, not one per tick (busy coins tick every
  // slot). Cap ticks go to the trail, and each card listens to its own coin (LiveCap).
  const pendingCurve = useRef<{ mint: string; progress?: number | null; boost?: boolean } | null>(null);
  useEffect(() => {
    const clock = setInterval(() => {
      setNow(Date.now());
      const cap = pendingCurve.current;
      pendingCurve.current = null;
      if (cap && cap.mint === mintRef.current) {
        setCurveOf((prev) => {
          const was = prev[cap.mint];
          // A tick's null progress (graduated, or unknown) clears the old one; a tick without the field keeps it.
          const next = { progress: "progress" in cap ? (cap.progress ?? null) : (was?.progress ?? null), boost: cap.boost ?? was?.boost ?? false };
          return was && was.progress === next.progress && was.boost === next.boost ? prev : { ...prev, [cap.mint]: next };
        });
      }
    }, 1000);
    return () => clearInterval(clock);
  }, []);
  // P/L today moves only on a close: the header number pulses when it does.
  const pnlFlash = useFlash(auto?.on ? Math.round((auto.pnl?.today ?? 0) * 1000) : null);

  useEffect(() => {
    const es = new EventSource("/api/tape");
    es.onopen = () => setFeed("live");
    es.addEventListener("cap", (ev) => {
      const cap = JSON.parse((ev as MessageEvent).data) as {
        mint: string;
        marketCapSol: number;
        progress?: number | null;
        boost?: boolean;
        mayhem?: boolean;
      };
      // Mayhem has no SOL price: its old trail must not keep showing one.
      if (cap.mayhem) return untrail(cap.mint);
      trail(cap.mint, cap.marketCapSol);
      // Only the coin open in the trade panel: every other tick would re-render the whole desk.
      if (cap.mint === mintRef.current) {
        const was = pendingCurve.current?.mint === cap.mint ? pendingCurve.current : null;
        pendingCurve.current = { mint: cap.mint, ...was, ...("progress" in cap ? { progress: cap.progress } : {}), ...(cap.boost != null ? { boost: cap.boost } : {}) };
      }
    });
    es.addEventListener("sol", (ev) => {
      const price = JSON.parse((ev as MessageEvent).data) as { usd: number };
      if (price.usd > 0) setSolPrice(price.usd);
    });
    // The wallet changed on chain (a buy or sell landed, from here, the bot or pump.fun): reload the card,
    // once more 2s later in case the token account read lags the notification.
    let walletLater: ReturnType<typeof setTimeout> | undefined;
    es.addEventListener("wallet", () => {
      const reload = () => {
        void readBags();
        refreshBalance();
      };
      reload();
      clearTimeout(walletLater);
      walletLater = setTimeout(reload, 2_000);
    });
    es.addEventListener("flow", (ev) => {
      const rows = JSON.parse((ev as MessageEvent).data) as Flow[];
      if (rows.length === 0) return;
      setFlows((prev) => {
        const next = { ...prev };
        for (const row of rows) next[row.mint] = row;
        return next;
      });
    });
    es.onerror = () => setFeed("reconnecting");
    return () => es.close();
  }, []);

  // Intel costs a GT call and a few RPC calls, so only the selected coin is read. Tables keep counts already seen.
  useEffect(() => {
    if (!mint) return;
    let stop = false;
    const load = () => {
      void fetch(`/api/intel?mint=${encodeURIComponent(mint)}`)
        .then((res) => (res.ok ? (res.json() as Promise<CoinIntel>) : null))
        .then((info) => {
          if (stop || !info) return;
          setIntel((prev) => ({ ...prev, [mint]: info }));
        })
        .catch(() => undefined);
    };
    load();
    const timer = setInterval(() => !document.hidden && load(), 60_000);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, [mint]);

  useEffect(() => {
    if (!config.hasWallet) return;
    void readBags();
    // Polls skip a hidden tab (pump.fun in front of the desk in the same window): back in view, read the wallet now,
    // not on the next trade.
    const onShow = () => {
      if (document.hidden) return;
      void readBags();
      refreshBalance();
    };
    document.addEventListener("visibilitychange", onShow);
    return () => document.removeEventListener("visibilitychange", onShow);
  }, [config.hasWallet]);




  useEffect(() => {
    if (mint && skipPrefetch.current === mint) {
      skipPrefetch.current = null;
      return;
    }
    if (!mint || !config.hasWallet) return;
    const handle = setTimeout(() => {
      const seq = tradeSeq.current;
      void trade({ action: "prefetch", mint, sol }).then((result) => {
        if (seq !== tradeSeq.current) return;
        setBad(!result.ok);
        setNote(describe(result));
      });
    }, 300);
    return () => clearTimeout(handle);
  }, [mint, sol, config.hasWallet]);


  const bagHit = bags.find((bag) => bag.mint === mint);
  const pickedWallet = extraWallets.find((a) => a.pubkey === tradeFrom);
  // Always a listed wallet or main: loadExtraWallets resets tradeFrom when its wallet leaves the list.
  const from = tradeFrom;
  const tradeFromSelect = (label?: string, sol = true) => (
    <select className="kpi-wallet" value={from} onChange={(ev) => setTradeFrom(ev.target.value)} aria-label={label}>
      <option value="main">Main (bot)</option>
      {extraWallets.map((a) => (
        <option key={a.pubkey} value={a.pubkey}>{sol ? accountLabel(a) : a.name}</option>
      ))}
    </select>
  );
  // The open coin's chart moves once a second: its 500 ms transition would never settle at tick rate. `now` is the
  // dep that picks up new ticks (capTrail is mutated in place), so it must stay.
  const sparkPoints = useMemo(() => {
    const list = mint ? (capTrail.get(mint) ?? []) : [];
    if (!(solPrice > 0) || list.length === 0) return [];
    // Carry the last cap to now, so a flat coin still draws a line.
    return [...list, { t: now, sol: list[list.length - 1].sol }].map((p) => ({ t: p.t, usd: p.sol * solPrice }));
  }, [mint, solPrice, now]);


  /** Buy the open coin, or any coin (the Live page's Buy), with the trade panel's size. */
  async function onBuy(target: string | null = mint, symbol?: string) {
    if (!target) return;
    if (symbol) {
      const names = feedSymbols.current;
      names.set(target, symbol);
      // Only needed until the coin shows in bags: keep the newest FEED_SYMBOLS_MAX, drop the oldest (insertion order).
      for (const m of names.keys()) if (names.size > FEED_SYMBOLS_MAX) names.delete(m);
    }
    busyOn(target, true);
    tradeSeq.current++;
    soldAt.current.delete(target);
    setLine(target, config.live ? "buying…" : "quoting…", false, true);
    const result = await trade({ action: "buy", mint: target, sol, symbol: symbol || coinLabel(target), ...(buyStop && auto?.on ? { stop: true } : {}) });
    showResult(target, result);
    busyOn(target, false);
    if (result.sent) {
      refreshBalance();
      await readBags();
    }
  }

  /** Add to a held coin: a share of its first buy (not of the wallet). */
  async function onAdd(target: string, addSol: number) {
    busyOn(target, true);
    // Only a trade on the coin being quoted cancels that quote.
    if (target === mint) tradeSeq.current++;
    soldAt.current.delete(target);
    setLine(target, config.live ? `adding ${addSol.toFixed(3)} SOL…` : "quoting…", false, true);
    const result = await trade({ action: "buy", mint: target, sol: addSol.toFixed(4) });
    showResult(target, result);
    busyOn(target, false);
    if (result.sent) {
      refreshBalance();
      await readBags();
    }
  }

  async function onSell(target: string, fraction = 1, maxImpactPct?: number) {
    busyOn(target, true);
    if (target === mint) tradeSeq.current++;
    setLine(target, config.live ? "selling…" : "quoting…", false, true);
    const result = await trade({ action: "sell", mint: target, fraction, ...(maxImpactPct ? { maxImpactPct } : {}) });
    showResult(target, result, fraction);
    busyOn(target, false);
    if (result.sent) {
      refreshBalance();
      // A landed Sell all: drop the row now.
      const gone = fraction >= 1 && result.ok && !result.pending;
      if (gone) soldAt.current.set(target, Date.now());
      const read = () => readBags();
      await read();
      // Read again after the answer (nothing waits on these): any tokens left (an add behind the sell) come back.
      for (const ms of [2_000, 5_000]) setTimeout(() => void read(), ms);
    }
  }

  // Here, after every state it reads (solPrice is declared below bags).
  // A coin's worth now in SOL at the live cap (null = no price yet); stablecoins at $1 for wallet totals.
  const bagValue = (bag: Bag) => {
    const cap = liveCap(bag.mint, bag.capSol);
    return cap ? (Number(bag.ui) * cap) / 1e9 : null;
  };
  const coinsSol = (list: Bag[]) => list.reduce((sum, bag) => sum + (STABLES.has(bag.mint) ? (solPrice > 0 ? Number(bag.ui) / solPrice : 0) : (bagValue(bag) ?? 0)), 0);
  // Not yet read = counted.
  const received = (bag: Bag) => !STABLES.has(bag.mint) && !autoMints?.has(bag.mint) && bag.mint in entryByMint && entryByMint[bag.mint] == null && firstBuyByMint[bag.mint] == null;
  const tokensSol = coinsSol(bags.filter((bag) => !received(bag)));
  const receivedCount = bags.filter(received).length;
  // An extra wallet picked at the top: the Wallet card and the coin cards are its own.
  const viewing = from !== "main" ? pickedWallet : undefined;
  // As received() for main: a coin of the picked wallet with no buy found (airdropped spam, fake cap) is not counted.
  const pickedReceived = (bag: Bag) => !STABLES.has(bag.mint) && pickedEntries[bag.mint] != null && pickedEntries[bag.mint]!.entry == null && pickedEntries[bag.mint]!.firstSol == null;
  const walletSol = viewing ? (viewing.sol == null || pickedBags == null ? null : viewing.sol + coinsSol(pickedBags.filter((bag) => !pickedReceived(bag)))) : solBal == null ? null : solBal + tokensSol;
  // Held first: a bot position, a coin bought here (not a dead bag), or one worth 0.001 SOL+. The rest
  // (stablecoins, airdropped spam, dust) folds under one line, still sellable once opened.
  const isHeld = (bag: Bag) => {
    if (STABLES.has(bag.mint)) return false;
    if (autoMints?.has(bag.mint)) return true;
    if (received(bag)) return false;
    const cap = liveCap(bag.mint, bag.capSol);
    const value = bagValue(bag);
    const entry = entryOf(bag.mint);
    // A hand buy keeps its card (a small test buy too), unless it is a dead bag: down 80%+ and under 0.005 SOL.
    if (entry != null) return value == null || value >= 0.005 || (changePct(entry, cap) ?? 0) > -80;
    return value != null && value >= 0.001;
  };
  const heldBags: Bag[] = [];
  const restBags: Bag[] = [];
  for (const bag of bags) (isHeld(bag) ? heldBags : restBags).push(bag);
  // On every tab, so a manual sell is always one click away.
  const walletPanel = (
    <div className={`panel board wallet mine${heldBags.length === 0 ? " is-empty" : ""}`}>
      <h2>
        {/* Today's P/L lives in the header's P/L card (booked, with open under it). */}
        Wallet {heldBags.length > 0 ? <span className="count">{heldBags.length}</span> : null}
        {heldBags.length > 0 ? <CapTarget target={capTarget} /> : null}
      </h2>
      {heldBags.length === 0 ? (
        <p className="empty">No open positions.</p>
      ) : (
        <div className="pos-strip">
          {heldBags.map((bag) => (
            <LiveCap key={bag.mint} mint={bag.mint}>{() => {
            const cap = liveCap(bag.mint, bag.capSol);
            const entry = entryOf(bag.mint);
            const first = firstBuyByMint[bag.mint];
            const pos = auto?.positions.find((p) => p.mint === bag.mint);
            return (
              <PositionCard
                mint={bag.mint}
                symbol={bag.symbol}
                name={bag.name}
                logo={bag.logo}
                auto={autoMints ? autoMints.has(bag.mint) : null}
                tags={pos?.tags}
                valueSol={cap ? (Number(bag.ui) * cap) / 1e9 : null}
                solPrice={solPrice}
                pct={changePct(entry, cap)}
                costSol={entry ? entry * Number(bag.ui) : null}
                tokens={Number(bag.ui)}
                targetUsd={capTarget.usd} supply={supplyByMint[bag.mint]}
                entryCapSol={entry && supplyByMint[bag.mint] ? entry * supplyByMint[bag.mint] : null}
                flow={flows[bag.mint]}
                // The engine's own pct (no fees), as the replay measured.
                odds={pos?.rule === "copy" && pos.openedAt && !pos.openedGuess && !(pos.adds && pos.adds > 0) ? holdOdds(pos.pct, (Date.now() - pos.openedAt) / 1000) : null}
                note={entry ? `entry ${(entry * 1e9).toFixed(1)} SOL cap, fees and tip included` : "No buy of this coin found in this wallet's history, so there is no cost to measure P/L against."}
                spark={<PositionChart points={(capTrail.get(bag.mint) ?? []).slice(-120).map((p) => ({ t: p.t, v: p.sol }))} lines={positionLines(entry ? entry * 1e9 : null, pos?.peakPct ?? null, pos?.stopPct ?? null)} />}
                wallets={extraWallets.length ? <WalletTrade mint={bag.mint} accounts={extraWallets} live={config.live} tick={tradeTicks[bag.mint] ?? 0} onTraded={() => afterExtraTrade(bag.mint)} /> : undefined}
                live={config.live}
                disabled={locked(bag.mint)}
                busy={busyMints.has(bag.mint)}
                adds={[0.25, 0.5].map((share) => ({
                  label: `+${share * 100}%`,
                  sol: first ? first * share : null,
                  title: first ? `Buy ${(first * share).toFixed(3)} SOL more: ${share * 100}% of the first buy (${first.toFixed(3)} SOL, fees in)` : "No first buy found for this coin, so no add size",
                }))}
                onOpen={() => openTab(coinUrl(bag.mint))}
                onAdd={(sol) => onAdd(bag.mint, sol)}
                onSell={(fraction) => onSell(bag.mint, fraction)}
                {...(auto?.on && !pos ? { stopPct: auto.handStopLossPct, onStop: () => stopHeld(bag.mint, changePct(entry, liveCap(bag.mint, bag.capSol))) } : {})}
              />
            );
            }}</LiveCap>
          ))}
        </div>
      )}
      {restBags.length > 0 ? (
        <button type="button" className="rest-toggle" aria-expanded={showRest} onClick={() => setShowRest(!showRest)}>
          {showRest ? "Hide" : `+${restBags.length} more`} <span className="dim">stablecoins, airdrops and dust</span>
        </button>
      ) : null}
      {!showRest || restBags.length === 0 ? null : (
        <table>
          <thead>
            <tr>
              <th>Coin</th>
              <th className="r hide-xs">Holding</th>
              <th className="r hide-xs">Value</th>
              <th className="r">P/L</th>
              <th className="hide-xs" title="Market cap since this page opened">Chart</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {restBags.map((bag) => {
              const logo = bag.logo;
              return (
                <tr
                  key={bag.mint}
                  className={bag.mint === mint ? "on" : undefined}
                  tabIndex={0}
                  // Opens the coin's pump.fun page; 50% / Sell all stop the click, so they never open it.
                  onClick={() => openTab(coinUrl(bag.mint))}
                  onKeyDown={(ev) => {
                    if (ev.key === "Enter") openTab(coinUrl(bag.mint));
                  }}
                  title="Open on pump.fun"
                >
                  <td>
                    <span className="coin">
                      <CoinLogo className="logo" src={logo} label={bag.symbol || bag.name || "?"} />
                      <span className="names">
                        <strong>
                          {bag.symbol || bag.name || "token"}
                        </strong>
                        <span>
                          <a
                            className="ca-link"
                            href={coinUrl(bag.mint)}
                            target="_blank"
                            rel="noreferrer"
                            title={bag.mint}
                            onClick={(ev) => ev.stopPropagation()}
                          >
                            {shortMint(bag.mint)}
                          </a>
                          {/* CA first: when the name is cut off, the CA that tells copies apart stays visible. */}
                          {bag.symbol && bag.name ? ` · ${bag.name}` : ""}
                        </span>
                      </span>
                    </span>
                  </td>
                  <td className="r dim hide-xs" title={bag.ui}>
                    {tokenCount.format(Number(bag.ui))}
                  </td>
                  <LiveCap mint={bag.mint}>{() => (
                    <>
                  {(() => {
                    // What it is worth now at the live cap (stablecoins at $1). Before sell fees.
                    const cap = liveCap(bag.mint, bag.capSol);
                    const valueSol = STABLES.has(bag.mint)
                      ? solPrice > 0 ? Number(bag.ui) / solPrice : null
                      : cap ? (Number(bag.ui) * cap) / 1e9 : null;
                    return (
                      <td className="r hide-xs" title={valueSol != null && solPrice > 0 ? dollars(valueSol * solPrice) : "no price yet"}>
                        {valueSol == null ? <span className="dim">—</span> : `${valueSol < 0.01 ? valueSol.toPrecision(2) : valueSol.toFixed(3)} SOL`}
                      </td>
                    );
                  })()}
                  {(() => {
                    const entry = entryOf(bag.mint);
                    const pct = changePct(entry, liveCap(bag.mint, bag.capSol));
                    const tip = entry
                      ? `entry ${(entry * 1e9).toFixed(1)} SOL cap, fees and tip included`
                      : "No buy of this coin found in this wallet's history: it was sent to you (often an airdropped spam token), so there is no cost to measure P/L against.";
                    return (
                      <td className="r" title={tip}>
                        {pct == null ? (
                          <span className="dim">{entry ? "no price" : "not bought"}</span>
                        ) : (
                          // Flashes on a whole-percent move or a break-even cross: a busy coin's every tick would flash nonstop.
                          <span key={`${pct >= 0 ? "+" : "-"}${Math.round(Math.abs(pct))}`} className={`pl ${pct >= 0 ? "up" : "down"} flash`}>
                            {pct >= 0 ? "+" : ""}
                            {Math.abs(pct) < 10 ? pct.toFixed(1) : Math.round(pct)}%
                          </span>
                        )}
                      </td>
                    );
                  })()}
                  <td className="hide-xs">
                    <MiniSpark points={(capTrail.get(bag.mint) ?? []).slice(-60).map((p) => ({ t: p.t, v: p.sol }))} />
                  </td>
                    </>
                  )}</LiveCap>
                  <td className="r sells">
                    <button
                      type="button"
                      className="sm"
                      disabled={locked(bag.mint) || !(solPrice > 0)}
                      title={solPrice > 0 ? `Buy $1 more (${(1 / solPrice).toFixed(4)} SOL at $${solPrice.toFixed(0)}/SOL). The tip and fees come on top and cost more than the $1 at TIP_LAMPORTS=1000000` : "No SOL price yet"}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        if (solPrice > 0) void onAdd(bag.mint, 1 / solPrice);
                      }}
                    >
                      +$1
                    </button>
                    {[0.25, 0.5].map((share) => {
                      const first = firstBuyByMint[bag.mint];
                      const addSol = first ? first * share : null;
                      return (
                        <button
                          key={share}
                          type="button"
                          className="sm"
                          disabled={locked(bag.mint) || addSol == null || addSol < 0.001}
                          title={addSol == null ? "No first buy found for this coin, so no add size" : `Buy ${addSol.toFixed(3)} SOL more: ${share * 100}% of the first buy (${first!.toFixed(3)} SOL, fees in)`}
                          onClick={(ev) => {
                            ev.stopPropagation();
                            if (addSol != null) void onAdd(bag.mint, addSol);
                          }}
                        >
                          +{share * 100}%
                        </button>
                      );
                    })}
                    {auto?.on && !auto.positions.some((p) => p.mint === bag.mint) && (
                      <button
                        type="button"
                        className="sm"
                        disabled={locked(bag.mint)}
                        title="Bought outside the bot: it takes all of this coin at the chain's average entry and sells it all at that loss, nothing else"
                        onClick={(ev) => {
                          ev.stopPropagation();
                          void stopHeld(bag.mint, changePct(entryOf(bag.mint), liveCap(bag.mint, bag.capSol)));
                        }}
                      >
                        Stop −{auto.handStopLossPct}%
                      </button>
                    )}
                    {auto?.positions.find((p) => p.mint === bag.mint)?.rule === "copy" && (() => {
                      const held = auto.positions.find((p) => p.mint === bag.mint)?.held;
                      return (
                        <button
                          type="button"
                          className="sm"
                          disabled={held || locked(bag.mint)}
                          title="Cancel this copy's time stop and take profit: only the trail and stop loss sell it"
                          onClick={(ev) => {
                            ev.stopPropagation();
                            void holdCopy(bag.mint);
                          }}
                        >
                          {held ? "Held" : "Hold"}
                        </button>
                      );
                    })()}
                    <button
                      type="button"
                      className="sell sm danger half"
                      disabled={locked(bag.mint)}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        void onSell(bag.mint, 0.5);
                      }}
                    >
                      {config.live ? "Sell 50%" : "Quote 50%"}
                    </button>
                    <button
                      type="button"
                      className="sell sm danger"
                      disabled={locked(bag.mint)}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        void onSell(bag.mint);
                      }}
                    >
                      {config.live ? "Sell all" : "Quote"}
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );

  // The picked extra wallet's coins, as cards like main's (entry, P/L, flow, adds; no Stop: the bot runs on main only),
  // Sell 50% / Sell all from that wallet. Dust, stablecoins and coins with no buy found fold into a line under them.
  const pickedHeld = (pickedBags ?? []).filter((bag) => !STABLES.has(bag.mint) && !pickedReceived(bag) && (bagValue(bag) ?? 1) >= 0.001);
  // The Live feed's held coins: a new Map only when what is held or its value changes, not on every 1 s render.
  const heldSource = viewing ? pickedHeld : heldBags;
  const heldKey = heldSource.map((bag) => `${bag.mint}:${bagValue(bag)}`).join();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- heldKey is heldSource's content
  const heldMap = useMemo(() => new Map(heldSource.map((bag) => [bag.mint, bagValue(bag)] as const)), [heldKey]);
  const pickedRest = (pickedBags ?? []).filter((bag) => !pickedHeld.includes(bag));
  // One trade per coin at a time: a second click while one is out would sell 75% for two 50%s, or race Sell all.
  const tradePicked = async (bagMint: string, body: Record<string, unknown>, verb: string) => {
    if (!viewing || pickedBusy.has(bagMint)) return;
    setPickedBusy((b) => new Set(b).add(bagMint));
    setPickedNote(null);
    try {
      const r = await postAccounts<{ ok: boolean; error?: string; signature?: string; note?: string; warning?: string }>({ ...body, wallet: viewing.pubkey, mint: bagMint });
      const at = Date.now();
      setPickedNote(!r ? { text: "request failed", bad: true, at } : r.ok ? { text: `${r.signature ? `${verb} · ${r.signature.slice(0, 8)}` : (r.note ?? "done")}${r.warning ? ` · ${r.warning}` : ""}`, bad: false, at } : { text: r.error ?? `${body.action} failed`, bad: true, at });
      // A quote sent nothing: nothing to re-read.
      if (r?.ok && config.live) {
        setPickedTick((n) => n + 1);
        afterExtraTrade(bagMint);
      }
    } finally {
      setPickedBusy((b) => {
        const next = new Set(b);
        next.delete(bagMint);
        return next;
      });
    }
  };
  const sellPicked = (bagMint: string, fraction = 1) => tradePicked(bagMint, { action: "sell", fraction }, "sold");
  // toFixed(4) as main's adds: a trimmed "1." would fail the SOL amount check.
  const buyPicked = (bagMint: string, sol: number) => tradePicked(bagMint, { action: "buy", sol: sol.toFixed(4) }, "bought");
  const pickedPanel = viewing ? (
    <div className="panel board wallet mine">
      <h2>
        {viewing.name} {pickedHeld.length > 0 ? <span className="count">{pickedHeld.length}</span> : null}
        <span className="dim"> · extra wallet: no bot. Pick Main (bot) at the top for the bot&apos;s coins.</span>
        {pickedHeld.length > 0 ? <CapTarget target={capTarget} /> : null}
      </h2>
      {auto?.positions.length ? (
        // The bot's own positions stay one click away: their cards (Sell, Stop, Hold) are Main's.
        <p className="note bad">
          Main has {auto.positions.length} open bot position{auto.positions.length > 1 ? "s" : ""}.{" "}
          <button type="button" className="sm" onClick={() => setTradeFrom("main")}>Show Main</button>
        </p>
      ) : null}
      {pickedBags == null ? (
        <p className="empty">Reading its coins…</p>
      ) : pickedHeld.length === 0 ? (
        <p className="empty">No coins in {viewing.name}.</p>
      ) : (
        <div className="pos-strip">
          {pickedHeld.map((bag) => (
            <LiveCap key={bag.mint} mint={bag.mint}>{() => {
            const cap = liveCap(bag.mint, bag.capSol);
            const entry = pickedEntries[bag.mint]?.entry ?? null;
            const first = pickedEntries[bag.mint]?.firstSol ?? null;
            const order = pickedOrders[bag.mint];
            const lineEntry = order ? order.entry * 1e9 : entry ? entry * 1e9 : null;
            const lines = positionLines(lineEntry, null, order?.slPct ?? null, order?.tpPct ?? null);
            return (
            <PositionCard
              mint={bag.mint}
              symbol={bag.symbol}
              name={bag.name}
              logo={bag.logo}
              auto={false}
              valueSol={cap ? (Number(bag.ui) * cap) / 1e9 : null}
              solPrice={solPrice}
              pct={changePct(entry, cap)}
              costSol={entry ? entry * Number(bag.ui) : null}
              tokens={Number(bag.ui)}
              targetUsd={capTarget.usd} supply={supplyByMint[bag.mint]}
              entryCapSol={entry && supplyByMint[bag.mint] ? entry * supplyByMint[bag.mint] : null}
              flow={flows[bag.mint]}
              note={entry ? `${viewing.name} holds ${tokenCount.format(Number(bag.ui))}; entry ${(entry * 1e9).toFixed(1)} SOL cap, fees and tip included` : `${viewing.name} holds ${tokenCount.format(Number(bag.ui))}. No buy of this coin found in its history, so there is no cost to measure P/L against.`}
              spark={<PositionChart points={(capTrail.get(bag.mint) ?? []).slice(-120).map((p) => ({ t: p.t, v: p.sol }))} lines={lines} />}
              wallets={entry || order ? <OrderBox key={`${viewing.pubkey}:${bag.mint}:${order?.at ?? 0}`} wallet={viewing.pubkey} mint={bag.mint} order={order} live={config.live} onChanged={() => setPickedTick((n) => n + 1)} /> : undefined}
              live={config.live}
              disabled={pickedBusy.has(bag.mint)}
              busy={pickedBusy.has(bag.mint)}
              adds={[0.25, 0.5].map((share) => ({
                label: `+${share * 100}%`,
                sol: first ? first * share : null,
                title: first ? `Buy ${(first * share).toFixed(3)} SOL more from ${viewing.name}: ${share * 100}% of its first buy (${first.toFixed(3)} SOL, fees in)` : "No first buy found for this coin, so no add size",
              }))}
              onOpen={() => openTab(coinUrl(bag.mint))}
              onAdd={(sol) => buyPicked(bag.mint, sol)}
              onSell={(fraction) => sellPicked(bag.mint, fraction)}
            />
            );
            }}</LiveCap>
          ))}
        </div>
      )}
      {/* Orders on coins no longer shown (moved out, sold elsewhere): still armed on the server, so clearable here. */}
      {pickedBags == null ? null : Object.values(pickedOrders).filter((o) => !pickedBags.some((bag) => bag.mint === o.mint)).map((o) => (
        <p key={o.mint} className="note">
          {o.symbol} order still armed ({[o.tpPct != null ? `TP +${o.tpPct}%` : "", o.slPct != null ? `SL −${o.slPct}%` : ""].filter(Boolean).join(" · ")}), coin not held here.{" "}
          <button type="button" className="sm" onClick={() => void postAccounts({ action: "clearOrder", wallet: o.wallet, mint: o.mint }).then(() => setPickedTick((n) => n + 1))}>Clear</button>
        </p>
      ))}
      {pickedRest.length > 0 ? (
        <ul className="acc-bags">
          {pickedRest.map((bag) => (
            <li key={bag.mint}>
              <a className="ca-link" href={coinUrl(bag.mint)} target="_blank" rel="noreferrer" title={bag.mint}>{bag.symbol || bag.name || shortMint(bag.mint)}</a>
              <span className="meta">{tokenCount.format(Number(bag.ui))}</span>
              <span className="meta dim">{pickedReceived(bag) ? "no buy found (airdrop or older buy)" : "dust or stablecoin"}</span>
              <button type="button" className="sell sm" disabled={pickedBusy.has(bag.mint)} onClick={() => void sellPicked(bag.mint, 1)}>{config.live ? "Sell all" : "Quote all"}</button>
              <span />
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  ) : null;

  const drawerWallet = watched.find((c) => c.wallet === drawer);

  // The Live page's Buy (Solana feed and Tech tab): the active wallet's size, its name, and the per-coin lock.
  const feedBuy: FeedBuy = {
    live: config.live,
    sol: Number(sol),
    from: viewing ? viewing.name : "Main (bot)",
    busy: (m) => (viewing ? pickedBusy.has(m) : locked(m)),
    // Opens the coin in the trade panel. Main's result shows on its status line; an extra wallet's on its
    // wallet panel's note.
    onBuy: (m, symbol) => {
      if (m !== mint) skipPrefetch.current = m;
      setMint(m);
      void (viewing ? buyPicked(m, Number(sol)) : onBuy(m, symbol));
    },
  };
  return (
    <main className={`desk${viewing ? " extra" : ""}`}>
      <Alerts state={auto} />
      {/* Trade results in one place, on every page: a sell from a Live card shows here with no coin open. */}
      <div className="results" aria-live="polite">
        {/* Same rule as trade lines: done goes after a minute, failed stays until closed. */}
        {pickedNote && (pickedNote.bad || now - pickedNote.at < 60_000) ? (
          <p className={pickedNote.bad ? "note bad" : "note"}>
            {pickedNote.text}
            <button type="button" className="alerts-x" aria-label="Close" onClick={() => setPickedNote(null)}>×</button>
          </p>
        ) : null}
        {tradeLines
          .filter((l) => l.bad || l.pending || now - l.at < 60_000)
          .map((l) => (
            <p key={l.mint} className={l.bad ? "note bad" : "note"}>
              {l.text}
              {/* Only while the quote is fresh: past a minute the price and the holding may have moved. */}
              {l.retry && now - l.at < 60_000 ? (
                <>
                  {" "}
                  <button type="button" className="sell sm danger" disabled={locked(l.mint)} title={`Sell this one sale accepting up to ${l.retry.allow}% price impact on Jupiter`} onClick={() => void onSell(l.mint, l.retry!.fraction, l.retry!.allow)}>
                    Sell anyway (−{l.retry.impact.toFixed(1)}%)
                  </button>
                </>
              ) : null}
              {/* Failed lines stay until closed; a new trade on the coin replaces its line anyway. */}
              {l.pending ? null : (
                <button type="button" className="alerts-x" aria-label="Close" title="Remove this line" onClick={() => setTradeLines((prev) => prev.filter((x) => x.mint !== l.mint))}>
                  ×
                </button>
              )}
            </p>
          ))}
      </div>
      <header className="bar">
        <h1 className="sr-only">Pump desk</h1>
        <div className="kpis">
          {config.hasWallet ? (
            <Kpi
              label={viewing ? `Wallet · ${viewing.name}` : "Wallet"}
              value={walletSol == null || !(solPrice > 0) ? "…" : <Ticker value={walletSol * solPrice} format={dollars} />}
              sub={`${walletSol == null ? "…" : walletSol.toFixed(3)} SOL`}
              title={`${viewing ? `${viewing.name}'s` : "Main's"} SOL balance plus its coins at live market cap, stablecoins at $1. Before sell fees.${!viewing && receivedCount ? ` ${receivedCount} coin${receivedCount > 1 ? "s" : ""} never bought (airdrops) left out.` : ""} SOL is ${solPrice > 0 ? dollars(solPrice) : "…"}.`}
            />
          ) : (
            <Kpi label="SOL" value={<Ticker value={solPrice} format={dollars} />} />
          )}
          {extraWallets.length ? (
            <Kpi
              label="Viewing wallet"
              sub={pickedWallet ? `${pickedWallet.sol == null ? "…" : pickedWallet.sol.toFixed(3)} SOL · its coins shown below` : "bot wallet"}
              tone={pickedWallet ? "warn" : "none"}
              title="Which wallet the Wallet card, the coin cards and the trade panel show and trade from. P/L and the bot always use the main wallet"
            >
              {tradeFromSelect("Viewing wallet", false)}
            </Kpi>
          ) : null}
          {auto?.on
            ? (() => {
                const pnl = auto.pnl?.today ?? 0;
                const open = auto.pnl?.open ?? 0;
                const lostShare = auto.maxDailyLossSol > 0 ? Math.min(1, auto.lossToday / auto.maxDailyLossSol) : 0;
                const sol = (n: number) => `${n >= 0 ? "+" : "−"}${Math.abs(n).toFixed(3)}`;
                return (
                  <>
                    <Kpi
                      label="P/L today"
                      value={`${sol(pnl)} SOL`}
                      sub={`${solPrice > 0 ? `${pnl >= 0 ? "+" : "−"}$${Math.abs(pnl * solPrice).toFixed(2)} · ` : ""}open ${sol(open)}`}
                      tone={pnl >= 0 ? "up" : "down"}
                      className={`pnl ${pnlFlash}`}
                      title="Booked on today's exits (UTC), SOL. Open: held positions at the live price, before sell fees. The curve is your last closed trades."
                    >
                      <PnlCurve points={curvePoints} />
                    </Kpi>
                    <Kpi
                      label="Bot"
                      title={`${auto.sizeProblem ?? `Each copy buys ${auto.autoBuySol} SOL.`} Lost today ${auto.lossToday.toFixed(2)} of the ${auto.maxDailyLossSol} SOL limit (MAX_DAILY_LOSS_SOL).`}
                    >
                      <span className="kpi-row">
                        <span className={`mode-pill ${config.live ? "live" : "quotes"}`}>{config.live ? "Live" : "Quotes"}</span>
                        {auto.buying?.head ? <span className="bad">{auto.buying.head}</span> : null}
                        <span className="dim">
                          {auto.buying?.open ?? auto.positions.length}/{auto.maxOpen} open
                        </span>
                      </span>
                      {lostShare >= 0.5 ? (
                        <span className={`lossbar ${lostShare >= 0.8 ? "hot" : "warn"}`} aria-hidden="true">
                          <span style={{ width: `${Math.round(lostShare * 100)}%` }} />
                        </span>
                      ) : null}
                    </Kpi>
                  </>
                );
              })()
            : null}
        </div>
        <div className="tools">
          <input
            className="find"
            ref={findRef}
            value={query}
            onChange={(ev) => {
              // A pasted contract address or pump.fun link selects that coin for Buy, on the tape or not.
              const text = ev.target.value.trim();
              // A link only when pasted whole: typed by hand, a half-typed mint would match.
              const linked = (ev.nativeEvent as InputEvent).inputType === "insertFromPaste" ? pumpCoinIn(text) : undefined;
              if (BASE58_ADDRESS.test(text) || linked) {
                setMint(linked ?? text);
                setQuery("");
                return;
              }
              setQuery(ev.target.value);
            }}
            placeholder="CA or pump.fun link  /"
            aria-label="Paste a coin's contract address to open it in the trade panel"
          />
          <span className={`banner ${feed === "live" ? "on" : "off"}`} title={`Feed ${feed}`}>
            <span className="dot-live" aria-hidden="true" />
            {/* Live is the dot alone; anything else says so in words. */}
            {feed === "live" ? null : <span className="banner-word">{feed}</span>}
          </span>
        </div>
      </header>
      {drawerWallet ? (
        <WalletDrawer
          key={drawerWallet.wallet}
          name={walletSummary(drawerWallet).name}
          wallet={drawerWallet.wallet}
          handle={drawerWallet.x?.handle}
          paused={drawerWallet.paused}
          autoCopy={drawerWallet.autoCopy}
          autoCopyBlocked={drawerWallet.disabled ? "disabled" : drawerWallet.idleOff ? "watchAll" : undefined}
          note={walletNote}
          scoring={scored[drawerWallet.wallet] === "pending"}
          facts={walletFacts(drawerWallet)}
          fields={
            drawerWallet.copy
              ? [
                  { label: "Time stop, seconds", value: drawerWallet.deskTimeStopSec != null ? String(drawerWallet.deskTimeStopSec) : "", placeholder: "default", hint: "Sells it all this long after our buy, up or down. 0 = off, empty = the .env default.", save: (v) => setTimeStop(drawerWallet, v) },
                  { label: "Trail start, % up", value: drawerWallet.trailStartPct == null ? "" : String(drawerWallet.trailStartPct), placeholder: "default", hint: "The trail arms once the copy is up this much. 0 = no trail, empty = the default. A new trail starts with a 15% drop.", save: (v) => setTrail(drawerWallet, v.trim() === "" || v.trim() === "0" ? v : `${v} ${drawerWallet.trailGivebackPct ?? 15}`) },
                  { label: "Trail drop, % from peak", value: drawerWallet.trailStartPct ? String(drawerWallet.trailGivebackPct ?? "") : "", placeholder: "15", hint: "Sells on this drop from the peak once the trail is armed. Set the start first; empty the start to reset the trail.", save: (v) => (!drawerWallet.trailStartPct ? Promise.resolve(setWalletNote("Trail not set: set the start % first")) : v.trim() === "" ? Promise.resolve(setWalletNote(`Drop kept at ${drawerWallet.trailGivebackPct ?? "?"}%: empty the start to reset the trail`)) : setTrail(drawerWallet, `${drawerWallet.trailStartPct} ${v}`)) },
                  { label: "Runner, % kept", value: drawerWallet.runnerPct ? String(drawerWallet.runnerPct) : "", placeholder: "off", hint: "% kept past the time stop or take profit. It sells on the wallet's first sell, at −30%, or on its time limit.", save: (v) => setRunner(drawerWallet, v) },
                  { label: "Min wallet buy, SOL", value: drawerWallet.deskMinWalletSol != null ? String(drawerWallet.deskMinWalletSol) : "", placeholder: "default", hint: "Copies only its buys of this much or more. 0 = none, empty = the .env default.", save: (v) => setWalletLimit(drawerWallet, "walletMinBuy", v) },
                  { label: "Max price gap, %", value: drawerWallet.deskMaxGapPct != null ? String(drawerWallet.deskMaxGapPct) : "", placeholder: "default", hint: "How far past the wallet's price we still buy, 1 to 200. Empty = the .env default.", save: (v) => setWalletLimit(drawerWallet, "walletGap", v) },
                  { label: "Min coin age, seconds", value: drawerWallet.deskMinAgeSec != null ? String(drawerWallet.deskMinAgeSec) : "", placeholder: `default (${auto?.copyMinAgeSec ?? 60})`, hint: "Copies only coins at least this old. 0 = any age, empty = the .env default (COPY_MIN_AGE_SEC).", save: (v) => setWalletLimit(drawerWallet, "walletMinAge", v) },
                ]
              : []
          }
          onResume={() => void resumeWallet(drawerWallet.wallet)}
          onAutoCopy={() => void setAutoCopy(drawerWallet.wallet, !drawerWallet.autoCopy)}
          onScore={() => void scoreWallet(drawerWallet.wallet)}
          onRemove={() => void setWallet(drawerWallet.wallet, { remove: true }).then((why) => (why ? setWalletNote(`Not dropped: ${why}`) : setDrawer(null)))}
          onClose={() => {
            setDrawer(null);
            setWalletNote("");
          }}
        />
      ) : null}
      <Rail
        page={page}
        onPage={setPage}
        items={[...RAIL]}
      />
      <section className="stack">
        {pickedPanel ?? walletPanel}
        {page === "live" || page === "wallets" ? <CopyFunding /> : null}
        {page === "live" ? (
          <nav className="tabs chain-tabs" aria-label="Chain">
            {(["sol", "tech", "bnb", "base"] as const).map((c) => (
              <button key={c} type="button" className={chain === c ? "on" : ""} aria-pressed={chain === c} onClick={() => pickChain(c)}>
                {c === "sol" ? "Solana" : c === "tech" ? "Sol tech" : c === "bnb" ? "BNB" : "Base"}
              </button>
            ))}
          </nav>
        ) : null}
        {page === "live" && chain === "bnb" ? <BnbFeed key="bsc" now={now} /> : null}
        {page === "live" && chain === "base" ? <BnbFeed key="base" now={now} chain="base" /> : null}
        {page === "live" && chain === "tech" ? <TechFeed now={now} solPrice={solPrice} buy={feedBuy} onPick={setMint} /> : null}
        {/* Kept mounted under BNB and Base: its voice alerts go on speaking Solana buys. */}
        {page === "live" ? (
          <div style={{ display: chain === "sol" ? "contents" : "none" }}>
          <LiveFeed
            input={liveInput}
            now={now}
            age={age}
            onPick={setMint}
            solPrice={solPrice}
            // The coins the wallet panel counts as held: no dust, spam or stablecoins.
            held={heldMap}
            // The bot's open copies (main wallet), for the Live table's hold odds.
            copyOpen={new Set(auto?.positions.filter((p) => p.rule === "copy").map((p) => p.mint) ?? [])}
            buy={feedBuy}
          />
          </div>
        ) : null}
        {page === "settings" ? <SettingsView auto={auto} onAuto={setAuto} /> : null}
        {page === "accounts" ? <AccountsView mainBags={bagsRead ? heldBags : undefined} onWalletsChanged={loadExtraWallets} /> : null}
        {/* Kept mounted once opened: a launch still waiting on its bundle keeps its result when you switch tabs. */}
        {launchSeen ? (
          <div hidden={page !== "launch"}>
            <LaunchView accounts={extraWallets} mainSol={solBal} live={config.live} maxBuySol={config.maxBuySol} />
          </div>
        ) : null}
        {page === "launched" ? <LaunchedView live={config.live} /> : null}
        {page === "agent" ? <AgentView /> : null}
        {page === "wallets" ? (
          <>
        {page === "wallets" ? (
          <section className="block wallets-tab">
            <h2 className="board-head">
              Copy wallets <span className="count" title="Copying live / every wallet on the list">{copying.size} copying / {watched.length}</span>
            </h2>
            <nav className="tabs" aria-label="Wallets view">
              <button type="button" className={walletTab === "list" ? "on" : ""} onClick={() => setWalletTab("list")}>
                Wallets
              </button>
              <button type="button" className={walletTab === "review" ? "on" : ""} onClick={() => setWalletTab("review")}>
                Review
              </button>
              <button type="button" className={walletTab === "check" ? "on" : ""} onClick={() => setWalletTab("check")}>
                Check trades
              </button>
            </nav>
            {walletTab === "check" ? (
              <WalletCheck live={config.live} onPick={setMint} />
            ) : walletTab === "review" ? (
              <CopyReview onChanged={() => void fetchAuto().then((next) => next && setAuto(next))} />
            ) : (
            <div className="panel board watchlist">
              <form
                className="row"
                onSubmit={(ev) => {
                  ev.preventDefault();
                  void addWallets(addAddr);
                }}
              >
                <input value={addAddr} onChange={(ev) => setAddAddr(ev.target.value)} placeholder="paste wallet addresses or pump.fun profile links" aria-label="Wallets to watch" />
                <button type="submit" className="sell sm">
                  Watch
                </button>
                <button type="button" className="sell sm" title="GMGN 7-day stats for every wallet, one at a time" onClick={() => void scoreAll()}>
                  Score all
                </button>
                {/* The three that change many wallets at once, out of the way of Watch. */}
                <details className="bulk">
                  <summary className="sell sm">Bulk</summary>
                  {/* A pick closes the menu, so it never hangs over the table. */}
                  <div className="bulk-menu" onClick={(ev) => (ev.target as Element).closest("button:not(:disabled)") && ev.currentTarget.closest("details")?.removeAttribute("open")}>
                    <button type="button" className="sell sm" disabled={bulkBusy} title="Every disabled wallet to watching: its trades show on the Live tab, nothing is bought. Any with no trade in 3 min are disabled again" onClick={() => void setAllModes("watching")}>
                      Watch all
                    </button>
                    <button type="button" className="sell sm" disabled={bulkBusy} title="Every watch-only wallet to disabled. Copied and autoCopy wallets are left alone." onClick={() => void setAllModes("disabled")}>
                      Disable all
                    </button>
                    <button type="button" className="sell sm" disabled={bulkBusy} title={`Auto copy on for every watched wallet: each starts copying once its paper copies since then (last 24 h) show ${LIVE_COPY_RULE}`} onClick={() => void autoCopyWatched()}>
                      Auto-copy watched
                    </button>
                  </div>
                </details>
              </form>
              {walletNote ? <p className="meta">{walletNote}</p> : null}
              {!auto?.on ? <p className="empty">Auto mode is off (AUTO_EXIT=1 needed).</p> : null}
              {auto?.on && watched.length === 0 ? <p className="empty">No wallets yet. Paste some above.</p> : null}
              {watched.length > 0 ? (
                <div className="view-bar">
                  <button type="button" className={`ghost sm${activeOnly ? " on" : ""}`} aria-pressed={activeOnly} title="Only wallets with a trade in the last hour, or any in GMGN's last 24h" onClick={() => setActiveOnly((v) => !v)}>
                    Active only ({watched.filter(isActive).length})
                  </button>
                  <select
                    className="sell sm"
                    aria-label="Sort wallets"
                    value={walletSort.key ?? ""}
                    onChange={(ev) => setWalletSort({ key: (ev.target.value || null) as WalletKey | null, dir: -1 })}
                  >
                    <option value="">Sort: default</option>
                    {WALLET_SORTS.map(([k, label]) => (
                      <option key={k} value={k}>
                        Sort: {label}
                      </option>
                    ))}
                  </select>
                  <ViewToggle view={walletView} onView={setWalletView} />
                </div>
              ) : null}
              {walletRows.length > 0 && walletView === "cards" ? (
                <div className="card-grid">
                  {walletRows.map((c, i) => {
                    const w = walletSummary(c);
                    return (
                      <div
                        key={c.wallet}
                        className={`card2 wallet-card${c.copy === false ? "" : " copying"}${c.disabled ? " dim" : ""}`}
                        style={{ "--i": i } as React.CSSProperties}
                        title="Click for its settings and record"
                        onClick={(ev) => {
                          if (!(ev.target as HTMLElement).closest("button, a, select")) setDrawer(c.wallet);
                        }}
                      >
                        <div className="wc-head">
                          <span className="wc-avatar" aria-hidden="true">
                            {w.name.replace(/^@/, "").slice(0, 1).toUpperCase()}
                          </span>
                          <span className="wc-names">
                            <strong>{w.name}</strong>
                            <span>{w.status}</span>
                          </span>
                          {pausedChip(c)}
                          {autoChip(c)}
                          {modeSelect(c)}
                        </div>
                        <div className="wc-score">
                          <WalletBars wins={c.book?.wins ?? 0} closed={c.book?.closed ?? 0} netSol={c.book?.netSol ?? 0} maxAbs={walletMaxNet} />
                          <span className={w.oursTone}>{w.ours}</span>
                        </div>
                        <div className="wc-foot">
                          <span className="dim" title={c.last ?? ""}>
                            {w.lastTrade}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : null}
              {walletRows.length > 0 && walletView === "table" ? (
                <table className="wallet-rows">
                  <thead>
                    <tr>
                      <SortTh label="Wallet" k="seen" sort={walletSort} onSort={setWalletSort} title="Trades seen since it was added" />
                      <SortTh label="Mode" k="mode" sort={walletSort} onSort={setWalletSort} />
                      <th title="Win rate of our copies, and SOL made or lost against the other wallets">Score</th>
                      <SortTh label="Our copies" k="ours" sort={walletSort} onSort={setWalletSort} className="r" title="What copying it has made us, SOL · wins/closed" />
                      <SortTh label="Last trade" k="last" sort={walletSort} onSort={setWalletSort} />
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {walletRows.map((c) => {
                      const w = walletSummary(c);
                      return (
                        <tr
                          key={c.wallet}
                          className={`clickable${c.copy === false ? "" : " on"}${c.disabled ? " dim" : ""}`}
                          title="Click for its settings and record"
                          onClick={(ev) => {
                            // Links and the mode dropdown in the row do their own thing.
                            if (!(ev.target as HTMLElement).closest("button, a, select")) setDrawer(c.wallet);
                          }}
                        >
                          <td>
                            <span className="names">
                              <strong>{w.name}</strong>
                              <span>{w.status}</span>
                            </span>
                          </td>
                          <td>
                            {modeSelect(c)}
                            {pausedChip(c)}
                            {autoChip(c)}
                          </td>
                          <td>
                            <WalletBars wins={c.book?.wins ?? 0} closed={c.book?.closed ?? 0} netSol={c.book?.netSol ?? 0} maxAbs={walletMaxNet} />
                          </td>
                          <td className={`r ${w.oursTone}`} title={c.book ? bookLine(c.book) : "never copied"}>
                            {w.ours}
                          </td>
                          <td className="dim" title={c.last ?? ""}>
                            {w.lastTrade}
                          </td>
                          <td className="r">
                            <button type="button" className="row-open" aria-label={`${w.name} settings`} onClick={() => setDrawer(c.wallet)}>
                              ›
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              ) : null}
            </div>
            )}
          </section>
        ) : null}
          </>
        ) : null}
      </section>
      <aside className="stack">
        {auto?.on || (config.hasWallet && autoHints(auto, config.live).length > 0) ? (
          <div className="panel stack botpanel">
          {auto?.on ? (
            <div className="auto">
              <SetupDeck auto={auto} onDetails={() => setPage("settings")} />
              {auto.lossToday >= auto.maxDailyLossSol ? <p className="meta bad">Daily loss limit hit: buying stopped for today.</p> : null}
              {(auto.copyErrors ?? []).map((why) => (
                <p key={why} className="meta bad">
                  not watching {why}
                </p>
              ))}
              {autoEvents(auto).map((ev) => (
                <p key={`${ev.at}${ev.text}`} className={ev.bad ? "meta ev bad" : "meta ev"} title={ev.text}>
                  <time>{new Date(ev.at).toLocaleTimeString()}</time>
                  {(() => {
                    const t = feedTag(ev.text);
                    return t ? (
                      <>
                        {t.head ? `${t.head} ` : ""}
                        <i className="ftag">{t.tag}</i>
                      </>
                    ) : (
                      ev.text
                    );
                  })()}
                </p>
              ))}
            </div>
          ) : null}
          {config.hasWallet && autoHints(auto, config.live).length > 0 ? (
            <div className="auto off">
              <p className="auto-head">
                <span className="auto-dot off" />
                Auto trading is not fully on
              </p>
              {autoHints(auto, config.live).map((h) => (
                <p key={h.env} className="meta">
                  {h.what} Add <code>{h.env}</code> to <code>.env</code>, then restart (Ctrl-C, npm start).
                </p>
              ))}
            </div>
          ) : null}
          </div>
        ) : null}
        {/* The buy panel only once a coin is picked (a held coin clicked or an address pasted); otherwise what the rules are doing. */}
        {mint ? (
        <div className="panel stack trade">
          <h2 className="trade-head">
            {bagHit?.symbol || shortMint(mint)}
            <button type="button" className="auto-more" onClick={() => setMint(null)} title="Close the coin and show what the rules are doing">
              close
            </button>
          </h2>
          {bagHit?.name ? <span className="meta">{bagHit.name}</span> : null}
          <span className="mint">{mint}</span>
          {curveOf[mint] ? <CurveFlags progress={curveOf[mint].progress} boost={curveOf[mint].boost} /> : null}
          <CapSpark points={sparkPoints} />
          <IntelGrid info={intel[mint]} flow={flows[mint]} />
          {intel[mint]?.ca != null ? (
            <span className="tags">
              <span className={intel[mint]?.ca ? "tag ca" : "tag"}>{intel[mint]?.ca ? "CA" : "not CA"}</span>
            </span>
          ) : null}
          <MarketLinks mint={mint} />
          <WhyView key={mint} mint={mint} />
          <LegitCard mint={mint} />
          <SameNameCard chain="sol" address={mint} />
          <label>
            SOL to spend, max {config.maxBuySol}
            <input value={sol} onChange={(ev) => setSol(ev.target.value)} inputMode="decimal" />
          </label>
          <div className="sizes">
            {[...new Set(["0.1", "0.25", "0.5", config.maxBuySol])]
              .filter((size) => Number(size) > 0 && Number(size) <= Number(config.maxBuySol))
              .map((size) => (
                <button key={size} type="button" className={sol === size ? "size on" : "size"} onClick={() => setSol(size)}>
                  {size}
                </button>
              ))}
          </div>
          <p className="meta">
            slippage {config.slippageBps / 100}% · tip {config.tipLamports} lamports
          </p>
          {extraWallets.length ? (
            <label>
              Trade from
              {tradeFromSelect()}
            </label>
          ) : null}
          {mint ? <GroupTrade key={`group:${mint}`} mint={mint} accounts={extraWallets} live={config.live} sol={sol} tick={tradeTicks[mint] ?? 0} onTraded={() => afterExtraTrade(mint)} /> : null}
          {from !== "main" ? (
            <>
              {auto?.on ? <p className="meta">No stop loss: the bot never manages extra wallets.</p> : null}
              <WalletTrade key={`${from}:${mint}`} mint={mint} accounts={extraWallets} wallet={from} sol={sol} live={config.live} tick={tradeTicks[mint] ?? 0} onTraded={() => afterExtraTrade(mint)} />
            </>
          ) : auto?.on ? (
            <label className="meta" title="The bot sells this buy at that loss, nothing else. Unticked, coins you buy by hand are never sold by the bot">
              <input type="checkbox" checked={buyStop} onChange={(ev) => setBuyStop(ev.target.checked)} /> stop loss −{auto.handStopLossPct}%
            </label>
          ) : null}
          {from === "main" ? (
            <div className="actions">
              <button type="button" className="buy" disabled={!mint || locked(mint)} onClick={() => void onBuy()}>
                {config.live ? "Buy" : "Quote"}
              </button>
            </div>
          ) : null}
          {!config.hasWallet ? (
            <p className="note">Set WALLET_SECRET, SOLANA_RPC_URL and HELIUS_SENDER_URL in .env.</p>
          ) : null}
          {note ? <p className={bad ? "note bad" : "note"}>{note}</p> : null}
        </div>
        ) : auto?.on ? (
          <>
            <ClosedPanel closed={closedPanel} />
          </>
        ) : null}
        {leaders?.trades || (leaders?.leaders.length ?? 0) > 0 ? (
        <div className="panel board wallet leaders">
          <h2>
            Top wallets · 1h {leaders ? <span className="count">{leaders.leaders.length}</span> : null}
          </h2>
          {!leaders || leaders.leaders.length === 0 ? (
            <p className="empty">
              {leaders?.trades
                ? `${leaders.trades} trades seen; no wallet has 5 finished round trips yet.`
                : "Waiting for trades (needs PUMPPORTAL_API_KEY). Fills over the first hour after a restart."}
            </p>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Wallet</th>
                  <th className="r" title="Round trips finished in the hour · wins">Done</th>
                  <th className="r" title="SOL made on finished round trips">SOL</th>
                  <th className="r" title="Median hold">Hold</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {leaders.leaders.map((w) => (
                  <tr key={w.wallet}>
                    <td>
                      <span className="names">
                        <strong>
                          <a className="ca-link" href={walletUrl(w.wallet)} target="_blank" rel="noreferrer">
                            {w.wallet.slice(0, 4)}…{w.wallet.slice(-4)}
                          </a>
                          {w.dev ? <span className="auto-chip">dev</span> : null}
                        </strong>
                        <span title="Coins still held, at their latest cap, minus cost">
                          {w.coins} coins · open {w.openSol >= 0 ? "+" : ""}
                          {w.openSol.toFixed(2)}
                        </span>
                      </span>
                    </td>
                    <td className="r dim">
                      {w.closed} · {w.wins}w
                    </td>
                    <td className={`r ${w.realizedSol >= 0 ? "up" : "down"}`}>
                      {w.realizedSol >= 0 ? "+" : ""}
                      {w.realizedSol.toFixed(2)}
                    </td>
                    <td className="r dim">{holdLabel(w.medianHoldSec)}</td>
                    <td className="r">
                      <button type="button" className="sell sm" title="GMGN 7-day stats" onClick={() => void scoreWallet(w.wallet).then((r) => setLeaderNote(scoreText(r)))}>
                        Score
                      </button>{" "}
                      {copying.has(w.wallet) ? (
                        <span className="dim">copying</span>
                      ) : (
                        <button type="button" className="sell sm copybtn" onClick={() => void copyWallet(w.wallet).then((n) => setLeaderNote(n.text))}>
                          Copy
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {leaderNote ? <p className="meta leadnote">{leaderNote}</p> : null}
        </div>
        ) : null}
        {findsWanted ? (
          <div className="panel board wallet leaders finds">
            <h2 title="Not on your list: KOL trades (3 days), GMGN smart money and the tape's top wallets, ranked on copy result, win rate, buying first, GMGN 7d and 24h P/L. Wallets losing both today and this week are left out.">
              Wallets to try {finds ? <span className="count">{finds.rows.length}</span> : null}
            </h2>
            {!finds ? (
              <p className="empty">Ranking wallets… (first build reads 3 days of KOL trades)</p>
            ) : finds.rows.length === 0 ? (
              <p className="empty">Nothing passes the bar yet.{finds.error ? ` ${finds.error}` : ""}</p>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>Wallet</th>
                    <th className="r" title="Score: copy result + win rate + buying first − piling in + GMGN 7d ROI + 24h. Hover a row for the parts">Score</th>
                    <th className="r" title="Round trips · win rate · what copying them would have made (10% late, fees)">Trips</th>
                    <th className="r" title="First buyer of the coin among tracked wallets · bought within 2 min after another">First</th>
                    <th className="r" title="GMGN realized: 7 days · 24h">7d · 24h</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {finds.rows.map((w) => (
                    <tr key={w.wallet} title={`score parts: copy ${w.parts.copy.toFixed(1)} · win ${w.parts.win.toFixed(1)} · early ${w.parts.early.toFixed(1)} · pile-on ${w.parts.pileOn.toFixed(1)} · 7d ${w.parts.week.toFixed(1)} · 24h ${w.parts.today}\nmedian buy ${w.medianBuyUsd == null ? "?" : `$${Math.round(w.medianBuyUsd)}`} · entry cap ${w.medianEntryCapUsd == null ? "?" : `$${Math.round(w.medianEntryCapUsd / 1000)}k`} · ${w.coins} coins`}>
                      <td>
                        <span className="names">
                          <strong>
                            <a className="ca-link" href={walletUrl(w.wallet)} target="_blank" rel="noreferrer">
                              {w.who.length > 20 ? `${w.wallet.slice(0, 4)}…${w.wallet.slice(-4)}` : w.who}
                            </a>
                          </strong>
                          <span>
                            {w.sources.join(" + ")} · hold {holdLabel(w.medianHoldSec)} · {age(w.lastAt, now)} ago
                          </span>
                        </span>
                      </td>
                      <td className="r">{w.score.toFixed(0)}</td>
                      <td className="r dim">
                        {w.closed} · {Math.round(w.winRate * 100)}%{w.copyPct != null ? <span className={w.copyPct >= 0 ? "up" : "down"}> · {w.copyPct >= 0 ? "+" : ""}{w.copyPct.toFixed(0)}%</span> : null}
                      </td>
                      <td className="r dim">
                        {Math.round(w.firstBuyerPct * 100)}% · {Math.round(w.pileOnPct * 100)}%
                      </td>
                      <td className="r">
                        <span className={(w.d7?.realizedUsd ?? 0) >= 0 ? "up" : "down"}>{w.d7?.realizedUsd == null ? "—" : usd(w.d7.realizedUsd)}</span>
                        {" · "}
                        <span className={(w.d1?.realizedUsd ?? 0) >= 0 ? "up" : "down"}>{w.d1?.realizedUsd == null ? "—" : usd(w.d1.realizedUsd)}</span>
                      </td>
                      <td className="r">
                        {watched.some((c) => c.wallet === w.wallet) ? (
                          <span className="dim">added</span>
                        ) : (
                          <>
                            <button
                              type="button"
                              className="sell sm"
                              title="Add watch-only: no buys, its copies are scored on paper (If copied) first"
                              onClick={() =>
                                void postTrade<{ ok: boolean; error?: string }>({ action: "walletSet", wallet: w.wallet, copy: false, ...(w.who.length <= 20 ? { kol: w.who } : {}) }).then(async (r) => {
                                  setFindNote(r?.ok ? `Watching ${w.who}: paper copies only.` : `Not added: ${r?.error ?? "request failed"}`);
                                  const next = await fetchAuto();
                                  if (next) setAuto(next);
                                })
                              }
                            >
                              Watch
                            </button>{" "}
                            <button type="button" className="sell sm copybtn" title="Start copying live now: its next first buy of a coin buys for you" onClick={() => void copyWallet(w.wallet, w.who.length <= 20 ? w.who : undefined).then((n) => setFindNote(n.text))}>
                              Copy now
                            </button>
                          </>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {findNote ? <p className="meta leadnote">{findNote}</p> : null}
            {finds ? <p className="meta leadnote dim">ranked {age(finds.at, now)} ago{finds.error ? ` · ${finds.error}` : ""}</p> : null}
          </div>
        ) : null}
      </aside>
    </main>
  );
}
