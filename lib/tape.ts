import { readRowName, rowName, type RowName } from "./same-name-read";
import { PublicKey } from "@solana/web3.js";
import { cachedFacts, coinFacts, gmgnDisplayRoom } from "./gmgn";
import type { CoinFacts } from "./gmgn-facts";
import { getAssociatedTokenAddressSync, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { holderShares, parseDexFlow, parseGtInfo, type Flow, type GtInfo } from "./intel";
import {
  TAPE_CAP,
  fetchableUrl,
  curveComplete,
  curveMayhem,
  curveNonSol,
  curveQuoteCap,
  curveQuoteMint,
  quotedCapSol,
  curveProgress,
  holderOwners,
  marketCapSolFromCurve,
  mintsToPoll,
  poolBoost,
  poolCapSol,
  vaultTick,
  MIN_PAIR_LIQ_USD,
  type VaultPair,
  parseCap,
  parseCreate,
  warnings,
  isJ7Uri,
  launchLabCap,
  LAUNCHLAB_ID,
  J7_TAG,
  vampOf,
  type Launch,
  parseCreator,
  parseTrade,
  type BigHolders,
  type Trade,
} from "./launches";
import { leaderboard, newLeaders, noteCreator, record, type Leaders } from "./leaders";
import { BusyError, type CoinSite, onSharedIpfs, readSite } from "./coin-site";
import { heliusRpc, settings } from "./env";
import { isAddress } from "./same-site";
import { senderPingUrl } from "./sender-url";
import { SOL_MINT } from "./jupiter";
import { PUMP_AMM_ID } from "./copy-logs";
import { solUsd } from "./sol-price";
import { noteRpc } from "./rpc-meter";
import { techCap, techUri } from "./tech";

const PUMP = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
const PUMP_AMM = new PublicKey(PUMP_AMM_ID);
const WSOL = new PublicKey(SOL_MINT);

const FEED = "wss://pumpportal.fun/api/data";

/** `mayhem` true means the coin is in mayhem mode: the desk drops it. */
export type CapTick = { mint: string; marketCapSol: number; progress: number | null; boost: boolean; mayhem?: boolean };
type CapListener = (tick: CapTick) => void;
/** `more` is true when the count stopped at the page limit. */
export type HolderTick = { mint: string; holders: number; more: boolean };
type FlowListener = (rows: Flow[]) => void;

/** A held coin's PumpSwap pool, priced from websocket ticks on its two vaults. */
type PoolFeed = VaultPair & {
  mint: string;
  pool: string;
  baseVault: string;
  quoteVault: string;
  quote: string;
  baseDecimals: number;
  quoteDecimals: number;
  virtualRaw: number;
  /** The quote coin's price in SOL and SOL's in dollars, from the last poll. */
  quoteSol: number;
  solUsd: number;
  boost: boolean;
  /** The coin's canonical SOL pool, which poolStates reads. Others (a pool found on DexScreener) poll in refreshFeeds. */
  canonical: boolean;
  timer?: ReturnType<typeof setTimeout>;
};

type Tape = {
  /** Trading wallet watched on the curve socket: any change to it (a buy or sell from anywhere) is pushed. */
  wallet?: string;
  walletSub?: number | "asked";
  /** The wallet the pending or live walletSub is for: a reply for an older wallet (rotated meanwhile) is dropped. */
  walletAsked?: string;
  walletFns?: Set<() => void>;
  rows: Launch[];
  caps: Set<CapListener>;
  /** The pages' cap listeners only (also in caps): replays of an old tick go here, never to the engine. */
  pageCaps: Set<CapListener>;
  holders: Map<string, { at: number; tick: Promise<HolderTick | null> }>;
  heliusRefused?: boolean;
  flows: Map<string, Flow>;
  flowFns: Set<FlowListener>;
  flowTimer?: ReturnType<typeof setInterval>;
  flowBusy?: boolean;
  intel: Map<string, { at: number; info: Promise<CoinIntel> }>;
  ws: WebSocket | null;
  started: boolean;
  backoff: number;
  ping?: ReturnType<typeof setInterval>;
  capsTimer?: ReturnType<typeof setInterval>;
  backupTimer?: ReturnType<typeof setInterval>;
  refreshing: boolean;
  seenCaps: Map<string, string>;
  hold?: string[];
  /** Listeners for every curve trade on the feed (tape rows and held coins). */
  tradeFns?: Set<(t: Trade) => void>;
  /** Coins with an extra wallet's take profit / stop loss (wallet-orders.ts): priced like positions. */
  orders?: string[];
  /** Coins in the wallet the page shows (bought by hand, or left over): priced like positions. */
  bags?: string[];
  /** When the page last sent bags: none for BAGS_TTL_MS (page closed) and they stop being priced. */
  bagsAt?: number;
  /** Rolling hour of PumpPortal trades by wallet, for the top-wallets panel. */
  leaders: Leaders;
  /** Every launch seen in the last ARCHIVE_MS, for the late-breakout scan (the tape keeps only 100). */
  archive?: Map<string, Launch>;
  subWs?: WebSocket;
  /** Mint to subscription id, null while the subscribe is in flight. */
  subs: Map<string, number | null>;
  subReq: Map<number, string>;
  subSeq: number;
  /** Held coin to its pool feed. On the shared tape, not this module: Next can load this file twice. */
  poolFeeds?: Map<string, PoolFeed>;
  /** A poll's graduated and quoted coins are being priced: own flag, so a slow DexScreener call stalls only these. */
  slowBusy?: boolean;
};

function tape(): Tape {
  const g = globalThis as typeof globalThis & { __pfbotTape?: Tape };
  if (!g.__pfbotTape) {
    g.__pfbotTape = {
      rows: [],
      caps: new Set(),
      pageCaps: new Set(),
      holders: new Map(),
      flows: new Map(),
      flowFns: new Set(),
      intel: new Map(),
      ws: null,
      started: false,
      backoff: 1_000,
      refreshing: false,
      seenCaps: new Map(),
      leaders: newLeaders(),
      subs: new Map(),
      subReq: new Map(),
      subSeq: 0,
    };
  }
  if (!g.__pfbotTape.caps) g.__pfbotTape.caps = new Set();
  g.__pfbotTape.pageCaps ??= new Set();
  if (g.__pfbotTape.refreshing == null) g.__pfbotTape.refreshing = false;
  if (!g.__pfbotTape.seenCaps) g.__pfbotTape.seenCaps = new Map();
  g.__pfbotTape.leaders ??= newLeaders();
  g.__pfbotTape.holders ??= new Map();
  g.__pfbotTape.flows ??= new Map();
  g.__pfbotTape.flowFns ??= new Set();
  g.__pfbotTape.intel ??= new Map();
  g.__pfbotTape.subs ??= new Map();
  g.__pfbotTape.subReq ??= new Map();
  g.__pfbotTape.subSeq ??= 0;
  return g.__pfbotTape;
}

export function flowOf(mint: string): Flow | undefined {
  return tape().flows.get(mint);
}

/** The last hour's most profitable wallets on tape coins (bots and one-hit wallets left out). */
export function topWallets(opts?: { minClosed?: number; limit?: number; includeBots?: boolean }) {
  const t = tape();
  return { leaders: leaderboard(t.leaders, Date.now(), opts), trades: t.leaders.events.length };
}

const ARCHIVE_MS = 6 * 60 * 60_000;
const ARCHIVE_CAP = 6_000;

/** Every launch seen in the last 6 hours, oldest first. Lost on restart. */
export function archiveRows(): Launch[] {
  return [...(tape().archive?.values() ?? [])];
}

/** A launch seen in the last 6 hours, by mint. */
export function archivedLaunch(mint: string): Launch | undefined {
  return tape().archive?.get(mint);
}

/** DexScreener rows for any mints, 30 per call, each call with the usual timeout. */
export async function dexFlows(mints: string[]): Promise<Flow[]> {
  const out: Flow[] = [];
  for (let i = 0; i < mints.length; i += 30) {
    const res = await timed(`https://api.dexscreener.com/latest/dex/tokens/${mints.slice(i, i + 30).join(",")}`).catch(() => null);
    if (!res?.ok) continue;
    out.push(...parseDexFlow(await res.json().catch(() => null)));
  }
  return out;
}

/** Every launch on the tape, newest first. */
export function tapeRows(): Launch[] {
  return tape().rows;
}

/** Mints the server itself must keep pricing (auto-exit positions), whatever the page shows. */
export function holdMints(mints: string[]): void {
  const t = tape();
  const old = new Set(t.hold ?? []);
  t.hold = mints;
  // Their curve trades too (who traded), for the big-sell shadow log. Tape rows keep their own subscription.
  if (process.env.PUMPPORTAL_API_KEY?.trim()) {
    const now = new Set(mints);
    const added = mints.filter((m) => !old.has(m));
    const rows = rowMints(t.rows);
    const gone = [...old].filter((m) => !now.has(m) && !rows.has(m));
    if (added.length > 0) sendFeed("subscribeTokenTrade", added);
    if (gone.length > 0) sendFeed("unsubscribeTokenTrade", gone);
  }
  // A newly held coin is priced and subscribed now, not on the next 2s poll (in the background: a buy
  // never waits on it). A removal alone waits for the poll. Before startTape, the poll does it.
  if (t.capsTimer && mints.some((mint) => !old.has(mint))) void refreshCaps();
}

// The page re-sends its wallet coins every minute; past this with no word, it is closed.
const BAGS_TTL_MS = 5 * 60_000;
// Wallet coins priced at most: they ride the positions' Helius call and subscriptions.
const BAGS_CAP = 10;

/** Positions plus the wallet's coins (while a page shows them): priced every tick, also in copy mode. */
function heldMints(t: { hold?: string[]; orders?: string[]; bags?: string[]; bagsAt?: number }): string[] {
  const bags = Date.now() - (t.bagsAt ?? 0) < BAGS_TTL_MS ? (t.bags ?? []) : [];
  return [...new Set([...(t.hold ?? []), ...(t.orders ?? []), ...bags])];
}

/** Coins the extra wallets' orders watch: priced every tick, page open or not. */
export function orderMints(mints: string[]): void {
  const t = tape();
  const old = new Set(heldMints(t));
  t.orders = [...new Set(mints)];
  if (t.capsTimer && t.orders.some((mint) => !old.has(mint))) void refreshCaps();
}

/** The wallet's coins, from the page. Without them a coin the bot did not buy shows no value or P/L. */
export function walletMints(mints: string[]): void {
  const t = tape();
  const old = new Set(heldMints(t));
  t.bags = mints.filter(isAddress).slice(0, BAGS_CAP);
  t.bagsAt = Date.now();
  const added = t.bags.filter((mint) => !old.has(mint));
  // Back after a gap (page asleep past BAGS_TTL_MS): its last tick again, as a reconnect's sentCaps skipped it.
  // A coin that went flat sends no new tick, so a page holding a pre-sleep trail would keep that price.
  // Pages only: the engine would take an old cap as a price stamped now.
  for (const mint of added) {
    const tick = lastTick(t, mint);
    if (tick) for (const fn of t.pageCaps) fn(tick);
  }
  if (t.capsTimer && added.length > 0) void refreshCaps();
}

export function launchByMint(mint: string): Launch | undefined {
  return tape().rows.find((row) => row.mint === mint);
}

/** `page`: a page's stream, which also gets replays of a coin's last tick (never the engine). */
export function onCap(fn: CapListener, page = false): () => void {
  const t = tape();
  t.caps.add(fn);
  if (page) t.pageCaps.add(fn);
  return () => {
    t.caps.delete(fn);
    t.pageCaps.delete(fn);
  };
}

export function onFlow(fn: FlowListener): () => void {
  const t = tape();
  t.flowFns.add(fn);
  return () => t.flowFns.delete(fn);
}

export function flowSnapshot(): Flow[] {
  return [...tape().flows.values()];
}

// The tape rows' mints as a Set, rebuilt only when t.rows is replaced (every change assigns a new array): the trade
// feed asks this on each message.
let rowSet: { rows: readonly Launch[]; mints: Set<string> } | null = null;
function rowMints(rows: readonly Launch[]): Set<string> {
  if (rowSet?.rows !== rows) rowSet = { rows, mints: new Set(rows.map((row) => row.mint)) };
  return rowSet.mints;
}

/** Every curve trade the feed sends (needs PUMPPORTAL_API_KEY): tape rows and held coins. */
export function onTrade(fn: (t: Trade) => void): () => void {
  const fns = (tape().tradeFns ??= new Set());
  fns.add(fn);
  return () => fns.delete(fn);
}

/** Called when the trading wallet's account changes: a buy or sell landed, from the desk, the bot or pump.fun. */
export function onWallet(address: string, fn: () => void): () => void {
  const t = tape();
  t.wallet = address;
  const fns = (t.walletFns ??= new Set());
  fns.add(fn);
  syncWalletSub();
  return () => fns.delete(fn);
}

/** The bot wallet changed (lib/rotate.ts): watch the new one, same listeners. */
export function rewatchWallet(address: string): void {
  const t = tape();
  if (t.wallet === address) return;
  const ws = t.subWs;
  t.wallet = address;
  // Still "asked" for the old wallet: its reply is dropped and the new wallet subscribed then (WALLET_REQ handler).
  if (t.walletSub === "asked") return;
  if (typeof t.walletSub === "number" && ws?.readyState === WebSocket.OPEN) unsubscribeWallet(ws, t.walletSub);
  t.walletSub = undefined;
  syncWalletSub();
}

/** Its answer has an id no curve uses: the message handler drops it. */
function unsubscribeWallet(ws: WebSocket, sub: number): void {
  ws.send(JSON.stringify({ jsonrpc: "2.0", id: WALLET_REQ + 1, method: "accountUnsubscribe", params: [sub] }));
}

// Request id for the wallet's accountSubscribe on the curve socket.
const WALLET_REQ = 900_000_002;

/** Keep the wallet subscription on the curve socket (one Helius websocket). Notifies only on our own trades. */
function syncWalletSub(): void {
  const t = tape();
  if (!t.wallet || !t.walletFns?.size) return;
  const ws = t.subWs;
  if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
    openCurveSocket();
    return; // subscribed once it opens
  }
  if (ws.readyState !== WebSocket.OPEN || t.walletSub !== undefined) return;
  t.walletSub = "asked";
  t.walletAsked = t.wallet;
  ws.send(JSON.stringify({ jsonrpc: "2.0", id: WALLET_REQ, method: "accountSubscribe", params: [t.wallet, { commitment: "confirmed", encoding: "base64" }] }));
}

