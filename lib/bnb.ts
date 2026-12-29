import { appendFile, mkdir, open, readFile } from "node:fs/promises";
import { BASE, BSC, type EvmChain, forgetOld, holdingsOf, isBnbAddress, type BnbMine, joinFills, keepDangers, mergeTrades, parseBnbCoin, WATCH_MAX, watchList, type BnbCoin, type BnbTrade, type BnbWallet } from "./bnb-pure";
import { bnbStream, type BnbStream, type StreamStatus } from "./bnb-stream";
import { gmgn, gmgnDisplayRoom, gmgnError } from "./gmgn";
import { parseKolTrades } from "./kols";
import { readRowName, rowName, type RowName } from "./same-name-read";
import { saveFile } from "./save-file";
import { parseWalletProfits } from "./wallet-score";

/**
 * The EVM wallet feeds (BNB Chain, Base), one each: GMGN's KOL and smart-money wallets (and yours) watched live on the
 * chain (bnb-stream.ts), their coins' facts from GMGN. Display only: nothing here trades, and the Solana trade path neither waits on it nor imports it.
 * The free nodes refuse eth_getLogs, so what a dropped connection missed comes from GMGN's lists.
 */

const TRADES_MAX = 600;
/** The log's tail read at boot (~250 bytes a trade). */
const SEED_BYTES = 512 * 1024;
const POLL_MS = 5 * 60_000;
const RANK_MS = 24 * 60 * 60_000;
const RANK_BATCH = 100;
const COIN_TICK_MS = 3_000;
/** Display calls a minute left alone: the Solana feed reads only with more than 10 left, and a coin here costs 2.
 * BNB's. Base leaves 1 more, so BNB reads first when both want the room: both share the same 20 a minute.
 * ponytail: one more, not a fixed slice; under the Solana feed's 4 to 8 a minute Base's background facts can lag (a
 * coin you open still reads at once). Split the budget per feed if Base's rows go stale. */
const KEEP_CALLS = 12;
const KEEP_CALLS_BASE = 13;
/** For the first read of a coin you opened: you are waiting for it. All else leaves the Solana feed its share, also
 * while the BNB view is on screen: that feed still runs under it, for its alerts. */
const KEEP_CALLS_OPENED = 2;
/** A page polls every 1.5 s: past this it closed the coin, or is gone. */
const OPENED_MS = 5_000;
/** Coins kept up to date: the newest rows'. */
const FRESH_COINS = 20;
const COIN_STALE_MS = 10 * 60_000;
const OPEN_STALE_MS = 30_000;
/** After a failed read of either half. */
const RETRY_MS = 60_000;
const COINS_MAX = 500;
/** Your own wallets' balances, read this often. */
const MINE_MS = 10_000;

type CoinRead = { at: number; tryAt: number; coin: BnbCoin; info: unknown; error: string | null };
type State = {
  stream: BnbStream | null;
  off: string | null;
  wallets: Record<string, BnbWallet>;
  trades: BnbTrade[];
  coins: Map<string, CoinRead>;
  /** The coins open on a page, read first, and when one last asked. */
  opened: Map<string, number>;
  /** Since when each watched wallet has been watched without a break, ms (the stream's own breaks aside). */
  since: Map<string, number>;
  reading: boolean;
  listError: string | null;
  rev: number;
  /** Your coins held now (balanceOf), and every coin each of your wallets was seen trading, so one stays checked after
   * its trades leave the feed's window. */
  mine?: BnbMine[];
  mineCoins?: Map<string, Set<string>>;
};

export type BnbView = {
  rev: number;
  off: string | null;
  stream: StreamStatus | null;
  listError: string | null;
  same?: true;
  trades?: BnbTrade[];
  wallets?: Record<string, BnbWallet>;
  /** The watched wallets, and since when without a break. */
  watching?: Record<string, number>;
  coins?: Record<string, { at: number; error: string | null; coin: BnbCoin; named: RowName | null }>;
  /** Your own wallets' coins held now. */
  mine?: BnbMine[];
};

/** One chain's feed. `files`: the data files' prefix (bnb keeps its old names). `env`: its two settings, read at start;
 * literal reads at the call, so the env catalog test sees them, and named back as `${ENV}_FEED` / `${ENV}_WS_URL`. */
/** `keep`: display calls its background reads leave free (the opened coin's first read aside); higher = lower priority.
 * `firstPollMs`: when its first list poll goes out, so two feeds' boot polls do not land at once. */