/** One PumpPortal socket for this process, plus a Sender ping so the first click is not cold. */
export function startTape(senderUrl?: string): void {
  const t = tape();
  if (!t.started) {
    t.started = true;
    connect();
  }
  if (senderUrl && !t.ping) {
    // Read each tick: the desk's Sender region switch moves it without a restart.
    t.ping = setInterval(() => {
      const url = settings().senderUrl;
      if (url) timed(senderPingUrl(url)).catch(() => undefined);
    }, 5_000);
  }
  // ponytail: one getMultipleAccounts for the whole tape every 2s, plus live curve subscriptions (syncCurveSubs). PumpPortal trade stream needs a funded key.
  if (!t.backupTimer) {
    t.backupTimer = setInterval(syncWalletSub, 10_000);
  }
  if (!t.capsTimer) {
    t.capsTimer = setInterval(() => {
      void refreshCaps();
    }, 2_000);
    void refreshCaps();
  }
  if (!t.flowTimer) {
    t.flowTimer = setInterval(() => {
      void refreshFlow();
    }, 5_000);
    void refreshFlow();
  }
}

export function curvePda(mint: string): string {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("bonding-curve"), new PublicKey(mint).toBuffer()],
    PUMP,
  )[0].toBase58();
}

/** Canonical PumpSwap pool: index 0, owned by the pump pool-authority, quoted in SOL (or the curve's quote coin). */
function poolAddress(mint: string, quote = WSOL): string {
  const mintKey = new PublicKey(mint);
  const authority = PublicKey.findProgramAddressSync([Buffer.from("pool-authority"), mintKey.toBuffer()], PUMP)[0];
  const index = Buffer.alloc(2);
  return PublicKey.findProgramAddressSync(
    [Buffer.from("pool"), index, authority.toBuffer(), mintKey.toBuffer(), quote.toBuffer()],
    PUMP_AMM,
  )[0].toBase58();
}

function readRpc(): string | null {
  return settings().rpcUrl;
}

/**
 * Every outside request gets a deadline. Each loop here (caps, trade counts, CA) skips while its
 * last run is busy, so one request that never answers would freeze that loop until restart.
 */
const FETCH_TIMEOUT_MS = 8_000;
function timed(url: string, init?: RequestInit): Promise<Response> {
  return fetch(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
}

const PUBLIC_RPC = "https://api.mainnet-beta.solana.com";

/**
 * DAS (getAssetBatch, getTokenAccounts) is Helius-only, so it never goes to a non-Helius trading RPC. Stays on the
 * mainnet host even with Gatekeeper picked: logos and holders only, never on a trade's path.
 */
function dasRpc(): string | null {
  const key = settings().heliusKey;
  if (key) return heliusRpc(key);
  const url = process.env.SOLANA_RPC_URL?.trim();
  try {
    return url && new URL(url).hostname.endsWith("helius-rpc.com") ? url : null;
  } catch {
    return null;
  }
}

/**
 * Raw account data, in the order asked. Uses Helius, or the public RPC when there is no key
 * or Helius turned the key down. Public RPC does not serve DAS, so CA, logos and holders still need Helius.
 */
async function rpcCall<T>(method: string, params: unknown[], only?: string): Promise<T | null> {
  const t = tape();
  // `only`: this RPC and no other (light tape sends board reads to the public RPC, off the Helius limit).
  const helius = only ?? (t.heliusRefused ? null : readRpc());
  // Counted (Helius only: the public RPC is off the account's limit), never gated: these price the
  // open positions the stop losses read.
  const call = async (rpc: string) => {
    const res = await timed(rpc, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    if (rpc !== PUBLIC_RPC) noteRpc("tape", res.status === 429);
    return res;
  };
  let res = helius ? await call(helius) : await call(PUBLIC_RPC);
  if (!only && helius && (res.status === 401 || res.status === 403)) {
    // ponytail: one refusal switches to public RPC until restart. Fix the key and restart to go back.
    t.heliusRefused = true;
    res = await call(PUBLIC_RPC);
  }
  if (!res.ok) return null;
  const body = (await res.json()) as { result?: T };
  return body.result ?? null;
}

/** getMultipleAccounts takes at most 100 keys, so larger lists go in chunks. */
async function getAccounts(addresses: string[], only?: string): Promise<({ data: [string, string] } | null)[] | null> {
  const out: ({ data: [string, string] } | null)[] = [];
  for (let i = 0; i < addresses.length; i += 100) {
    const result = await rpcCall<{ value: ({ data: [string, string] } | null)[] }>("getMultipleAccounts", [
      addresses.slice(i, i + 100),
      // Processed: the default (finalized) misses a coin created in the last ~13s, which then looks
      // like a migrated coin and has no price for its exits.
      { encoding: "base64", commitment: "processed" },
    ], only);
    if (!result) return null;
    out.push(...result.value);
  }
  return out;
}

/** DexScreener trade counts for on-screen coins, 30 per call, every 5s. */
async function refreshFlow(): Promise<void> {
  const t = tape();
  const list = heldMints(t);
  if (t.flowBusy || list.length === 0) return;
  t.flowBusy = true;
  try {
    const changed: Flow[] = [];
    for (let i = 0; i < list.length; i += 30) {
      const batch = list.slice(i, i + 30);
      const res = await timed(`https://api.dexscreener.com/latest/dex/tokens/${batch.join(",")}`).catch(() => null);
      if (!res?.ok) continue;
      for (const row of parseDexFlow(await res.json())) {
        const old = t.flows.get(row.mint);
        if (old && JSON.stringify(old) === JSON.stringify(row)) continue;
        t.flows.set(row.mint, row);
        changed.push(row);
      }
    }
    for (const mint of t.flows.keys()) if (!list.includes(mint)) t.flows.delete(mint);
    if (changed.length > 0) for (const fn of t.flowFns) fn(changed);
  } catch {
    // a timeout or bad body: the next 5s run tries again
  } finally {
    t.flowBusy = false;
  }
}

export type CoinIntel = GtInfo & {
  mint: string;
  /** Percent of supply in the biggest wallet that is not the curve or pool. */
  topWalletPct: number | null;
  /** Percent in the ten biggest such wallets. GT's figure when GT has one. */
  top10Pct: number | null;
  holdersMore: boolean;
};

/** Curve and pool token accounts, under both token programs, so they do not count as holders. */
export type HolderSnapshot = { topWalletPct: number | null; top10Pct: number | null; devPct: number | null };

/**
 * Top holders and the dev's share, for the auto-buyer's last check. Three Helius calls: the curve
 * (for the creator), the largest accounts, and the creator's balance. The curve and pool are left out.
 */
export async function holderSnapshot(mint: string): Promise<HolderSnapshot> {
  const [curve, largest] = await Promise.all([
    getAccounts([curvePda(mint)]).catch(() => null),
    rpcCall<{ value: { address: string; amount: string }[] }>("getTokenLargestAccounts", [mint]).catch(() => null),
  ]);
  const supply = "1000000000000000"; // pump.fun: 1B tokens, 6 decimals
  const shares = largest ? holderShares(largest.value, supply, poolAccounts(mint)) : null;
  const raw = curve?.[0] ? Buffer.from(curve[0].data[0], "base64") : null;
  let devPct: number | null = null;
  if (raw && raw.length >= 81) {
    // BondingCurve.creator: 32 bytes after the `complete` flag at 48.
    const creator = new PublicKey(raw.subarray(49, 81)).toBase58();
    const dev = await rpcCall<{ value: { account: { data: { parsed: { info: { tokenAmount: { amount: string } } } } } }[] }>(
      "getTokenAccountsByOwner",
      [creator, { mint }, { encoding: "jsonParsed" }],
    ).catch(() => null);
    if (dev) {
      const held = dev.value.reduce((sum, acc) => sum + Number(acc.account.data.parsed.info.tokenAmount.amount), 0);
      devPct = (held / Number(supply)) * 100;
    }
  }
  return { topWalletPct: shares?.topWalletPct ?? null, top10Pct: shares?.top10Pct ?? null, devPct };
}

/**
 * A pump coin's dev and top-10 holders (owners, not token accounts) with their tokens now, curve and pool left out.
 * Four RPC calls. Empty when the coin is not on a pump curve or a read fails.
 */
export async function bigHolders(mint: string, skip: string[] = []): Promise<BigHolders> {
  const out: BigHolders = new Map();
  const [creator, largest] = await Promise.all([
    curveCreator(mint).catch(() => null),
    rpcCall<{ value: { address: string; amount: string }[] }>("getTokenLargestAccounts", [mint]).catch(() => null),
  ]);
  const pools = poolAccounts(mint);
  const top = (largest?.value ?? []).filter((a) => !pools.has(a.address)).slice(0, 10);
  if (top.length > 0) {
    const owners = await rpcCall<{ value: ({ data: { parsed: { info: { owner: string } } } } | null)[] }>("getMultipleAccounts", [top.map((a) => a.address), { encoding: "jsonParsed" }]).catch(() => null);
    top.forEach((a, i) => {
      // rank: among distinct holders kept, so a skipped or repeated owner leaves no gap.
      const owner = owners?.value[i]?.data?.parsed?.info?.owner;
      if (owner && !skip.includes(owner) && !out.has(owner)) out.set(owner, { role: "top", rank: out.size + 1, tokens: Number(a.amount) / 1e6 });
    });
  }
  if (creator && !skip.includes(creator)) {
    const known = out.get(creator)?.tokens;
    const dev = known != null ? null : await rpcCall<{ value: { account: { data: { parsed: { info: { tokenAmount: { amount: string } } } } } }[] }>("getTokenAccountsByOwner", [creator, { mint }, { encoding: "jsonParsed" }]).catch(() => null);
    const tokens = known ?? (dev?.value.reduce((sum, acc) => sum + Number(acc.account.data.parsed.info.tokenAmount.amount), 0) ?? 0) / 1e6;
    out.set(creator, { role: "dev", rank: 0, tokens });
  }
  return out;
}

function poolAccounts(mint: string): Set<string> {
  const mintKey = new PublicKey(mint);
  const owners = [new PublicKey(curvePda(mint)), new PublicKey(poolAddress(mint))];
  const out = new Set<string>();
  for (const owner of owners) {
    for (const program of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
      out.add(getAssociatedTokenAddressSync(mintKey, owner, true, program).toBase58());
    }
  }
  return out;
}

async function loadIntel(mint: string): Promise<CoinIntel> {
  const [gt, largest, supply] = await Promise.all([
    timed(`https://api.geckoterminal.com/api/v2/networks/solana/tokens/${mint}/info`, { headers: { accept: "application/json" } })
      .then((res) => (res.ok ? res.json() : null))
      .then(parseGtInfo)
      .catch(() => null),
    rpcCall<{ value: { address: string; amount: string }[] }>("getTokenLargestAccounts", [mint]).catch(() => null),
    rpcCall<{ value: { amount: string } }>("getTokenSupply", [mint]).catch(() => null),
  ]);
  const shares = largest && supply ? holderShares(largest.value, supply.value.amount, poolAccounts(mint)) : null;
  let holders = gt?.holders ?? null;
  let holdersMore = false;
  if (holders == null) {
    const count = await holderCount(mint);
    if (count) {
      holders = count.holders;
      holdersMore = count.more;
    }
  }
  return {
    mint,
    holders,
    holdersMore,
    devPct: gt?.devPct ?? null,
    ca: gt?.ca ?? null,
    xHandle: gt?.xHandle ?? null,
    topWalletPct: shares?.topWalletPct ?? null,
    top10Pct: gt?.top10Pct ?? shares?.top10Pct ?? null,
  };
}

/** Holders, concentration, dev share and X handle for one coin. Cached a minute; GT allows about 10 calls a minute. */
export function coinIntel(mint: string): Promise<CoinIntel> {
  const t = tape();
  const hit = t.intel.get(mint);
  if (hit && Date.now() - hit.at < 60_000) return hit.info;
  const info = loadIntel(mint);
  t.intel.set(mint, { at: Date.now(), info });
  for (const [key, row] of t.intel) if (Date.now() - row.at >= 60_000) t.intel.delete(key);
  return info;
}

// Mint -> its pool's two vaults (base, quote): written once at pool creation, so read once per coin.
const poolVaults = new Map<string, { base: string; quote: string }>();

/** A signed little-endian i128 (the pool's virtual_quote_reserves), as a Number of lamports. */
function readI128(data: Buffer, at: number): number {
  const lo = data.readBigUInt64LE(at);
  const hi = data.readBigInt64LE(at + 8);
  return Number((hi << 64n) + lo);
}

/** Token account amount: u64 at byte 64 (both token programs). */
function vaultAmount(acc: { data: [string, string] } | null | undefined): number {
  const data = acc ? Buffer.from(acc.data[0], "base64") : null;
  return data && data.length >= 72 ? Number(data.readBigUInt64LE(64)) : 0;
}

type PoolState = { boost: boolean; capSol: number | null; baseRaw?: number; quoteRaw?: number; virtualRaw?: number };

/**
 * Each graduated pump coin's canonical PumpSwap pool: its boost flag, and its cap in SOL, priced as the pool
 * prices a trade: (quote vault + virtual_quote_reserves) / base vault. Boosted pools and v2 fees move
 * virtual_quote_reserves; the vault alone priced those pools off the buy quote (a fresh grad position could
 * open "down" and stop out). No cap when the pool is missing or too thin. One RPC call per cycle once a
 * coin's vaults are known (pool and vaults together), two on its first cycle.
 */
async function poolStates(mints: string[], solUsdNow: number): Promise<Map<string, PoolState>> {
  const out = new Map<string, PoolState>();
  if (mints.length === 0) return out;
  const keys: string[] = [];
  const at = new Map<string, { pool: number; base?: number; quote?: number }>();
  for (const mint of mints) {
    const v = poolVaults.get(mint);
    const idx: { pool: number; base?: number; quote?: number } = { pool: keys.push(poolAddress(mint)) - 1 };
    if (v) {
      idx.base = keys.push(v.base) - 1;
      idx.quote = keys.push(v.quote) - 1;
    }
    at.set(mint, idx);
  }
  const accs = await getAccounts(keys);
  type Acc = { data: [string, string] } | null | undefined;
  const price = (mint: string, data: Buffer, base: Acc, quote: Acc) => {
    const row = out.get(mint)!;
    row.baseRaw = vaultAmount(base);
    row.quoteRaw = vaultAmount(quote);
    row.virtualRaw = readI128(data, 245);
    row.capSol = poolCapSol({ baseRaw: row.baseRaw, baseDecimals: 6, quoteRaw: row.quoteRaw, virtualRaw: row.virtualRaw, quoteDecimals: 9, quoteSol: 1, solUsd: solUsdNow });
  };
  // Pools seen for the first time: their vaults are read in a second call now, not next cycle. Next cycle
  // left a fresh grad priced by DexScreener's frozen curve pair for one tick, enough to fire a stop.
  const fresh: { mint: string; data: Buffer; base: string; quote: string }[] = [];
  for (const mint of mints) {
    const idx = at.get(mint)!;
    const acc = accs?.[idx.pool];
    if (!acc) continue;
    const data = Buffer.from(acc.data[0], "base64");
    out.set(mint, { boost: poolBoost(data), capSol: null });
    // Pool layout: base mint at 43, quote mint at 75, base vault at 139, quote vault at 171,
    // virtual_quote_reserves (i128) at 245.
    if (data.length < 261) continue;
    const key = (o: number) => new PublicKey(data.subarray(o, o + 32)).toBase58();
    if (key(43) !== mint || key(75) !== SOL_MINT) continue;
    if (idx.base == null || idx.quote == null) {
      const v = { base: key(139), quote: key(171) };
      poolVaults.set(mint, v);
      fresh.push({ mint, data, ...v });
      continue;
    }
    price(mint, data, accs?.[idx.base], accs?.[idx.quote]);
  }
  if (fresh.length > 0) {
    const vaults = await getAccounts(fresh.flatMap((f) => [f.base, f.quote]));
    fresh.forEach((f, i) => price(f.mint, f.data, vaults?.[2 * i], vaults?.[2 * i + 1]));
  }
  if (poolVaults.size > 2_000) poolVaults.clear(); // ponytail: crude cap; costs one vault read per coin after
  return out;
}

// Airdropped spam sits in a pool with fake liquidity and almost no trades (DOPE: $5.6M "liquidity", $2/24h).
const MIN_PAIR_VOL_USD = 100;

/** Mint -> decimals, for quote coins (never change). */
const quoteDecimals = new Map<string, number>();
/** Quote mint -> its dollar price and the SOL price, from the last poll. */
const quotePrices = new Map<string, { quoteUsd: number; solUsd: number }>();
/** Coins seen on a non-SOL curve: PumpPortal's marketCapSol for them is not in SOL, so its ticks are dropped. */
const nonSolCurves = new Set<string>();

/** First seen on a non-SOL curve: its mark can only be a PumpPortal tick in the quote coin, not SOL, so it goes. */
function markNonSol(t: Tape, mint: string): void {
  if (nonSolCurves.has(mint)) return;
  nonSolCurves.add(mint);
  t.seenCaps.delete(mint);
}
/** Held coins that graduated from a non-SOL curve -> its quote mint: their pool is derived, not waited for on DexScreener. */
const gradQuotes = new Map<string, PublicKey>();

/**
 * Held coins on a curve priced in another coin (CJYe on 2bCC): cap from the curve in quote units,
 * times the quote coin's price from its deepest DexScreener pool. DexScreener's own figure for such a
 * coin comes from whatever stray pool it lists, which can be off by any amount.
 */
async function publishQuoted(coins: { mint: string; quote: string; capRaw: number }[], publish: (tick: CapTick) => void): Promise<void> {
  const price = await solUsd();
  if (!(price > 0) || coins.length === 0) return;
  const quotes = [...new Set(coins.map((c) => c.quote))].slice(0, 30);
  const unknown = quotes.filter((q) => !quoteDecimals.has(q));
  if (unknown.length > 0) {
    const infos = await getAccounts(unknown);
    infos?.forEach((info, i) => {
      const decimals = mintDecimals(info);
      if (decimals != null) quoteDecimals.set(unknown[i]!, decimals);
    });
  }
  const usdOf = await quoteUsd(quotes);
  for (const c of coins) {
    const usd = usdOf.get(c.quote);
    const decimals = quoteDecimals.get(c.quote);
    if (usd == null || decimals == null) continue;
    quotePrices.set(c.quote, { quoteUsd: usd, solUsd: price });
    publish({ mint: c.mint, marketCapSol: quotedCapSol(c.capRaw, decimals, usd, price), progress: null, boost: false });
  }
}

/** SPL mint layout: decimals at byte 44. */
function mintDecimals(acc: { data: [string, string] } | null | undefined): number | null {
  const data = acc ? Buffer.from(acc.data[0], "base64") : null;
  return data && data.length > 44 ? data[44]! : null;
}

/** Quote coins' dollar prices, each from its deepest DexScreener pool. */
async function quoteUsd(quotes: string[]): Promise<Map<string, number>> {
  const res = await timed(`https://api.dexscreener.com/latest/dex/tokens/${quotes.join(",")}`);
  const body = (await res.json()) as { pairs?: { baseToken?: { address?: string }; priceUsd?: string; liquidity?: { usd?: number } }[] };
  const usdOf = new Map<string, { usd: number; liq: number }>();
  for (const pair of body.pairs ?? []) {
    const mint = pair.baseToken?.address;
    const usd = Number(pair.priceUsd);
    const liq = Number(pair.liquidity?.usd ?? 0);
    if (!mint || !(usd > 0) || liq < MIN_PAIR_LIQ_USD) continue;
    const prev = usdOf.get(mint);
    if (!prev || liq > prev.liq) usdOf.set(mint, { usd, liq });
  }
  return new Map([...usdOf].map(([mint, row]) => [mint, row.usd]));
}

/** Held coins' pool feeds; created on first use (a tape saved before this field has none). */
/** Priced through another token than SOL (its curve, its graduated pool, or a pool feed quoted in another coin). */
export function quotedInOther(mint: string): boolean {
  const feed = poolFeeds(tape()).get(mint);
  return nonSolCurves.has(mint) || gradQuotes.has(mint) || (feed != null && feed.quote !== SOL_MINT);
}

function poolFeeds(t: Tape): Map<string, PoolFeed> {
  return (t.poolFeeds ??= new Map());
}

// Time for the other half of a same-slot pair, and for a second trade in that slot, to arrive before pricing.
const VAULT_SETTLE_MS = 30;

/** One vault's websocket tick: a held coin's cap moves on every trade in its pool, not on the 2s poll. */
function onVaultTick(t: Tape, vault: string, raw: Buffer, slot: number): void {
  if (raw.length < 72) return;
  for (const feed of poolFeeds(t).values()) {
    const side = vault === feed.baseVault ? "base" : vault === feed.quoteVault ? "quote" : null;
    if (!side) continue;
    clearTimeout(feed.timer);
    if (!vaultTick(feed, side, Number(raw.readBigUInt64LE(64)), slot)) return;
    feed.timer = setTimeout(() => {
      const cap = poolCapSol(feed);
      if (cap != null && poolFeeds(t).get(feed.mint) === feed) publishCap({ mint: feed.mint, marketCapSol: cap, progress: 100, boost: feed.boost });
    }, VAULT_SETTLE_MS);
    return;
  }
}

// Pools DexScreener listed as PumpSwap that are not priced by this coin (inverted, or another program): read once.
const notFeeds = new Set<string>();

/** Starts a feed for a held coin's PumpSwap pool that poolStates cannot find: a non-SOL quote or another index. */
async function openFeed(mint: string, pool: string, price: number): Promise<void> {
  const acc = (await getAccounts([pool]))?.[0] as ({ data: [string, string]; owner?: string } | null | undefined);
  if (acc === undefined) return;
  const data = acc ? Buffer.from(acc.data[0], "base64") : null;
  const key = (o: number) => new PublicKey(data!.subarray(o, o + 32)).toBase58();
  // No account yet (a derived pool read before the migrate tx lands): try again next poll, not marked bad for good.
  if (!data) return;
  if (data.length < 261 || acc?.owner !== PUMP_AMM_ID || key(43) !== mint) {
    notFeeds.add(pool);
    return;
  }
  const [baseVault, quoteVault, quote] = [key(139), key(171), key(75)];
  const infos = await getAccounts([baseVault, quoteVault, mint, quote]);
  const baseDecimals = mintDecimals(infos?.[2]);
  const quoteDecimals = mintDecimals(infos?.[3]);
  if (baseDecimals == null || quoteDecimals == null) return;
  poolFeeds(tape()).set(mint, {
    mint, pool, baseVault, quoteVault, quote, baseDecimals, quoteDecimals,
    baseRaw: vaultAmount(infos?.[0]),
    quoteRaw: vaultAmount(infos?.[1]),
    baseSlot: 0,
    quoteSlot: 0,
    virtualRaw: readI128(data, 245),
    quoteSol: 0,
    solUsd: price,
    boost: poolBoost(data),
    canonical: false,
  });
}

/** The poll for feeds poolStates does not read: pool and vaults in one call, and the quote coins' prices. */
async function refreshFeeds(feeds: PoolFeed[], price: number, publish: (tick: CapTick) => void): Promise<void> {
  const quotes = [...new Set(feeds.map((f) => f.quote))].filter((q) => q !== SOL_MINT).slice(0, 30);
  const [accs, usdOf] = await Promise.all([
    getAccounts(feeds.flatMap((f) => [f.pool, f.baseVault, f.quoteVault])),
    quotes.length > 0 ? quoteUsd(quotes) : Promise.resolve(new Map<string, number>()),
  ]);
  feeds.forEach((feed, i) => {
    const usd = usdOf.get(feed.quote);
    if (feed.quote === SOL_MINT) feed.quoteSol = 1;
    else if (usd != null) feed.quoteSol = usd / price;
    feed.solUsd = price;
    const pool = accs?.[3 * i];
    if (!pool) return;
    feed.virtualRaw = readI128(Buffer.from(pool.data[0], "base64"), 245);
    const cap = poolCapSol({ ...feed, baseRaw: vaultAmount(accs?.[3 * i + 1]), quoteRaw: vaultAmount(accs?.[3 * i + 2]) });
    if (cap != null) publish({ mint: feed.mint, marketCapSol: cap, progress: 100, boost: feed.boost });
  });
}

async function publishMigrated(mints: string[], publish: (tick: CapTick) => void): Promise<void> {
  const price = await solUsd();
  if (!(price > 0)) return;
  const t = tape();
  const held = new Set(heldMints(t));
  const list = mints.slice(0, 30);
  await Promise.all(
    list.map((mint) => {
      const quote = gradQuotes.get(mint);
      const pool = quote && poolAddress(mint, quote);
      return pool && held.has(mint) && !poolFeeds(t).has(mint) && !notFeeds.has(pool) ? openFeed(mint, pool, price).catch(() => undefined) : undefined;
    }),
  );
  // Coins on a feed poolStates cannot read are priced from their pool here, never from DexScreener's lagging figure.
  const others = list.flatMap((mint) => {
    const feed = poolFeeds(t).get(mint);
    return feed && !feed.canonical ? [feed] : [];
  });
  if (others.length > 0) await refreshFeeds(others, price, publish).catch(() => undefined);
  const priced = new Set(others.filter((f) => f.quoteSol > 0).map((f) => f.mint));
  const pools = await poolStates(list.filter((mint) => !priced.has(mint)), price).catch(() => new Map<string, PoolState>());
  // Graduated pump coins from their own pool; DexScreener only for the rest (other launchpads, PUMP pairs).
  const rest: string[] = [];
  for (const mint of list) {
    if (priced.has(mint)) continue;
    const pool = pools.get(mint);
    if (pool?.capSol != null) publish({ mint, marketCapSol: pool.capSol, progress: 100, boost: pool.boost });
    else rest.push(mint);
    const vaults = poolVaults.get(mint);
    if (!held.has(mint) || !vaults || pool?.baseRaw == null || pool.quoteRaw == null || pool.virtualRaw == null) continue;
    const feed = poolFeeds(t).get(mint);
    if (feed) {
      feed.virtualRaw = pool.virtualRaw;
      feed.boost = pool.boost;
      feed.solUsd = price;
    } else {
      poolFeeds(t).set(mint, {
        mint, pool: poolAddress(mint), baseVault: vaults.base, quoteVault: vaults.quote, quote: SOL_MINT, baseDecimals: 6, quoteDecimals: 9,
        baseRaw: pool.baseRaw, quoteRaw: pool.quoteRaw, baseSlot: 0, quoteSlot: 0, virtualRaw: pool.virtualRaw,
        quoteSol: 1, solUsd: price, boost: pool.boost, canonical: true,
      });
    }
  }
  if (rest.length === 0) return;
  // LaunchLab coins still on their curve: from the curve itself (one call), as DexScreener has no pair for a fresh one.
  // Read alongside DexScreener, not before it: no added wait for the coins DexScreener prices.
  const [onLab, res] = await Promise.all([
    launchLabCaps(rest).catch(() => new Map<string, { capSol: number; progress: number }>()),
    // A DexScreener failure must not drop the LaunchLab prices: it throws after they are published.
    timed(`https://api.dexscreener.com/latest/dex/tokens/${rest.join(",")}`).catch((err: unknown) => err as Error),
  ]);
  for (const [mint, lab] of onLab) publish({ mint, marketCapSol: lab.capSol, progress: lab.progress, boost: false });
  if (res instanceof Error) throw res;
  const flags = new Map([...pools].map(([mint, p]) => [mint, p.boost]));
  const body = (await res.json()) as {
    pairs?: { baseToken?: { address?: string }; priceUsd?: string; liquidity?: { usd?: number }; volume?: { h24?: number }; dexId?: string; pairAddress?: string }[];
  };
  const best = new Map<string, { usd: number; liq: number; pool?: string }>();
  for (const pair of body.pairs ?? []) {
    const mint = pair.baseToken?.address;
    // Price x 1B, not DexScreener's market cap: every value and exit reads cap / 1e9 as the token
    // price, and a coin with another supply (PUMP has 1T) would be off by that ratio.
    const usd = Number(pair.priceUsd) * 1e9;
    const liq = pair.liquidity == null && pair.dexId === "meteoradbc" ? MIN_PAIR_LIQ_USD : Number(pair.liquidity?.usd ?? 0);
    // No h24 field yet (a fresh pair) is not spam: only a reported, tiny volume is.
    const vol = pair.volume?.h24;
    if (!mint || !(usd > 0) || liq < MIN_PAIR_LIQ_USD || (vol != null && Number(vol) < MIN_PAIR_VOL_USD)) continue;
    const prev = best.get(mint);
    if (!prev || liq > prev.liq) best.set(mint, { usd, liq, pool: pair.dexId === "pumpswap" ? pair.pairAddress : undefined });
  }
  // A LaunchLab coin on its curve takes the curve's price: DexScreener lags it.
  for (const mint of onLab.keys()) best.delete(mint);
  for (const [mint, cap] of best) publish({ mint, marketCapSol: cap.usd / price, progress: 100, boost: flags.get(mint) === true });
  // A held coin whose deepest pool is a PumpSwap pool we could not derive: from the next poll it prices from that pool.
  for (const [mint, cap] of best) {
    if (cap.pool && held.has(mint) && !poolFeeds(t).has(mint) && !notFeeds.has(cap.pool)) await openFeed(mint, cap.pool, price).catch(() => undefined);
  }
}

const LAUNCHLAB = new PublicKey(LAUNCHLAB_ID);

/** Coins with no LaunchLab pool, or one that migrated: never read again (neither changes back). Lost on restart. */
const notLab = new Set<string>();
/** Coins priced from their LaunchLab curve: their curve ticks (progress under 100) are their real price (lastCapSol). */
const labMints = new Set<string>();

/** LaunchLab pools (seeds "pool", mint, WSOL) of these coins still on their curve: cap and progress. */
async function launchLabCaps(mints: string[]): Promise<Map<string, { capSol: number; progress: number }>> {
  const out = new Map<string, { capSol: number; progress: number }>();
  const ask: { mint: string; pda: string }[] = [];
  for (const mint of mints) {
    if (notLab.has(mint)) continue;
    try {
      ask.push({ mint, pda: PublicKey.findProgramAddressSync([Buffer.from("pool"), new PublicKey(mint).toBuffer(), WSOL.toBuffer()], LAUNCHLAB)[0].toBase58() });
    } catch {
      notLab.add(mint); // not a key
    }
  }
  if (ask.length === 0) return out;
  const accounts = await getAccounts(ask.map((a) => a.pda));
  // Read failed: tried again next poll; the position's unpriced alert shows if it lasts.
  if (!accounts) return out;
  accounts.forEach((acc, i) => {
    const { mint } = ask[i]!;
    const data = acc ? Buffer.from(acc.data[0], "base64") : null;
    const lab = data ? launchLabCap(data) : null;
    if (lab) {
      labMints.add(mint);
      out.set(mint, lab);
    } else if (!data || data[17]! >= 2) {
      notLab.add(mint);
      labMints.delete(mint);
    }
  });
  return out;
}

const LIGHT_SUBS_CAP = 120;

/** Light tape's live subscriptions: the coins held (positions, recordings, wallet coins). */
function lightSubs(): string[] {
  return mintsToPoll([], heldMints(tape()), LIGHT_SUBS_CAP).filter(isAddress);
}

async function refreshCaps(): Promise<void> {
  const t = tape();
  // Light tape: held coins every 2s with live subscriptions. Only held coins are priced (the boards are gone).
  const light = settings().tapeLight;
  const mints = mintsToPoll([], heldMints(t), 200).filter(isAddress);
  // Light: live websocket ticks for held coins and the boards' coins (a few credits per 15 minutes),
  // kept in step every tick, also when nothing is due for a poll (or the old ones would keep streaming).
  const heldNow = new Set(heldMints(t));
  for (const mint of gradQuotes.keys()) if (!heldNow.has(mint)) gradQuotes.delete(mint);
  // Every tape coin that trades gets a mark: kept while on the tape, a position or in the page's last coin list
  // (even expired: a page back from sleep gets its coins' last ticks from these).
  const keep = new Set([...(t.hold ?? []), ...(t.bags ?? []), ...t.rows.map((row) => row.mint)]);
  for (const mint of t.seenCaps.keys()) if (!keep.has(mint)) t.seenCaps.delete(mint);
  for (const [mint, feed] of poolFeeds(t)) {
    if (heldNow.has(mint)) continue;
    clearTimeout(feed.timer);
    poolFeeds(t).delete(mint);
  }
  if (light) syncCurveSubs(lightSubs());
  if (mints.length === 0) {
    if (!light && t.subs.size > 0) syncCurveSubs([]);
    return;
  }
  if (t.refreshing) return;
  t.refreshing = true;
  try {
    const held = new Set(heldMints(t));
    // Light: our positions on Helius; board and watched coins on the public RPC, so they never use
    // Helius credits or crowd a copy buy into a 429. A failed public read just skips that round.
    const viaHelius = light ? mints.filter((mint) => held.has(mint)) : mints;
    const viaPublic = light ? mints.filter((mint) => !held.has(mint)) : [];
    const [mine, board] = await Promise.all([
      viaHelius.length > 0 ? getAccounts(viaHelius.map((mint) => curvePda(mint))).catch(() => null) : Promise.resolve([]),
      viaPublic.length > 0 ? getAccounts(viaPublic.map((mint) => curvePda(mint)), PUBLIC_RPC).catch(() => null) : Promise.resolve([]),
    ]);
    // A failed Helius read still lets a good public board read through, and the other way round.
    const order = [...(mine ? viaHelius : []), ...(board ? viaPublic : [])];
    const values = [...(mine ?? []), ...(board ?? [])];
    const migrated: string[] = [];
    const quoted: { mint: string; quote: string; capRaw: number }[] = [];
    values.forEach((acc, i) => {
      const mint = order[i];
      if (!mint) return;
      // A held coin with no curve (another launchpad, PUMP) or priced in another token trades through
      // Jupiter: price it from DexScreener like a graduated coin, so its exits keep working.
      if (!acc || acc.data[0].length === 0) {
        if (held.has(mint)) migrated.push(mint);
        return;
      }
      const raw = Buffer.from(acc.data[0], "base64");
      if (curveNonSol(raw)) markNonSol(t, mint);
      if (held.has(mint) && curveNonSol(raw) && !curveMayhem(raw)) {
        // Still on its curve: price it from the curve and its quote coin. Graduated: from its pools.
        const q = curveComplete(raw) ? null : curveQuoteCap(raw);
        if (q) quoted.push({ mint, quote: new PublicKey(q.quote).toBase58(), capRaw: q.capRaw });
        else {
          // DexScreener had no pair yet, so it had no price, no P/L and no stop for its whole hold.
          if (curveComplete(raw)) gradQuotes.set(mint, new PublicKey(curveQuoteMint(raw)!));
          migrated.push(mint);
        }
        return;
      }
      // Mayhem and non-SOL curves both go through the mayhem flag, which drops the coin everywhere.
      if (curveMayhem(raw) || curveNonSol(raw)) return publishCap({ mint, marketCapSol: 0, progress: null, boost: false, mayhem: true });
      const sol = marketCapSolFromCurve(raw);
      if (sol != null) {
        publishCap({ mint, marketCapSol: sol, progress: curveProgress(raw), boost: false });
        return;
      }
      if (curveComplete(raw)) migrated.push(mint);
    });
    if (migrated.length > 0 || quoted.length > 0) void priceSlow(t, migrated, quoted);
    // Light: live subscriptions for held coins and the page's boards (Small, Above), not the whole tape.
    if (!light) syncCurveSubs(mints);
  } catch {
    // next tick retries
  } finally {
    t.refreshing = false;
  }
}

/** The part of a poll that can wait on DexScreener (up to 8 s), off the poll's own flag so curve coins keep their 2s. */
async function priceSlow(t: Tape, migrated: string[], quoted: { mint: string; quote: string; capRaw: number }[]): Promise<void> {
  if (t.slowBusy) return;
  t.slowBusy = true;
  try {
    if (migrated.length > 0) await publishMigrated(migrated, publishCap).catch(() => undefined);
    if (quoted.length > 0) await publishQuoted(quoted, publishCap).catch(() => undefined);
  } finally {
    t.slowBusy = false;
  }
}

/** One curve read for a coin's cap in SOL now (null: no curve, graduated, or the read failed). */
export async function curveCapSol(mint: string): Promise<number | null> {
  if (!isAddress(mint)) return null;
  const acc = (await getAccounts([curvePda(mint)]).catch(() => null))?.[0];
  return acc ? marketCapSolFromCurve(Buffer.from(acc.data[0], "base64")) : null;
}

/** Cap in SOL of a coin still trading on its SOL curve; null once it graduated (complete) or if priced in another coin. */
export async function openCurveCapSol(mint: string): Promise<number | null> {
  if (!isAddress(mint)) return null;
  const acc = (await getAccounts([curvePda(mint)]).catch(() => null))?.[0];
  if (!acc) return null;
  const data = Buffer.from(acc.data[0], "base64");
  // A graduated coin's curve price is frozen.
  if (curveComplete(data) || curveQuoteCap(data)) return null;
  return marketCapSolFromCurve(data);
}

/**
 * A coin's cap on its open curve, in whatever it is priced in: SOL for SOL curves, raw quote-coin units for a
 * curve priced in another coin (ChatGBT in OPENAI PreStocks, Pumpémon in CARDS), with that quote mint. Null
 * once it graduated, for a mayhem coin, or with no curve. For comparing one coin's price over time.
 */
export async function curveCap(mint: string): Promise<{ cap: number; quote: string | null } | null> {
  if (!isAddress(mint)) return null;
  const acc = (await getAccounts([curvePda(mint)]))?.[0];
  if (!acc) return null;
  const data = Buffer.from(acc.data[0], "base64");
  if (curveComplete(data) || curveMayhem(data)) return null;
  const q = curveQuoteCap(data);
  if (q) return q.capRaw > 0 ? { cap: q.capRaw, quote: new PublicKey(q.quote).toBase58() } : null;
  const sol = marketCapSolFromCurve(data);
  return sol && sol > 0 ? { cap: sol, quote: null } : null;
}

/** The coin's creator from its pump curve (bytes 49..81), or null (not a pump coin, or unreadable). One RPC call. */
export async function curveCreator(mint: string): Promise<string | null> {
  if (!isAddress(mint)) return null;
  const acc = (await getAccounts([curvePda(mint)]).catch(() => null))?.[0];
  if (!acc) return null;
  const data = Buffer.from(acc.data[0], "base64");
  return data.length >= 81 ? new PublicKey(data.subarray(49, 81)).toBase58() : null;
}

export type FeedCoin = {
  symbol?: string;
  name?: string;
  logo?: string;
  capSol: number | null;
  progress: number | null;
  grad: boolean;
  holders: number | null;
  moreHolders?: boolean;
  gmgn?: Pick<CoinFacts, "sniperPct" | "smartDegens" | "createdAt">;
  /** How old `gmgn` is, ms, on the server's clock: the row shows its age and dims it once old. */
  gmgnAgeMs?: number;
  /** Client only: gmgnAgeMs turned into a time on the tab's own clock when the reply arrived. */
  gmgnAt?: number;
  /** The coin's own website, from its metadata (lib/coin-site.ts): null when it names none, absent until read. */
  site?: CoinSite | null;
  /** The vamp check (lib/same-name-read.ts): null until made. */
  named?: RowName | null;
};

/** holdersAt: when its holder count was last read (0: never), so the holder budget goes round every coin. */
const feedCoinCache = new Map<string, { at: number; holdersAt: number; coin: FeedCoin }>();
/** Under the page's 30 s poll, so each poll reads fresh; a second tab or an early read in between hits the cache. */
const FEED_COIN_TTL_MS = 25_000;
/** Holder counts page through DAS: only this many coins per call get one, longest-uncounted first. */
const FEED_HOLDERS = 15;
/** Reads in flight by their mint list: two tabs (or an early read beside a poll) share one. */
const feedInFlight = new Map<string, Promise<Record<string, FeedCoin>>>();

/**
 * Name, logo, cap, curve progress and holders for the Live page's coins. One curve batch read, a pool read (else
 * DexScreener) for graduated coins, names from DAS (cached for good), holders cached a minute. Cached 25 s per coin.
 */
export async function feedCoins(mints: string[]): Promise<Record<string, FeedCoin>> {
  const key = mints.join();
  let read = feedInFlight.get(key);
  if (!read) {
    read = readFeedCoins(mints).finally(() => feedInFlight.delete(key));
    feedInFlight.set(key, read);
  }
  const out = await read;
  readFeedFacts(mints);
  readFeedSites(mints);
  void readFeedNames(mints.map((address) => ({ address, symbol: out[address]?.symbol ?? tokenNameCache.get(address)?.symbol }))).catch(() => undefined);
  for (const mint of mints) {
    const hit = cachedFacts(mint);
    const f = hit?.facts;
    if (out[mint] && f) out[mint] = { ...out[mint], gmgn: { sniperPct: f.sniperPct, smartDegens: f.smartDegens, createdAt: f.createdAt }, gmgnAgeMs: Date.now() - hit.at };
    const site = feedSites.get(mint);
    if (out[mint] && site !== undefined) out[mint] = { ...out[mint], site };
    if (out[mint]) out[mint] = { ...out[mint], named: rowName("sol", mint) };
  }
  return out;
}

/**
 * GMGN reads for feed coins no copy has read yet, newest rows first: two coins (four calls) per FEED_FACTS_GAP_MS at
 * most, whatever the tabs ask. Optional: only while 10+ display calls are left this minute (the KOL, smart-money and
 * wallet-check reads come first) and no 429 ban in the last 10 min (a ban stops trade reads too).
 */
const FEED_FACTS_PER_ROUND = 2;
/** Name checks per page poll (30 s), one display call each, only with over this many calls left: facts come first, here and on BNB. */
const FEED_NAMES_PER_ROUND = 2;
const FEED_NAMES_LEAVE = 12;
async function readFeedNames(coins: { address: string; symbol: string | undefined }[]): Promise<void> {
  for (let i = 0; i < FEED_NAMES_PER_ROUND; i++) if (!(await readRowName("sol", coins, FEED_NAMES_LEAVE))) return;
}

const FEED_FACTS_GAP_MS = 30_000;
/** A coin whose read failed (or came back half) is not tried again for this long, so it does not block the rows below. */
const FEED_FACTS_RETRY_MS = 5 * 60_000;
let feedFactsAt = 0;
const feedFactsInFlight = new Set<string>();
const feedFactsFailed = new Map<string, number>();
/** In the background: the facts show on the next poll. A copy's own read (shadowGmgn) usually got there first. */
function readFeedFacts(mints: string[]): void {
  const now = Date.now();
  if (now - feedFactsAt < FEED_FACTS_GAP_MS || !gmgnDisplayRoom(10)) return;
  const todo = mints
    .filter((m) => !cachedFacts(m) && !feedFactsInFlight.has(m) && now - (feedFactsFailed.get(m) ?? 0) > FEED_FACTS_RETRY_MS)
    .slice(0, FEED_FACTS_PER_ROUND);
  if (todo.length > 0) feedFactsAt = now;
  for (const mint of todo) {
    feedFactsInFlight.add(mint);
    void coinFacts(mint, "display")
      // Resolved with `failed`: one half failed after the other was sent. Rejected: both failed; when both were refused
      // by the display budget nothing was sent, so the coin is tried again next round.
      .then(
        (got) => Boolean(got.failed),
        (err: unknown) => (err as { code?: unknown } | null)?.code !== "GMGN_BUDGET",
      )
      .then((failed) => {
        if (!failed) return;
        if (feedFactsFailed.size > 500) feedFactsFailed.clear();
        feedFactsFailed.set(mint, Date.now());
      })
      .finally(() => feedFactsInFlight.delete(mint));
  }
}

const feedSites = new Map<string, CoinSite | null>();
/**
 * Coins waiting for their metadata read, newest rows first. Two lanes: files on the shared IPFS gateway are paced in
 * readSite (seconds each), so they must not hold up the rest.
 */
const siteLanes = { ipfs: { max: 2, running: 0, queue: [] as string[] }, web: { max: 5, running: 0, queue: [] as string[] } };
const sitesInFlight = new Set<string>();
/** When a coin whose read failed may be tried again. */
const siteRetryAt = new Map<string, number>();
const SITE_RETRY_MS = 5 * 60_000;

/** Feed coins' websites, read once each in the background from the metadata links tokenNames kept: shown on the next poll. */
function readFeedSites(mints: string[]): void {
  const now = Date.now();
  for (const lane of Object.values(siteLanes)) lane.queue = [];
  for (const m of mints) {
    const uri = tokenNameCache.get(m)?.uri;
    if (uri && !feedSites.has(m) && !sitesInFlight.has(m) && (siteRetryAt.get(m) ?? 0) <= now) siteLanes[onSharedIpfs(uri) ? "ipfs" : "web"].queue.push(m);
  }
  for (const lane of Object.values(siteLanes)) while (lane.running < lane.max && lane.queue.length > 0) void runSites(lane);
}

async function runSites(lane: (typeof siteLanes)["ipfs"]): Promise<void> {
  lane.running++;
  for (let mint; (mint = lane.queue.shift()); ) {
    sitesInFlight.add(mint);
    try {
      const site = await readSite(tokenNameCache.get(mint)!.uri!);
      if (feedSites.size > 5_000) feedSites.clear();
      feedSites.set(mint, site);
    } catch (err) {
      if (siteRetryAt.size > 500) siteRetryAt.clear();
      // A busy gateway: back in the queue on the next poll.
      if (!(err instanceof BusyError)) siteRetryAt.set(mint, Date.now() + SITE_RETRY_MS);
    } finally {
      sitesInFlight.delete(mint);
    }
  }
  lane.running--;
}

/** The websites already read for these coins, no new reads: for feed rows past the ones whose facts are read. */
export function knownSites(mints: string[]): Record<string, CoinSite> {
  return Object.fromEntries(mints.flatMap((m) => (feedSites.get(m) ? [[m, feedSites.get(m)!]] : [])));
}

async function readFeedCoins(mints: string[]): Promise<Record<string, FeedCoin>> {
  const now = Date.now();
  const out: Record<string, FeedCoin> = {};
  const stale = mints.filter((mint) => {
    const hit = feedCoinCache.get(mint);
    if (hit && now - hit.at < FEED_COIN_TTL_MS) out[mint] = hit.coin;
    return !out[mint];
  });
  if (stale.length === 0) return out;
  // Holder counts start now, beside the price reads they do not need. Longest-uncounted first, so coins past the
  // budget get theirs on a later poll rather than never.
  const holdersAt = (mint: string) => feedCoinCache.get(mint)?.holdersAt ?? 0;
  const toCount = [...stale].sort((a, b) => holdersAt(a) - holdersAt(b)).slice(0, FEED_HOLDERS);
  const counting = Promise.all(toCount.map((mint) => holderCount(mint)));
  // Curves on the public RPC, as the tape reads coins it does not hold. The graduated and other-coin pricing below
  // goes through the tape's own readers (Helius), as for held coins: only the coins that need it.
  const [names, curves] = await Promise.all([tokenNames(stale), getAccounts(stale.map(curvePda), PUBLIC_RPC).catch(() => null)]);
  const coins = new Map<string, FeedCoin>();
  const graduated: string[] = [];
  const quoted: { mint: string; quote: string; capRaw: number }[] = [];
  stale.forEach((mint, i) => {
    const acc = curves?.[i];
    // An account with no data is no curve, as the tape's poll reads it.
    const raw = acc && acc.data[0].length > 0 ? Buffer.from(acc.data[0], "base64") : null;
    const grad = raw ? curveComplete(raw) : false;
    const n = names.get(mint);
    const curveSol = raw && !grad && !curveMayhem(raw) && !curveNonSol(raw) ? marketCapSolFromCurve(raw) : null;
    // The tape's last tick, but for a graduated coin only a pool tick: a row still on the tape keeps its frozen curve cap.
    const tick = lastTick(tape(), mint);
    const tapeSol = tick && (!grad || tick.progress === 100) ? tick.marketCapSol : null;
    const coin: FeedCoin = { symbol: n?.symbol || undefined, name: n?.name || undefined, logo: n?.logo, capSol: curveSol ?? tapeSol, progress: raw && !grad ? curveProgress(raw) : grad ? 100 : null, grad, holders: null };
    coins.set(mint, coin);
    // No curve read at all: no idea which coins graduated, so no pool or DexScreener call for every one.
    if (coin.capSol != null || !curves) return;
    // A curve priced in another coin (a "PEPE" curve), from that coin's price; graduated or no pump curve at all:
    // its pool, else DexScreener. Both as the tape prices its held coins.
    const q = raw && !grad && !curveMayhem(raw) ? curveQuoteCap(raw) : null;
    if (q) quoted.push({ mint, quote: new PublicKey(q.quote).toBase58(), capRaw: q.capRaw });
    else if (grad || !raw) graduated.push(mint);
  });
  const priced = (tick: CapTick) => {
    const coin = coins.get(tick.mint);
    if (coin && tick.marketCapSol > 0) coin.capSol = tick.marketCapSol;
    // No pump curve read (a LaunchLab coin): the tick's own progress.
    if (coin && coin.progress == null && tick.progress != null && tick.progress < 100) coin.progress = tick.progress;
  };
  await Promise.all([
    graduated.length > 0 ? publishMigrated(graduated, priced).catch(() => undefined) : undefined,
    quoted.length > 0 ? publishQuoted(quoted, priced).catch(() => undefined) : undefined,
  ]);
  const counts = await counting;
  for (const tick of counts) if (tick) Object.assign(coins.get(tick.mint)!, { holders: tick.holders, moreHolders: tick.more });
  const counted = new Set(counts.flatMap((tick) => (tick ? [tick.mint] : [])));
  for (const [mint, coin] of coins) {
    const was = feedCoinCache.get(mint);
    // A coin past the holder budget keeps its last count (and its "+") rather than none.
    if (!counted.has(mint) && was) Object.assign(coin, { holders: was.coin.holders, moreHolders: was.coin.moreHolders });
    // A failed curve read sent every coin down the no-curve path: shown once, not cached.
    if (curves) feedCoinCache.set(mint, { at: now, holdersAt: counted.has(mint) ? now : (was?.holdersAt ?? 0), coin });
    out[mint] = coin;
  }
  for (const [mint, row] of feedCoinCache) if (now - row.at >= 5 * FEED_COIN_TTL_MS) feedCoinCache.delete(mint);
  return out;
}

/** A cap tick's dedupe mark, as kept in seenCaps ("mayhem" for a mayhem coin). */
const capMark = (tick: CapTick) => `${tick.marketCapSol}|${tick.progress ?? ""}|${tick.boost ? 1 : 0}`;

/** A non-SOL curve's row holds a cap in its quote coin, so only its mark (in SOL) counts. */
function lastTick(t: Tape, mint: string): CapTick | null {
  const row = nonSolCurves.has(mint) ? undefined : t.rows.find((item) => item.mint === mint);
  if (row) return row.marketCapSol > 0 ? { mint, marketCapSol: row.marketCapSol, progress: row.progress, boost: row.boost } : null;
  const mark = t.seenCaps.get(mint);
  if (!mark || mark === "mayhem") return null;
  const [sol, progress, boost] = mark.split("|");
  return Number(sol) > 0 ? { mint, marketCapSol: Number(sol), progress: progress ? Number(progress) : null, boost: boost === "1" } : null;
}

/** Last market cap in SOL sent for a mint, so a page that just loaded does not wait for the next change. */
/**
 * offCurve: the caller knows the coin traded off its pump curve (a pool or a router). Then only a pool-priced tick
 * (progress 100) counts: a curve tick still on the tape is the frozen cap from before it graduated.
 */
export function lastCapSol(mint: string, offCurve = false): number | null {
  const tick = lastTick(tape(), mint);
  // A LaunchLab coin's curve tick is live, not frozen: it never had a pump curve.
  if (!tick || (offCurve && tick.progress !== 100 && !labMints.has(mint))) return null;
  return tick.marketCapSol;
}

/** The last tick sent for each held coin: a page (re)connecting starts from these, not from ticks it missed. */
export function sentCaps(): CapTick[] {
  const t = tape();
  return heldMints(t).flatMap((mint) => lastTick(t, mint) ?? []);
}

/** Sends a cap tick when it differs from the last one sent for that mint. */
function publishCap(tick: CapTick): void {
  const t = tape();
  if (tick.mayhem) {
    t.rows = t.rows.filter((row) => row.mint !== tick.mint);
    if (t.seenCaps.get(tick.mint) === "mayhem") return;
    t.seenCaps.set(tick.mint, "mayhem");
    for (const fn of t.caps) fn(tick);
    return;
  }
  const mark = capMark(tick);
  const live = t.rows.find((item) => item.mint === tick.mint);
  if (live) {
    if (tick.marketCapSol === live.marketCapSol && tick.progress === live.progress && tick.boost === live.boost) return;
    live.marketCapSol = tick.marketCapSol;
    live.progress = tick.progress;
    live.boost = tick.boost;
    // Display only, off this path: it queues the coin and returns.
    techCap(live.mint, live.symbol, live.name, live.marketCapSol);
  } else if (t.seenCaps.get(tick.mint) === mark) {
    return;
  }
  t.seenCaps.set(tick.mint, mark);
  for (const fn of t.caps) fn(tick);
}

/**
 * Free live caps: one RPC websocket with accountSubscribe on each bonding curve, so every trade
 * pushes a tick within a second. The 2s poll stays as the fallback and handles graduated coins.
 */
function syncCurveSubs(mints: string[]): void {
  const t = tape();
  const ws = t.subWs;
  // Curve subscriptions by mint, vault ones as v:<address>. Feeds exist for held coins only.
  const want = new Set([...mints, ...[...poolFeeds(t).values()].flatMap((f) => [`v:${f.baseVault}`, `v:${f.quoteVault}`])]);
  // Nothing to watch: never open a socket just for that (light tape with no positions calls this every 2s).
  if (want.size === 0 && ws?.readyState !== WebSocket.OPEN) return;
  if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
    openCurveSocket();
    return;
  }
  if (ws.readyState !== WebSocket.OPEN) return;
  for (const [mint, sub] of t.subs) {
    if (want.has(mint)) continue;
    if (sub != null) ws.send(JSON.stringify({ jsonrpc: "2.0", id: 0, method: "accountUnsubscribe", params: [sub] }));
    t.subs.delete(mint);
  }
  for (const mint of want) {
    if (t.subs.has(mint)) continue;
    const id = ++t.subSeq;
    t.subs.set(mint, null);
    t.subReq.set(id, mint);
    ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "accountSubscribe",
        params: [mint.startsWith("v:") ? mint.slice(2) : curvePda(mint), { encoding: "base64", commitment: "processed" }],
      }),
    );
  }
}