function evmFeed(chain: EvmChain, files: string, env: () => { feed?: string; ws?: string }, keep: number, firstPollMs: number) {
  const WALLETS_FILE = `data/${files}-wallets.json`;
  const TRADES_FILE = `data/${files}-trades.jsonl`;
  const name = chain.id === "bsc" ? "BNB" : "Base";
  // On globalThis: the boot code and the route are bundled apart.
  const g = globalThis as typeof globalThis & Record<string, State | undefined>;
  const st: State = (g[`__pfbot${files === "bnb" ? "Bnb" : "Base"}`] ??= { stream: null, off: "not started", wallets: {}, trades: [], coins: new Map(), opened: new Map(), since: new Map(), reading: false, listError: null, rev: 1 });

  const saveWallets = () => saveFile(WALLETS_FILE, () => JSON.stringify(st.wallets, null, 1));

  /** New trades in (mergeTrades), and to the log, oldest first. */
  function addTrades(list: BnbTrade[], log = true): void {
    const { trades, changed } = mergeTrades(st.trades, list, TRADES_MAX);
    if (changed.length === 0) return;
    st.trades = trades;
    st.rev++;
    if (log) {
      void mkdir("data", { recursive: true })
        .then(() => appendFile(TRADES_FILE, [...changed].reverse().map((t) => `${JSON.stringify(t)}\n`).join("")))
        .catch((err) => console.error(`${files} trade log failed:`, err instanceof Error ? err.message : err));
    }
  }

  async function load(): Promise<void> {
    const raw = await readFile(WALLETS_FILE, "utf8").catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return "{}";
      throw err;
    });
    // A torn file throws here and the feed stays off: starting empty would save over your own wallets.
    st.wallets = JSON.parse(raw) as Record<string, BnbWallet>;
    const file = await open(TRADES_FILE, "r").catch(() => null);
    if (!file) return;
    try {
      const { size } = await file.stat();
      const start = Math.max(0, size - SEED_BYTES);
      const buf = Buffer.alloc(size - start);
      await file.read(buf, 0, buf.length, start);
      const rows = buf.toString("utf8").split("\n").flatMap((line) => {
        try {
          const t = JSON.parse(line) as BnbTrade;
          return t?.tx && t.coin ? [t] : [];
        } catch {
          return [];
        }
      });
      addTrades(rows.reverse(), false);
    } finally {
      await file.close();
    }
  }

  const watched = () => watchList(st.wallets, WATCH_MAX);
  const rewatch = () => {
    const list = watched();
    st.stream?.setWallets(list);
    const on = new Set(list);
    for (const w of st.since.keys()) if (!on.has(w)) st.since.delete(w);
    for (const w of list) if (!st.since.has(w)) st.since.set(w, Date.now());
    st.rev++;
  };

  /** GMGN's newest KOL and smart-money trades: new wallets to watch, and any trade the stream missed. */
  async function pollLists(): Promise<void> {
    const errors: string[] = [];
    for (const kind of ["kol", "smartmoney"]) {
      try {
        const rows = parseKolTrades(await gmgn(["track", kind, "--chain", chain.id, "--limit", "200"], "display"));
        for (const r of rows) {
          const address = r.maker.toLowerCase();
          if (!isBnbAddress(address)) continue;
          const w = (st.wallets[address] ??= { name: r.who, seenAt: 0 });
          // A wallet you named keeps its name.
          if (!w.pinned) w.name = r.who;
          w.seenAt = Math.max(w.seenAt, r.ts);
        }
        const on = new Set(watched());
        addTrades(
          joinFills(rows
            .filter((r) => on.has(r.maker.toLowerCase()) && isBnbAddress(r.mint))
            .map((r) => ({ tx: r.tx.toLowerCase(), wallet: r.maker.toLowerCase(), coin: r.mint.toLowerCase(), side: r.side, at: r.ts, usd: r.usd > 0 ? r.usd : null, ...(r.priceUsd > 0 ? { price: r.priceUsd } : {}), ...(r.symbol ? { symbol: r.symbol } : {}) }))),
        );
      } catch (err) {
        errors.push(`${kind}: ${gmgnError(err, "GMGN read failed")}`);
      }
    }
    const now = Date.now();
    forgetOld(st.wallets, now);
    const stale = Object.entries(st.wallets).filter(([, w]) => !w.muted && now - (w.pnlAt ?? 0) > RANK_MS).map(([a]) => a).slice(0, RANK_BATCH);
    if (stale.length > 0) {
      try {
        const got = new Map([...parseWalletProfits(await gmgn(["portfolio", "profits", "--chain", chain.id, "--period", "7d", "--wallet", ...stale], "display"))].map(([a, p]) => [a.toLowerCase(), p]));
        for (const a of stale) {
          const w = st.wallets[a];
          if (w) Object.assign(w, { pnl7d: got.get(a)?.realizedUsd ?? null, pnlAt: now });
        }
      } catch (err) {
        errors.push(`7-day profit: ${gmgnError(err, "GMGN read failed")}`);
      }
    }
    st.listError = errors.join("; ") || null;
    rewatch();
    await saveWallets();
  }

  /** The coin whose facts to read next: an open one, then new coins (newest first), then the newest rows' old reads. */
  function nextCoin(now: number): string | null {
    const due = (coin: string, ms: number) => {
      const c = st.coins.get(coin);
      return !c || (c.error ? now - c.tryAt > RETRY_MS : now - c.at > ms);
    };
    for (const [coin, at] of st.opened) if (now - at > OPENED_MS) st.opened.delete(coin);
    for (const coin of st.opened.keys()) if (due(coin, OPEN_STALE_MS)) return coin;
    // Your own coins first: their value now is on screen.
    const yours = (st.mine ?? []).map((m) => m.coin);
    const recent = [...new Set([...yours, ...st.trades.map((t) => t.coin)])].slice(0, FRESH_COINS * 4);
    return recent.find((c) => !st.coins.has(c)) ?? recent.slice(0, FRESH_COINS).find((c) => due(c, COIN_STALE_MS)) ?? null;
  }

  /** The vamp check for the newest coin without one whose ticker is known. */
  async function readName(): Promise<void> {
    const recent = [...new Set(st.trades.map((t) => t.coin))].slice(0, FRESH_COINS * 4);
    if (await readRowName(chain.id, recent.map((address) => ({ address, symbol: st.coins.get(address)?.coin.symbol })), keep)) st.rev++;
  }

  async function readCoin(): Promise<void> {
    const now = Date.now();
    if (st.reading) return;
    const address = nextCoin(now);
    const waiting = address != null && st.opened.has(address) && !st.coins.has(address);
    // Names only when no facts are due: the facts hold the honeypot and tax warnings.
    if (!address) {
      await readName();
      return;
    }
    if (!gmgnDisplayRoom(waiting ? KEEP_CALLS_OPENED : keep)) return;
    st.reading = true;
    try {
      const old = st.coins.get(address);
      const [info, security] = await Promise.allSettled([
        gmgn(["token", "info", "--chain", chain.id, "--address", address], "display"),
        gmgn(["token", "security", "--chain", chain.id, "--address", address], "display"),
      ]);
      const failed = info.status === "rejected" ? info.reason : security.status === "rejected" ? security.reason : null;
      const i = info.status === "fulfilled" ? info.value : (old?.info ?? null);
      const read = parseBnbCoin(i, security.status === "fulfilled" ? security.value : null);
      const coin = security.status === "rejected" && old ? keepDangers(read, old.coin) : read;
      st.coins.delete(address);
      st.coins.set(address, { at: info.status === "fulfilled" ? now : (old?.at ?? 0), tryAt: now, coin, info: i, error: failed ? gmgnError(failed, "GMGN read failed") : null });
      while (st.coins.size > COINS_MAX) st.coins.delete(st.coins.keys().next().value!);
      st.rev++;
    } finally {
      st.reading = false;
    }
  }

  /**
   * Your own wallets' coins, read from the chain: every coin each was seen trading, its balanceOf now. What the feed's
   * trades alone cannot say: a sell the stream missed, a buy older than the 600-trade window.
   * ponytail: only coins traded since the wallet was added; one bought before that is not known. GMGN's activity for
   * the wallet could seed the list if that bites.
   */
  async function readMine(): Promise<void> {
    const stream = st.stream;
    if (!stream?.status().up) return;
    const known = (st.mineCoins ??= new Map());
    const yours = Object.entries(st.wallets).filter(([, w]) => w.pinned && !w.muted).map(([a]) => a);
    for (const t of st.trades) if (yours.includes(t.wallet)) (known.get(t.wallet) ?? known.set(t.wallet, new Set()).get(t.wallet)!).add(t.coin);
    const pairs = yours.flatMap((wallet) => [...(known.get(wallet) ?? [])].map((coin) => ({ wallet, coin })));
    const read = await Promise.all(pairs.map((p) => stream.balanceOf(p.coin, p.wallet).catch(() => null)));
    const fromTrades = new Map(holdingsOf(st.trades, st.wallets).map((h) => [`${h.wallet}:${h.coin}`, h]));
    const old = new Map((st.mine ?? []).map((m) => [`${m.wallet}:${m.coin}`, m]));
    const mine: BnbMine[] = [];
    pairs.forEach((p, i) => {
      const key = `${p.wallet}:${p.coin}`;
      const bal = read[i];
      // A failed read keeps the last answer, not a false "sold".
      if (bal == null) {
        const was = old.get(key);
        if (was) mine.push(was);
        return;
      }
      if (bal <= 0n) return;
      const h = fromTrades.get(key);
      // The trades' cost only when they add up to what is held: otherwise a trade was missed and the cost is a guess.
      mine.push({ wallet: p.wallet, coin: p.coin, raw: bal.toString(), costUsd: h && h.raw === bal ? h.costUsd : null, since: h?.since ?? old.get(key)?.since ?? null });
    });
    mine.sort((a, b) => (b.since ?? 0) - (a.since ?? 0));
    if (JSON.stringify(mine) !== JSON.stringify(st.mine ?? [])) {
      st.mine = mine;
      st.rev++;
    }
  }

  /** Once per process, from boot. BNB_FEED=0 / BASE_FEED=0 keeps it off. */
  async function start(): Promise<void> {
    if (st.stream) return;
    const ENV = files.toUpperCase();
    const set = env();
    if (set.feed === "0") {
      st.off = `off: ${ENV}_FEED=0`;
      return;
    }
    const url = set.ws?.trim() || chain.wsDefault;
    if (!/^wss?:\/\/\S+$/.test(url)) {
      st.off = `off: ${ENV}_WS_URL must start with wss://`;
      return;
    }
    st.off = "starting";
    try {
      await load();
    } catch (err) {
      st.off = `off: ${WALLETS_FILE} is not readable (${err instanceof Error ? err.message : err})`;
      throw err;
    }
    try {
      st.stream = bnbStream(url, (trades) => addTrades(trades), chain);
    } catch {
      // The check above lets through what WebSocket refuses (a bad port, a #fragment). Not the URL here: it can hold a key.
      st.off = `off: ${ENV}_WS_URL is not a valid WebSocket address`;
      return;
    }
    st.off = null;
    rewatch();
    // Not gated on the room: 3 calls every 5 min, which gmgn() paces and caps itself; a gate starved it under the
    // Solana feed's reads. One at a time.
    let polling = false;
    const poll = () => {
      if (polling) return;
      polling = true;
      void pollLists()
        .catch((err) => console.error(`${files} lists failed:`, err instanceof Error ? err.message : err))
        .finally(() => (polling = false));
    };
    setTimeout(poll, firstPollMs).unref?.();
    setInterval(poll, POLL_MS).unref?.();
    setInterval(() => void readCoin().catch(() => undefined), COIN_TICK_MS).unref?.();
    setInterval(() => void readMine().catch(() => undefined), MINE_MS).unref?.();
  }

  /** What the page shows. `rev` from its last answer: nothing new sends only the status. `coin`: the one open on it. */
  function view(rev: number, coin: string | null): BnbView {
    if (coin) st.opened.set(coin, Date.now());
    const head = { rev: st.rev, off: st.off, stream: st.stream?.status() ?? null, listError: st.listError };
    if (rev === st.rev) return { ...head, same: true };
    const shown = new Set([...st.trades.map((t) => t.coin), ...(st.mine ?? []).map((m) => m.coin)]);
    if (coin) shown.add(coin);
    return {
      ...head,
      trades: st.trades,
      wallets: st.wallets,
      watching: Object.fromEntries(st.since),
      mine: st.mine ?? [],
      coins: Object.fromEntries([...st.coins].filter(([a]) => shown.has(a)).map(([a, c]) => [a, { at: c.at, error: c.error, coin: c.coin, named: rowName(chain.id, a) }])),
    };
  }

  /** Your own wallet to watch, muting one, or dropping one. Returns why not, or null. */
  async function editWallet(address: string, edit: { add?: string; muted?: boolean; remove?: true }): Promise<string | null> {
    if (!st.stream) return st.off ?? `the ${name} feed is not running`;
    const key = address.toLowerCase();
    const w = st.wallets[key];
    if (edit.add != null) st.wallets[key] = { ...(w ?? { seenAt: 0 }), name: edit.add.trim().slice(0, 40) || w?.name || `${key.slice(0, 6)}…${key.slice(-4)}`, pinned: true, muted: false };
    else if (!w) return "not on the list";
    else if (edit.remove) delete st.wallets[key];
    else w.muted = edit.muted;
    rewatch();
    await saveWallets();
    return null;
  }

  return { start, view, editWallet };
}

export const bnbFeed = evmFeed(BSC, "bnb", () => ({ feed: process.env.BNB_FEED, ws: process.env.BNB_WS_URL }), KEEP_CALLS, 0);
export const baseFeed = evmFeed(BASE, "base", () => ({ feed: process.env.BASE_FEED, ws: process.env.BASE_WS_URL }), KEEP_CALLS_BASE, 60_000);
export const startBnb = bnbFeed.start;
export const bnbView = bnbFeed.view;
export const editBnbWallet = bnbFeed.editWallet;