function openCurveSocket(): void {
  const t = tape();
  const helius = t.heliusRefused ? null : readRpc();
  const ws = new WebSocket((helius ?? PUBLIC_RPC).replace(/^http/, "ws"));
  t.subWs = ws;
  t.subs.clear();
  t.subReq.clear();
  t.walletSub = undefined;
  ws.addEventListener("open", syncWalletSub);
  ws.addEventListener("message", (ev) => {
    let msg: {
      id?: number;
      result?: unknown;
      method?: string;
      params?: { subscription?: number; result?: { context?: { slot?: number }; value?: { data?: [string, string]; err?: unknown; logs?: string[] } | null } };
    };
    try {
      msg = JSON.parse(typeof ev.data === "string" ? ev.data : "{}");
    } catch {
      return; // one bad frame must not throw out of the listener
    }
    if (msg.id === WALLET_REQ) {
      const sub = typeof msg.result === "number" ? msg.result : undefined;
      if (t.walletAsked !== t.wallet) {
        // Asked for the wallet the bot rotated away from: drop it and watch the current one.
        if (sub !== undefined) unsubscribeWallet(ws, sub);
        t.walletSub = undefined;
        syncWalletSub();
        return;
      }
      t.walletSub = sub;
      return;
    }
    if (msg.method === "accountNotification" && msg.params?.subscription === t.walletSub) {
      for (const fn of t.walletFns ?? []) fn();
      return;
    }
    if (msg.id != null) {
      const mint = t.subReq.get(msg.id);
      t.subReq.delete(msg.id);
      if (mint && t.subs.has(mint) && typeof msg.result === "number") t.subs.set(mint, msg.result);
      return;
    }
    if (msg.method !== "accountNotification") return;
    const data = msg.params?.result?.value?.data?.[0];
    let mint: string | undefined;
    for (const [m, sub] of t.subs) if (sub === msg.params?.subscription) mint = m;
    if (!mint || !data) return;
    const raw = Buffer.from(data, "base64");
    if (mint.startsWith("v:")) {
      // No slot means no way to pair the vaults: the poll prices it.
      const slot = msg.params?.result?.context?.slot;
      if (slot != null) onVaultTick(t, mint.slice(2), raw, slot);
      return;
    }
    // A held coin on a non-SOL curve: priced from this tick with the last poll's quote price, so its
    // card and exits move with every trade. Not held, or no quote price yet: dropped as before.
    if (curveNonSol(raw)) markNonSol(t, mint);
    const heldNonSol = curveNonSol(raw) && !curveMayhem(raw) && heldMints(t).includes(mint);
    const q = heldNonSol && !curveComplete(raw) ? curveQuoteCap(raw) : null;
    const quote = q ? new PublicKey(q.quote).toBase58() : "";
    const qp = quotePrices.get(quote);
    const decimals = quoteDecimals.get(quote);
    if (q && qp && decimals != null) return publishCap({ mint, marketCapSol: quotedCapSol(q.capRaw, decimals, qp.quoteUsd, qp.solUsd), progress: null, boost: false });
    // Held, not mayhem, but no quote price yet (boot) or graduated: the poll prices it. A mayhem tick would wipe its card.
    if (heldNonSol) return;
    // Mayhem and non-SOL curves both go through the mayhem flag, which drops the coin everywhere.
      if (curveMayhem(raw) || curveNonSol(raw)) return publishCap({ mint, marketCapSol: 0, progress: null, boost: false, mayhem: true });
    const sol = marketCapSolFromCurve(raw);
    // Graduated curves read zero; the poll prices those from the pool.
    if (sol != null) publishCap({ mint, marketCapSol: sol, progress: curveProgress(raw), boost: false });
  });
  // The next poll reopens it.
  ws.addEventListener("error", () => ws.close());
}

const HOLDER_PAGE = 1000;
const HOLDER_PAGES = 3;

/** Helius DAS token accounts for one mint, up to HOLDER_PAGES pages. */
async function countHolders(rpc: string, mint: string): Promise<HolderTick | null> {
  const owners = new Set<string>();
  for (let page = 1; page <= HOLDER_PAGES; page++) {
    const res = await timed(rpc, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getTokenAccounts",
        params: { mint, page, limit: HOLDER_PAGE },
      }),
    });
    const body = (await res.json()) as { result?: { token_accounts?: unknown[] } };
    const accounts = body.result?.token_accounts;
    if (!accounts) return null;
    holderOwners(accounts, owners);
    if (accounts.length < HOLDER_PAGE) return { mint, holders: owners.size, more: false };
  }
  return { mint, holders: owners.size, more: true };
}

const HOLDER_TTL_MS = 60_000;

/** Holder count for one coin, asked for when it is selected. Cached a minute per coin. */
export function holderCount(mint: string): Promise<HolderTick | null> {
  const t = tape();
  const rpc = dasRpc();
  if (!rpc) return Promise.resolve(null);
  const hit = t.holders.get(mint);
  if (hit && Date.now() - hit.at < HOLDER_TTL_MS) return hit.tick;
  const tick = countHolders(rpc, mint).catch(() => null);
  t.holders.set(mint, { at: Date.now(), tick });
  for (const [key, row] of t.holders) if (Date.now() - row.at >= HOLDER_TTL_MS) t.holders.delete(key);
  return tick;
}

/** uri: the metadata file's address, as the creator set it. */
type TokenName = { name: string; symbol: string; logo?: string; uri?: string };

/** Names never change, so this cache is never cleared. */
const tokenNameCache = new Map<string, TokenName>();

/** Name, ticker and logo for any mint, from DAS. For wallet coins that are not on the tape. */
export async function tokenNames(mints: string[]): Promise<Map<string, TokenName>> {
  const missing = mints.filter((mint) => !tokenNameCache.has(mint));
  const rpc = dasRpc();
  if (rpc && missing.length > 0) {
    try {
      const res = await timed(rpc, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAssetBatch", params: { ids: missing.slice(0, 1000) } }),
      });
      const body = (await res.json()) as {
        result?: ({
          id?: string;
          content?: { json_uri?: unknown; metadata?: { name?: unknown; symbol?: unknown }; links?: { image?: unknown } };
        } | null)[];
      };
      for (const asset of body.result ?? []) {
        const meta = asset?.content?.metadata;
        if (!asset?.id || !meta) continue;
        const name = typeof meta.name === "string" ? meta.name.trim() : "";
        const symbol = typeof meta.symbol === "string" ? meta.symbol.trim() : "";
        const image = asset.content?.links?.image;
        const logo = typeof image === "string" ? (fetchableUrl(image) ?? undefined) : undefined;
        const uri = typeof asset.content?.json_uri === "string" && asset.content.json_uri ? asset.content.json_uri : undefined;
        if (name || symbol) tokenNameCache.set(asset.id, { name, symbol, logo, uri });
      }
    } catch {
      // the wallet still lists the mint; the name comes on the next load
    }
  }
  return new Map(mints.flatMap((mint) => (tokenNameCache.has(mint) ? [[mint, tokenNameCache.get(mint)!] as const] : [])));
}

/** Held coins' warnings, read once each: J7_TAG and "vamp of …". */
const coinTagCache = new Map<string, string[]>();
/** Reads out, and when a failed one may run again. */
const coinTagNext = new Map<string, number>();
const COIN_TAG_RETRY_MS = 60_000;

/**
 * A coin's warnings: J7_TAG when j7tracker.io hosts its metadata, "vamp of X $1.2M" when an older coin under its
 * ticker ran (vampOf). Null until read: the first call starts the read in the background and never waits on it, so
 * nothing on the buy or sell path is slowed. One DAS getAsset (coins not seen at launch) and one DexScreener search.
 */
export function coinTags(mint: string, symbol: string): string[] | null {
  const have = coinTagCache.get(mint);
  if (have) return have;
  if ((coinTagNext.get(mint) ?? 0) > Date.now()) return null;
  coinTagNext.set(mint, Infinity);
  void readCoinTags(mint, symbol).then(
    (tags) => {
      coinTagCache.set(mint, tags);
      coinTagNext.delete(mint);
    },
    () => coinTagNext.set(mint, Date.now() + COIN_TAG_RETRY_MS),
  );
  return null;
}

async function readCoinTags(mint: string, symbol: string): Promise<string[]> {
  const row = archivedLaunch(mint);
  let j7 = row ? row.warnings.includes(J7_TAG) : null;
  let ticker = row?.symbol || symbol;
  const rpc = dasRpc();
  if (j7 == null && rpc) {
    const res = await timed(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAsset", params: { id: mint } }) });
    const asset = ((await res.json()) as { result?: { content?: { json_uri?: unknown; metadata?: { symbol?: unknown } } } }).result;
    if (!asset) throw new Error("no asset");
    j7 = isJ7Uri(typeof asset.content?.json_uri === "string" ? asset.content.json_uri : undefined);
    if (typeof asset.content?.metadata?.symbol === "string" && asset.content.metadata.symbol.trim()) ticker = asset.content.metadata.symbol.trim();
  }
  let vamp: string | null = null;
  if (ticker) {
    const res = await timed(`https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(ticker)}`);
    if (!res.ok) throw new Error(`DexScreener ${res.status}`);
    vamp = vampOf(await res.json(), mint, ticker, row?.ts ?? null);
  }
  return [...(j7 ? [J7_TAG] : []), ...(vamp ? [vamp] : [])];
}

function feedUrl(): string {
  const key = process.env.PUMPPORTAL_API_KEY?.trim();
  if (!key) return FEED;
  return `${FEED}?api-key=${encodeURIComponent(key)}`;
}

function sendFeed(method: string, keys?: string[]): void {
  const ws = tape().ws;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify(keys ? { method, keys } : { method }));
}

/** A create message (PumpPortal's, or one built from Helius logs): onto the tape. True when it was a create. */
function addCreate(raw: string, trades: boolean): boolean {
  const t = tape();
  const parsed = parseCreate(raw, Date.now());
  if (!parsed) return false;
  // Mayhem-mode coins are never shown.
  if (parsed.mayhem || t.rows.some((row) => row.mint === parsed.mint)) return true;
  const { metaUri, ...fields } = parsed;
  const row: Launch = { ...fields, warnings: warnings(parsed, t.rows) };
  techUri(row.mint, metaUri);
  const next = [row, ...t.rows].slice(0, TAPE_CAP);
  const dropped = t.rows.filter((old) => !next.some((kept) => kept.mint === old.mint));
  t.rows = next;
  if (trades) {
    sendFeed("subscribeTokenTrade", [row.mint]);
    const held = new Set(t.hold ?? []);
    const gone = dropped.map((old) => old.mint).filter((m) => !held.has(m));
    if (gone.length > 0) sendFeed("unsubscribeTokenTrade", gone);
  }
  t.archive ??= new Map();
  t.archive.set(row.mint, row);
  for (const [mint, old] of t.archive) {
    if (Date.now() - old.ts > ARCHIVE_MS || t.archive.size > ARCHIVE_CAP) t.archive.delete(mint);
    else break; // oldest first: the rest are newer
  }
  return true;
}

function connect(): void {
  const t = tape();
  const trades = Boolean(process.env.PUMPPORTAL_API_KEY?.trim());
  const ws = new WebSocket(feedUrl());
  t.ws = ws;
  ws.addEventListener("open", () => {
    t.backoff = 1_000;
    sendFeed("subscribeNewToken");
    const keys = [...new Set([...t.rows.map((row) => row.mint), ...(t.hold ?? [])])];
    if (trades && keys.length > 0) sendFeed("subscribeTokenTrade", keys);
  });
  ws.addEventListener("message", (ev) => {
    const raw = typeof ev.data === "string" ? ev.data : "";
    // Every trade feeds the 1-hour wallet leaderboard (who traded, not just the price).
    const trade = parseTrade(raw);
    if (trade) {
      // The new-launch leaderboard counts tape coins only, not the held coins subscribed for the big-sell log.
      if (rowMints(t.rows).has(trade.mint)) record(t.leaders, trade, Date.now());
      for (const fn of t.tradeFns ?? []) fn(trade);
    }
    const created = parseCreator(raw);
    if (created) noteCreator(t.leaders, created.mint, created.creator);
    const cap = parseCap(raw);
    if (cap) {
      const row = t.rows.find((item) => item.mint === cap.mint);
      if (row && !nonSolCurves.has(cap.mint)) publishCap({ mint: cap.mint, marketCapSol: cap.marketCapSol, progress: row.progress, boost: row.boost });
      return;
    }
    addCreate(raw, trades);
  });
  const retry = () => {
    if (t.ws !== ws) return;
    t.ws = null;
    const wait = t.backoff;
    t.backoff = Math.min(t.backoff * 2, 30_000);
    setTimeout(connect, wait);
  };
  ws.addEventListener("close", retry);
  ws.addEventListener("error", () => ws.close());
}
