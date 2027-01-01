import {
  OnlinePumpSdk,
  PUMP_SDK,
  getBuyTokenAmountFromSolAmount,
  getBuyV3TokenAmountFromQuoteAmount,
  getSellSolAmountFromTokenAmount,
  isSolLikeQuoteMint,
} from "@pump-fun/pump-sdk";
import {
  OnlinePumpAmmSdk,
  PumpAmmSdk,
  buyQuoteInput,
  canonicalPumpPoolPda,
  sellBaseInput,
  supportsTradeV2,
} from "@pump-fun/pump-swap-sdk";
import {
  AccountLayout,
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  createTransferCheckedInstruction,
  getAccount,
  getAssociatedTokenAddressSync,
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  TokenAccountNotFoundError,
  unpackMint,
} from "@solana/spl-token";
import {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  type Commitment,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import BN from "bn.js";
import bs58 from "bs58";

import { SELL_CONFIRMED_MAX_IMPACT_PCT, settings } from "./env";
import { formatUnits, solToLamports, toUnits } from "./money";
import { feeFor, senderEndpoint, senderPingUrl, senderUp, TIP_ACCOUNTS } from "./sender-url";
export { TIP_ACCOUNTS };
import { avgEntrySol, buyFill, fillsSinceFlat, heldAfter, sellFill, sellRaw, transferIn, txView, type Fill, type TxView } from "./cost";
import { jupBuild, SOL_MINT, TX_MAX_BYTES, txSize } from "./jupiter";
import { noteRpc, type RpcSource } from "./rpc-meter";
import { solUsd, solUsdNow } from "./sol-price";
import { curvePda, lastCapSol, launchByMint, tokenNames } from "./tape";
import { curveMayhem } from "./launches";
import { capSupply } from "./format";
import { EarlyReads } from "./early";
import { compileV1, signV1 } from "./tx-v1";
import type { CurveEvent } from "./copy-logs";
import { appendFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { accountSignerSync, hasAccount } from "./accounts";


const CURVE_TTL_MS = 8_000;
const GLOBAL_TTL_MS = 60_000;
// A blockhash lives about 60s; refresh in the background so a send never waits on it. Every 10s
// keeps it under HASH_TTL_MS for ~8.6k RPC calls a day; the 2s tick only pings Sender (no credits).
const WARM_TICK_MS = 2_000;
// A copy buy now reads at most two things at once (mint and curve; globals are kept warm), so two sockets.
const RPC_WARM_SOCKETS = 2;
const WARM_IDLE_MS = 60_000;
const HASH_REFRESH_MS = 10_000;
const HASH_TTL_MS = 20_000;
const LAND_TIMEOUT_MS = 20_000;
const SEND_TIMEOUT_MS = 10_000;
// Sender forwards once (maxRetries 0): the same signed bytes go again this often until the tx lands or LAND_TIMEOUT_MS.
const RESEND_MS = 1_000;
// A tx signed with a blockhash up to HASH_TTL_MS old can land until ~150 blocks (~60s) after that hash.
const HASH_LIFE_MS = 90_000;
const QUOTE_ONLY = "Quote only. Set PUMP_LIVE=1 to send.";
// Jupiter buys only: refuse thin or long routes. Sells have their own impact cap (SELL_MAX_IMPACT_PCT below),
// so a thin pool bought into can refuse its own exit. Copies keep this cap too (skipped for them in 64a37bb,
// reverted 0f229e1). 5, not more: our own buy moving a thin pool is paid at once. Copies refused as "price
// ran" are COPY_MAX_GAP_PCT, a different limit.
const JUP_MAX_BUY_IMPACT_PCT = 5;
// A sell through Jupiter losing more than SELL_MAX_IMPACT_PCT (default 3%) to price impact is not sent.
// pump.fun shows ~0.3% on a normal sale into its pools (the curve, pool and multi-hop routes trade there
// too). Impact is against the route's own pools, so a crashed coin with liquidity still sells. Refused: the
// desk offers Sell anyway (one sale, up to SELL_CONFIRMED_MAX_IMPACT_PCT); an auto exit tries again next
// check. Losing full auto exits (stop loss, time stop under water, dev sold...) through Jupiter: least loss
// first, never stuck. Reset once the coin sells, by any route (sell()). ponytail: the step count is per coin
// and in memory; the setting only changes on a restart, which clears it too.
const JUP_EXIT_IMPACT_STEPS = [5, 15, 30];
const JUP_MAX_HOPS = 3;
// Routes run more programs than a curve trade. The priority fee is paid on the limit, so this costs at most
// 0.00028 SOL a Jupiter trade at MAX_CU_PRICE. ponytail: fixed limit, simulate for the real figure if fees
// matter.
const JUP_CU_LIMIT = 1_400_000;
// No curve (another launchpad, or PUMP's empty one): Jupiter is the only way to trade it.
export const NO_CURVE = /Bonding curve account not found|Invalid BondingCurve/;
// The pool read found no pool. Any other error (429, timeout) is not proof there is none: fail and retry.
export const NO_POOL = /Pool account not found/;
/** A pump.fun-launched mint (vanity suffix): it has a curve even when the RPC has not shown it yet. */
const isPumpMint = (mint: string) => mint.endsWith("pump");

export type TradeResult = {
  ok: boolean;
  live: boolean;
  sent: boolean;
  error?: string;
  tokens?: string;
  sol?: string;
  signature?: string;
  venue?: "curve" | "pool" | "hop" | "jupiter";
  /** A Jupiter buy whose route had no price impact figure, so JUP_MAX_BUY_IMPACT_PCT saw 0. Counted before deciding to refuse those. */
  jupNoImpact?: boolean;
  note?: string;
  /** Click to tx built (RPC reads, route, simulation), click to Sender ack, and click to confirmed, in ms. */
  prepMs?: number;
  sendMs?: number;
  landMs?: number;
  /** The slot its confirmation was read at (landed buys). */
  landSlot?: number;
  /** A curve buy's quoted price, SOL per token, fee-free (on the copied wallet's footing): the copy gap's "ours". */
  solPerToken?: number;
  /** Sent, not confirmed in time, and may still land. */
  pending?: boolean;
  /** Failed on chain because the price moved past the slippage allowed (venue-aware: slippageCode). */
  slippage?: boolean;
  /** Sender tip this send paid (feeFor), in lamports. */
  tipLamports?: number;
  /** Times the signed tx was posted to Sender again while waiting for it to land (RESEND_MS). */
  resent?: number;
  /** A sell refused for Jupiter price impact: the route's impact, %, and the most a confirmed retry may allow (Sell anyway). */
  impactPct?: number;
  impactCapPct?: number;
};

export type Bag = {
  mint: string;
  name: string;
  symbol: string;
  ui: string;
  logo?: string;
  /** Last market cap in SOL; the page keeps it live from the tape stream. */
  capSol?: number | null;
};

type MintMeta = { tokenProgram: PublicKey; decimals: number };

type Hash = { blockhash: string; lastValidBlockHeight: number; at: number };

export type CurveSnap = {
  at: number;
  /** Read early, at a copy's signal (curveEarly): checked against the copied trade before use. */
  early?: boolean;
  tokenProgram: PublicKey;
  decimals: number;
  state: Awaited<ReturnType<OnlinePumpSdk["fetchBuyState"]>>;
};

type Globals = {
  at: number;
  global: Awaited<ReturnType<OnlinePumpSdk["fetchGlobal"]>>;
  feeConfig: Awaited<ReturnType<OnlinePumpSdk["fetchFeeConfig"]>>;
};

type Cache = {
  /** The last bot-wallet load failure and when: rethrown for KEY_RETRY_MS instead of re-reading and re-deriving the key. */
  keypairError?: { err: Error; at: number };
  connection?: Connection;
  fast?: Connection;
  confirm?: Connection;
  /** Built once: each OnlinePumpSdk costs ~12ms of CPU to set up. */
  pump?: OnlinePumpSdk;
  amm?: OnlinePumpAmmSdk;
  keypair?: Keypair;
  /** WALLET_SECRET (treasuryKeypair). Same as keypair until the first rotation. */
  treasury?: Keypair;
  globals?: Globals;
  curves: Map<string, CurveSnap>;
  /** Token program and decimals never change for a mint. */
  meta: Map<string, MintMeta>;
  hash?: Hash;
  hashTimer?: ReturnType<typeof setInterval>;
  hashFetching?: boolean;
  /** Warm-up runs until then; a trade or auto mode's sync pushes it on. */
  warmUntil?: number;
  /** Mint -> time until which a buy of it may still land. Blocks a second buy. */
  inflight: Map<string, number>;
  /** `${signature}|${mint}|${owner}` -> the buy in it (or null), its block time in ms, tokens held after, and the sender
   * when it is a transfer in (null: not one; missing: cached before senders were read). Confirmed txs never change. */
  fills: Map<string, { fill: Fill | null; at: number; heldAfter: number; from?: { owner: string; account: string; tokens: number } | null }>;
  /** `${sender}|${mint}|${send sig}|${hops left}` -> the sender's entry before that send (in flight or complete). */
  sentEntries?: Map<string, Promise<{ entry: number | null; complete: boolean }>>;
  /** Mint -> token account, from the last bags() call. */
  accounts?: Map<string, string>;
  /** The Accounts tab's wallets: owner -> mint -> token account (bags() under withSigner). */
  otherAccounts?: Map<string, Map<string, string>>;
  /** Mint -> entry found at a given balance, and when. Only a balance change (a buy or sell) can change the entry. */
  entryAt: Map<string, { ui: string; found: Entry; at: number; misses: number }>;
  /** Mint -> how many times its auto exit was refused on Jupiter price impact (JUP_EXIT_IMPACT_STEPS). */
  exitImpactStep: Map<string, number>;
  /** Mint -> its curve's quote coin, null when it has no pump curve (quoteOf). Never changes. */
  quotes: Map<string, PublicKey | null>;
};

function cache(): Cache {
  const g = globalThis as typeof globalThis & { __pfbotTrade?: Cache };
  if (!g.__pfbotTrade) g.__pfbotTrade = { curves: new Map(), meta: new Map(), inflight: new Map(), fills: new Map(), entryAt: new Map(), quotes: new Map(), exitImpactStep: new Map() };
  // A cache from before a reload may lack fields added since.
  g.__pfbotTrade.meta ??= new Map();
  g.__pfbotTrade.inflight ??= new Map();
  g.__pfbotTrade.fills ??= new Map();
  g.__pfbotTrade.entryAt ??= new Map();
  g.__pfbotTrade.quotes ??= new Map();
  g.__pfbotTrade.exitImpactStep ??= new Map();
  return g.__pfbotTrade;
}

/** source: counted per minute (rpc-meter, the Settings status). */
function newConnection(commitment: Commitment, url: string | null, source: RpcSource): Connection {
  if (!url) throw new Error("SOLANA_RPC_URL or HELIUS_API_KEY is not set");
  const once = async (input: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1]) => {
    // A call that never answers would leave a sell (and an auto exit) stuck; fail it so it retries.
    const res = await fetch(input, { ...init, signal: AbortSignal.timeout(10_000) });
    noteRpc(source, res.status === 429);
    return res;
  };
  // No web3.js 429 retries: it waits 0.5-4s per retry, hidden inside a trade. One short retry here, then fail and say so.
  return new Connection(url, {
    commitment,
    disableRetryOnRateLimit: true,
    fetch: async (input, init) => {
      const res = await once(input, init);
      if (res.status !== 429 || source !== "trade") return res;
      await sleep(250);
      return once(input, init);
    },
  });
}

/** The main RPC without the background gate, for a trade's follow-up HTTP reads. Never subscribe on it: no second websocket. */
function confirmConnection(): Connection {
  const c = cache();
  return (c.confirm ??= newConnection("confirmed", settings().rpcUrl, "trade"));
}

function connection(): Connection {
  const c = cache();
  return (c.connection ??= newConnection("confirmed", settings().rpcUrl, "main"));
}

function pumpSdk(): OnlinePumpSdk {
  const c = cache();
  return (c.pump ??= new OnlinePumpSdk(fastConnection()));
}

function ammSdk(): OnlinePumpAmmSdk {
  const c = cache();
  return (c.amm ??= new OnlinePumpAmmSdk(fastConnection()));
}

/**
 * The one confirmed-commitment connection, shared with auto mode's copy subscriptions: each
 * Connection opens its own websocket, and Helius refuses extra ones with a 429.
 */
export function rpcConnection(): Connection {
  return connection();
}

/**
 * Reads that price or size a trade: at processed, a slot or two ahead of confirmed, so quotes are
 * fresher and a sell right after a buy sees the new balance. Not for history calls (those need confirmed).
 * On TRADE_RPC_URL when set, so the tape, copy feed and balance polls cannot 429 a stop loss.
 */
function fastConnection(): Connection {
  const c = cache();
  return (c.fast ??= newConnection("processed", settings().tradeRpcUrl, "trade"));
}

/**
 * The wallet a desk call on another account signs with (Accounts tab, withSigner). Unset everywhere else, so the bot and
 * the main desk always sign with WALLET_SECRET: a store lookup, no I/O, nothing added to the trade path.
 */
const signerHook = new AsyncLocalStorage<Keypair>();

/** Run a trade, bags or transfer as another wallet: every keypair() read inside (sign, owner, token accounts) is `kp`. */
export function withSigner<T>(kp: Keypair, run: () => T): T {
  return signerHook.run(kp, run);
}

/** The bot's current wallet, once it has rotated (lib/rotate.ts): { pubkey, since }. Unset: the bot trades WALLET_SECRET. */
export const BOT_WALLET_FILE = "data/bot-wallet.json";

export function keypair(): Keypair {
  const other = signerHook.getStore();
  if (other) return other;
  const c = cache();
  if (c.keypair) return c.keypair;
  // A broken wallet file or passphrase throws on every call: rethrow it for a while, not a file read + scrypt each time.
  if (c.keypairError && Date.now() - c.keypairError.at < KEY_RETRY_MS) throw c.keypairError.err;
  try {
    c.keypair = savedBot() ?? treasuryKeypair();
    c.keypairError = undefined;
    return c.keypair;
  } catch (err) {
    c.keypairError = { err: err instanceof Error ? err : new Error(String(err)), at: Date.now() };
    throw c.keypairError.err;
  }
}

/** How long a failed bot-wallet load is rethrown before it is tried again (a fixed .env needs a restart anyway). */
const KEY_RETRY_MS = 30_000;

/** The rotated bot wallet from BOT_WALLET_FILE, decrypted once. A broken file or store throws: trading from the wrong wallet is worse than not trading. */
function savedBot(): Keypair | null {
  const saved = readBotWallet();
  if (!saved) return null;
  if (typeof saved.pubkey !== "string") throw new Error(`${BOT_WALLET_FILE} has no pubkey`);
  return accountSignerSync(saved.pubkey);
}

/**
 * BOT_WALLET_FILE as written by a rotation: { pubkey, since }. Null when there is none (no rotation yet); throws when it
 * exists but cannot be read, so the wallet loader never trades from the wrong wallet. Display readers catch it.
 */
export function readBotWallet(): { pubkey?: unknown; since?: number } | null {
  try {
    return JSON.parse(readFileSync(BOT_WALLET_FILE, "utf8")) as { pubkey?: unknown; since?: number };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`${BOT_WALLET_FILE} cannot be read: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** When the bot wallet last changed (ms), or null: no rotation yet, or an unreadable file. */
export function botWalletSince(): number | null {
  try {
    return readBotWallet()?.since ?? null;
  } catch {
    return null;
  }
}

/** WALLET_SECRET: the treasury. Rotated bot wallets are funded from it and swept back into it. Before any rotation it is also the bot wallet. */
export function treasuryKeypair(): Keypair {
  const c = cache();
  if (!c.treasury) {
    const secret = settings().walletSecret;
    if (!secret) throw new Error("WALLET_SECRET is not set");
    c.treasury = Keypair.fromSecretKey(bs58.decode(secret));
  }
  return c.treasury;
}

/** The treasury's address, or null without WALLET_SECRET. */
export function treasuryAddress(): string | null {
  try {
    return treasuryKeypair().publicKey.toBase58();
  } catch {
    return null;
  }
}

/** Switch the bot to another wallet (a rotation). Token accounts and entries read for the old one are dropped. */
export function setBotKeypair(kp: Keypair): void {
  const c = cache();
  c.keypair = kp;
  c.keypairError = undefined;
  c.accounts = undefined;
  c.entryAt.clear();
}

function bn(raw: bigint): BN {
  return new BN(raw.toString());
}

function slipPercent(): number {
  return settings().slippageBps / 100;
}

function requireSpend(sol: string): bigint {
  const lamports = solToLamports(sol);
  const cap = solToLamports(settings().maxBuySol);
  if (lamports <= 0n) throw new Error("SOL amount must be above 0");
  if (lamports > cap) throw new Error(`SOL amount is above MAX_BUY_SOL (${settings().maxBuySol})`);
  return lamports;
}

function isCashback(e: unknown): boolean {
  return e instanceof Error && e.name === "CashbackCoinNotSupportedError";
}

async function globals(sdk: OnlinePumpSdk): Promise<Globals> {
  const hit = cache().globals;
  if (hit && Date.now() - hit.at < GLOBAL_TTL_MS) return hit;
  const [global, feeConfig] = await Promise.all([sdk.fetchGlobal(), sdk.fetchFeeConfig()]);
  const next = { at: Date.now(), global, feeConfig };
  cache().globals = next;
  return next;
}

async function mintMeta(conn: Connection, mint: PublicKey): Promise<MintMeta> {
  const hit = cache().meta.get(mint.toBase58());
  if (hit) return hit;
  const info = await conn.getAccountInfo(mint);
  if (!info) throw new Error("mint account not found");
  const meta = { tokenProgram: info.owner, decimals: unpackMint(mint, info, info.owner).decimals };
  cache().meta.set(mint.toBase58(), meta);
  return meta;
}

// A copy's curve read started at the signal (curveEarly), handed to that one buy if it is younger than this.
// A slower gate reads fresh at buy time, as before early reads existed.
const EARLY_MS = 300;
// Mint -> the read started early. One per mint; used once, then dropped.
const earlyReads = new EarlyReads<CurveSnap>(EARLY_MS);
// Mint -> the copied buy's curve TradeEvent, beside its early read: the event-built buy's shadow check (Fix B).
const eventCurves = new EarlyReads<CurveEvent>(EARLY_MS);

export type PoolState = Awaited<ReturnType<OnlinePumpAmmSdk["swapSolanaState"]>>;
// Mint -> a PumpSwap copy's pool read started early (poolEarly), on the same terms as the curve's.
const poolEarlyReads = new EarlyReads<PoolState>(EARLY_MS);

/**
 * A PumpSwap copy's pool read, started the moment the logs name the copied wallet's pool, while the copy's
 * checks run.
 */
export function poolEarly(mint: string): void {
  let mintPk: PublicKey;
  let user: PublicKey;
  try {
    mintPk = new PublicKey(mint);
    user = keypair().publicKey;
  } catch {
    return;
  }
  poolEarlyReads.put(mint, ammSdk().swapSolanaState(canonicalPumpPoolPda(mintPk), user));
}

/**
 * Start a copy's fresh curve read the moment the copied buy is seen, while the copy's checks still run, instead
 * of after them (gate and prep ran one after the other: ~50 ms + ~100 ms, the gate up to 1.2 s). Not a cache: the
 * same fresh read, earlier, for the one buy it was started for (curve(..., fresh) takes it once, under EARLY_MS).
 */
export function curveEarly(mint: string, ev?: CurveEvent): void {
  if (ev) eventCurves.put(mint, Promise.resolve(ev));
  let mintPk: PublicKey;
  try {
    mintPk = new PublicKey(mint);
  } catch {
    return;
  }
  // No wallet key (a quote-only setup): nothing to read for; buy() then fails cleanly on its own.
  let user: PublicKey;
  try {
    user = keypair().publicKey;
  } catch {
    return;
  }
  // Not cached: it can land after a buy cleared the cache, and would put a pre-buy curve back in it.
  earlyReads.put(mint, curveRead(mintPk, user, false));
}

/** fresh skips the cache: a buy prices off the curve as it is now, not as it was at prefetch. */
async function curve(mint: PublicKey, user: PublicKey, fresh = false, early = false): Promise<CurveSnap> {
  const hit = cache().curves.get(mint.toBase58());
  if (!fresh && hit && Date.now() - hit.at < CURVE_TTL_MS) return hit;
  // A fresh read already started at the copy's signal (curveEarly): this buy's, once. A failed one reads again.
  // Only for the copy it was started for (early: its buy passes the copied trade's price, which checks the read):
  // a desk Buy or armed watch buying the same coin meanwhile reads fresh, unchecked by that price.
  // early comes only from prepareBuy, always with our own wallet as user (curveEarly reads for that wallet too).
  const started = fresh && early ? earlyReads.take(mint.toBase58()) : undefined;
  if (started) {
    const snap = await started.catch(() => null);
    if (snap) return { ...snap, early: true };
  }
  return curveRead(mint, user);
}

/** One fresh read of a coin's curve and buy state, kept as the latest snapshot. */
export async function curveRead(mint: PublicKey, user: PublicKey, keep = true): Promise<CurveSnap> {
  const sdk = pumpSdk();
  // An unknown mint: read it alongside the curve, guessing Token-2022 (what pump creates now), instead
  // of one round trip after the other. A legacy-token coin reads its state again.
  const known = cache().meta.get(mint.toBase58());
  const guess = known?.tokenProgram ?? TOKEN_2022_PROGRAM_ID;
  const [, { tokenProgram, decimals }, guessed] = await Promise.all([
    globals(sdk),
    // Processed: a mint created in the slot the copy fired on is not visible at confirmed yet.
    known ?? mintMeta(fastConnection(), mint),
    // A failed guess must not fail the quote: the right program reads it again below.
    sdk.fetchBuyState(mint, user, guess).catch((e: unknown) => (e instanceof Error ? e : new Error("buy state failed"))),
  ]);
  // Right guess: use it, error included (reading the same thing again would fail the same way).
  if (tokenProgram.equals(guess) && guessed instanceof Error) throw guessed;
  const state = tokenProgram.equals(guess) ? (guessed as Exclude<typeof guessed, Error>) : await sdk.fetchBuyState(mint, user, tokenProgram);
  const snap: CurveSnap = { at: Date.now(), tokenProgram, decimals, state };
  if (keep) cache().curves.set(mint.toBase58(), snap);
  return snap;
}

function fail(error: string): TradeResult {
  if (/\b429\b/.test(error)) error = `rate limit (429): nothing sent. ${error.replace(/(api[-_]?key=)[^&\s"]+/gi, "$1…").slice(0, 160)}`;
  return { ok: false, live: settings().live, sent: false, error };
}

/** Load the mint, globals and a blockhash into memory so the later click only reads the curve, signs and sends. */
export async function prefetch(mint: string, sol: string): Promise<TradeResult> {
  void blockhash().catch(() => undefined);
  return quoteBuy(mint, sol);
}

async function quoteBuy(mint: string, sol: string): Promise<TradeResult> {
  try {
    const prepared = await prepareBuy(mint, sol);
    if ("ok" in prepared) return prepared;
    if ("graduated" in prepared) return await buyPool(Date.now(), mint, sol, () => undefined, true, undefined, undefined, undefined, prepared.quote);
    if ("elsewhere" in prepared) return await buyOther(Date.now(), mint, sol, () => undefined, true, prepared.quote, prepared.young);
    return {
      ok: true,
      live: settings().live,
      sent: false,
      tokens: prepared.tokens,
      sol,
      venue: "curve",
      note: prepared.cashback ? "cashback coin, v2 quote" : undefined,
    };
  } catch (e) {
    return fail(e instanceof Error ? e.message : "quote failed");
  }
}

/** Told once a sent tx is settled: landed or failed on chain. Not called while it may still land. */
type Later = (landed: boolean) => void;

/** Prefix of an inflight key for a trade signed by another wallet (withSigner); the bot's keys have none. */
const OTHER_KEY = "other:";

/** The bot wallet has a trade or send that may still land (guarded keys; other wallets' keys start with their address). */
export function botTradeInFlight(now = Date.now()): boolean {
  for (const [key, until] of cache().inflight) if (until > now && !key.startsWith(OTHER_KEY)) return true;
  return false;
}

/** One live trade per key at a time, across tabs and retries. */
async function guarded(key: string, start: number, run: (later: Later) => Promise<TradeResult>): Promise<TradeResult> {
  // Another wallet's trade of the same coin is its own: not refused while the bot's may still land.
  // The bot's own wallet under withSigner (the treasury funding a rotation before the first one) keeps the bot's key:
  // botTradeInFlight must see it, and it serializes with the bot's own sends.
  const other = signerHook.getStore();
  const bot = cache().keypair;
  if (other && !(bot && other.publicKey.equals(bot.publicKey))) key = `${OTHER_KEY}${other.publicKey.toBase58()}:${key}`;
  const inflight = cache().inflight;
  const until = inflight.get(key) ?? 0;
  if (until > start) {
    return fail(`last trade of this coin may still land; wait ${Math.ceil((until - start) / 1000)}s or check the wallet`);
  }
  if (!settings().live) return run(() => undefined);
  // Set before any await, so a second click during the RPC reads is refused too.
  inflight.set(key, start + HASH_LIFE_MS);
  let hold = false;
  try {
    const result = await run(() => {
      // Settled either way (landed, or failed on chain): nothing can land later, so free the key.
      inflight.delete(key);
    });
    hold = result.sent && (result.ok || Boolean(result.pending));
    return result;
  } finally {
    if (!hold) inflight.delete(key);
  }
}

/**
 * Hold every wallet's buy of a coin for one group buy (lib/group-buy.ts), under the keys guarded() uses for them, so a
 * second click or a single buy from one of them is refused. All or none; null when one may still land. Call the result
 * once nothing can land any more; otherwise the holds run out with the blockhash.
 */
export function claimGroupBuy(mint: string, owners: string[]): (() => void) | null {
  const inflight = cache().inflight;
  const now = Date.now();
  const keys = owners.map((o) => `${OTHER_KEY}${o}:buy:${mint}`);
  if (keys.some((k) => (inflight.get(k) ?? 0) > now)) return null;
  for (const k of keys) inflight.set(k, now + HASH_LIFE_MS);
  return () => keys.forEach((k) => inflight.delete(k));
}

/** Told when a buy's tx has been accepted by Sender, before it lands (see execute). */
const sentHook = new AsyncLocalStorage<() => void>();
/** Set around an urgent sell (a full auto exit): send() pays the full tip and priority fee. "loss": a losing one, whose
 * Jupiter impact limit may step up (sellJup). */
const urgentHook = new AsyncLocalStorage<boolean | "loss">();
const impactAllow = new AsyncLocalStorage<number>();

/** pump.fun buy fee, about: used to compare our price with the copied wallet's fee-free one. */
export const PUMP_FEE_GUESS = 0.0125;

/** Coins never bought, by hand or by any rule. Selling them still works. More in BLOCK_MINTS (comma list). */
const BLOCKED_MINTS = new Set(["H3BuaoYUvYf7QCehYrwF1CJ2JmUdUMFykinDoExPpump"]);

export const buyBlocked = (mint: string): boolean => BLOCKED_MINTS.has(mint.trim()) || settings().blockMints.includes(mint.trim());

/**
 * onSent fires once the tx is out, before it lands: auto mode frees its buy slot there.
 * maxSolPerToken: a curve buy whose fresh quote pays more per token than this is not sent (copies only). */
export async function buy(mint: string, sol: string, onSent?: () => void, maxSolPerToken?: number, minSolPerToken?: number): Promise<TradeResult> {
  if (buyBlocked(mint)) return fail("this coin is blocked from buying (BLOCK_MINTS / lib/trade.ts): nothing sent");
  // A rotation (lib/rotate.ts) is moving the bot wallet: a desk or bot buy now could land in the wallet being swept.
  // Extra wallets (withSigner) still buy; sells always run, so exits never wait.
  // Also while the daily tick waits for the bot to go flat (engine.rotating): a desk buy then delays it or lands in the old wallet.
  const rot = globalThis as typeof globalThis & { __pfbotRotating?: boolean; __pfbotAuto?: { rotating?: number } };
  if ((rot.__pfbotRotating || rot.__pfbotAuto?.rotating != null) && !signerHook.getStore()) return fail("the bot wallet is rotating: try again in a minute, nothing sent");
  const start = Date.now();
  const run = () => guarded(`buy:${mint}`, start, (later) => buyNow(start, mint, sol, later, maxSolPerToken, minSolPerToken));
  return onSent ? sentHook.run(onSent, run) : run();
}

async function buyNow(start: number, mint: string, sol: string, later: Later, maxSolPerToken?: number, minSolPerToken?: number): Promise<TradeResult> {
  try {
    // A PumpSwap copy whose pool read started at the signal (poolEarly): straight to the pool, no curve read.
    const pool = minSolPerToken != null ? poolEarlyReads.take(mint) : undefined;
    if (pool) return await buyPool(start, mint, sol, later, false, maxSolPerToken, pool, minSolPerToken);
    // The early read only for a copy (it passes minSolPerToken, the copied trade's price that checks it).
    // Above it: current (a sell right behind the wallet, or a small buy that barely moved it), used as is.
    let prepared = await prepareBuy(mint, sol, true, minSolPerToken != null);
    for (let read = 1; ; read++) {
      // Not a curve buy (any more): act on this read, not another.
      if ("ok" in prepared) return prepared;
      if ("graduated" in prepared) return await buyPool(start, mint, sol, later, false, maxSolPerToken, undefined, undefined, prepared.quote);
      if ("elsewhere" in prepared) return await buyOther(start, mint, sol, later, false, prepared.quote, prepared.young, maxSolPerToken);
      if (read > 1 || !(prepared.early && minSolPerToken && prepared.spot && prepared.spot < minSolPerToken)) break;
      prepared = await prepareBuy(mint, sol, true);
    }
    // Same footing as the copied wallet's TradeEvent price (fee-free, full spend): the whole spend's
    // tokens, less pump's fee. ponytail: flat 1.25% fee, not the curve's live fee tier. Pool,
    // Jupiter, multi-hop and bridge copies are capped on their own quotes (buyPool, buyJup, buyHop, buyBridge).
    const ours = Number(sol) / Number(prepared.fullTokens) / (1 + PUMP_FEE_GUESS);
    const far = pastCap(ours, maxSolPerToken);
    if (far) return far;
    if (!settings().live) {
      return {
        ok: true,
        live: false,
        sent: false,
        tokens: prepared.tokens,
        sol,
        venue: "curve",
        note: QUOTE_ONLY,
        solPerToken: ours,
      };
    }
    // sol: the spend for these tokens, so an entry built from it is not the slippage cut too high (cashback v2).
    const result = await execute(start, prepared.ixs, { tokens: prepared.tokens, sol: prepared.spend, venue: "curve" }, slipPercent(), later);
    cache().curves.delete(mint);
    // After the send, and only for the build that went out (not an early one replaced by a fresh read).
    setImmediate(() => prepared.shadow?.());
    return { ...result, solPerToken: ours };
  } catch (e) {
    // Thrown before the request left, or Sender refused it: nothing went out.
    return fail(e instanceof Error ? e.message : "buy failed");
  }
}

/** A copy's quote priced over the copied wallet's cap: refused before sending. Null when under it or uncapped. */
function pastCap(ours: number, maxSolPerToken: number | undefined): TradeResult | null {
  if (!maxSolPerToken || !(ours > maxSolPerToken)) return null;
  return { ...fail(`price ran too far past the copied wallet's (cap ${maxSolPerToken.toPrecision(3)} SOL/token, now ${ours.toPrecision(3)}): not sent`), solPerToken: ours };
}

/**
 * SOL per token from lamports in and raw tokens out, on the copied wallet's footing (6-decimal raw, as copies read it).
 * Not the real decimals on purpose: the cap it is checked against is built from raw amounts the same way (auto.ts
 * calls rawPrice on the copied wallet's lamports and raw tokens for theirEntry), so a 9-decimal token is off by the
 * same factor on both sides and compares right. Change both sides or neither.
 */
export const rawPrice = (lamports: bigint, raw: bigint): number => Number(lamports) / 1e9 / (Number(raw) / 1e6);

/** fullTokens: what the whole spend buys at the curve price now (v2's `tokens` is cut by the slippage). */
/** spend: what it pays for `tokens` at today's price (under `sol` for v2, whose spend is capped for the slippage). */
/** spot: the curve's price at the read, SOL per token (virtual reserves), to compare with the copied trade's. */
type PreparedBuy = { tokens: string; fullTokens: string; spend: string; cashback: boolean; ixs: TransactionInstruction[]; early?: boolean; spot?: number; shadow?: () => void };
/** The curve is complete: the coin trades on its PumpSwap pool now (see buyPool). */
type Graduated = { graduated: true; quote?: PublicKey };
/** Not tradable on a SOL curve (foreign quote, no curve): route it through Jupiter (see buyJup). */
type Elsewhere = {
  elsewhere: true;
  /** The curve's quote coin, when it is a pump curve priced in one. */
  quote?: PublicKey;
  /** A pump-looking mint with no curve yet: probably too new for the RPC. */
  young?: boolean;
};

async function prepareBuy(mint: string, sol: string, fresh = false, early = false): Promise<PreparedBuy | TradeResult | Graduated | Elsewhere> {
  const lamports = requireSpend(sol);
  const user = keypair().publicKey;
  const mintPk = new PublicKey(mint);
  // The copied trade's event, taken with the early read (same EARLY_MS life): the Fix B shadow below.
  const ev = early ? eventCurves.take(mint) : undefined;
  let snap: CurveSnap;
  try {
    snap = await curve(mintPk, user, fresh, early);
  } catch (e) {
    if (e instanceof Error && NO_CURVE.test(e.message)) {
      // A pump coin whose curve the RPC has not caught up on (copy fired at processed on its create):
      // fail and let the next signal retry, rather than ask Jupiter, which has not indexed it either.
      // The suffix can also be another launchpad's vanity address: try Jupiter, but a failure there is
      // reported as "not visible yet" (retried), never as "no route" (which skips the coin).
      if (isPumpMint(mint)) return { elsewhere: true, young: true };
      return { elsewhere: true };
    }
    throw e;
  }
  const built = await buildCurveBuy(snap, mintPk, user, lamports);
  // Fix B shadow: the same buy built from the copied trade's event (no read). Run by buyNow after it sent this one.
  if (snap.early && ev && "ixs" in built) built.shadow = () => void ev.then((got) => shadowEventBuild(mint, mintPk, user, lamports, snap, built, got));
  return built;
}

/** A curve buy's instructions and quote from a curve snapshot: no reads but the cached globals. */
export async function buildCurveBuy(snap: CurveSnap, mintPk: PublicKey, user: PublicKey, lamports: bigint): Promise<PreparedBuy | TradeResult | Graduated | Elsewhere> {
  const { state } = snap;
  // Graduated first: a finished curve's quote field reads as non-SOL, which hid the real reason.
  // Graduated: buy on its PumpSwap pool instead (buyPool), when that pool is priced in SOL.
  if (state.bondingCurve.complete) return { graduated: true, quote: state.quoteMint };
  // Mayhem first: a mayhem coin is never bought, through Jupiter either.
  if (state.bondingCurve.isMayhemMode) return fail("mayhem-mode coin");
  if (!isSolLikeQuoteMint(state.quoteMint)) return { elsewhere: true, quote: state.quoteMint };

  const sdk = pumpSdk();
  const { global, feeConfig } = await globals(sdk);
  const quoteAmount = bn(lamports);
  const slip = slipPercent();
  const cashback = state.bondingCurve.isCashbackCoin;
  const amount = cashback
    ? getBuyTokenAmountFromSolAmount({
        global,
        feeConfig,
        mintSupply: state.bondingCurve.tokenTotalSupply,
        bondingCurve: state.bondingCurve,
        amount: quoteAmount,
        quoteMint: state.quoteMint,
      })
    : getBuyV3TokenAmountFromQuoteAmount({
        global,
        feeConfig,
        mintSupply: state.bondingCurve.tokenTotalSupply,
        bondingCurve: state.bondingCurve,
        amount: quoteAmount,
        curveBaseTokenBalance: state.curveBaseTokenBalance,
      });
  if (amount.isZero()) return fail("quote is zero tokens");

  const shared = {
    bondingCurve: state.bondingCurve,
    mint: mintPk,
    user,
    amount,
    quoteAmount,
    slippage: slip,
    tokenProgram: snap.tokenProgram,
    quoteTokenProgram: state.quoteTokenProgram,
  };
  // v2 buys an exact token amount and lets the spend rise by the slippage on top of quoteAmount
  // (SDK: quote * (1000 + slippage*10) / 1000). Quote it off a smaller spend so the cap holds.
  let bought = amount;
  // What the buy spends at today's price: the whole quote for v3, the smaller capped one for v2.
  let spend = quoteAmount;
  const v2 = () => {
    const capped = quoteAmount.muln(1000).divn(1000 + Math.floor(slip * 10));
    spend = capped;
    bought = getBuyTokenAmountFromSolAmount({
      global,
      feeConfig,
      mintSupply: state.bondingCurve.tokenTotalSupply,
      bondingCurve: state.bondingCurve,
      amount: capped,
      quoteMint: state.quoteMint,
    });
    return PUMP_SDK.buyV2Instructions({
      ...shared,
      amount: bought,
      quoteAmount: capped,
      global,
      bondingCurveAccountInfo: state.bondingCurveAccountInfo,
      associatedUserAccountInfo: state.associatedUserAccountInfo,
    });
  };
  // v3 creates the base token account when associatedUserAccountInfo is null.
  let ixs: TransactionInstruction[];
  if (cashback) {
    ixs = await v2();
  } else {
    try {
      ixs = await PUMP_SDK.buyExactQuoteInV3Instructions({
        ...shared,
        associatedUserAccountInfo: state.associatedUserAccountInfo,
      });
    } catch (e) {
      if (!isCashback(e)) throw e;
      ixs = await v2();
    }
  }
  if (bought.isZero()) return fail("quote is zero tokens");

  const vSol = Number(state.bondingCurve.virtualQuoteReserves.toString()) / 1e9; // SOL-quoted here (isSolLikeQuoteMint above)
  // 6-decimal footing, as rawPrice (the copied price this spot is checked against): not snap.decimals.
  const vTok = Number(state.bondingCurve.virtualTokenReserves.toString()) / 1e6;
  const spot = vSol > 0 && vTok > 0 ? vSol / vTok : undefined;
  return { tokens: formatUnits(BigInt(bought.toString()), snap.decimals), fullTokens: formatUnits(BigInt(amount.toString()), snap.decimals), spend: formatUnits(BigInt(spend.toString()), 9), cashback, ixs, ...(snap.early ? { early: true } : {}), ...(spot ? { spot } : {}) };
}

/** slippageBps overrides SLIPPAGE_BPS; auto exit passes EXIT_SLIPPAGE_BPS. */
/**
 * fraction < 1 sells that share (a copied wallet's partial sell); 1 sells it all. maxTokens caps what
 * is sold at the bot's own tokens, so a balance you also bought into by hand keeps your part.
 */
/** urgent: a full auto exit, which pays the full tip and priority fee whatever the trade's value ("loss": a losing one). */
export async function sell(mint: string, slippageBps?: number, fraction = 1, maxTokens?: number, trim = fraction < 1, urgent: boolean | "loss" = false): Promise<TradeResult> {
  const start = Date.now();
  const slip = (slippageBps ?? settings().slippageBps) / 100;
  const result = await sellOnce(start, mint, slip, fraction, maxTokens, trim, urgent);
  // Sold, by any route: a later position in the coin starts its exit impact limit from the first step again.
  if (result.ok && result.sent && !result.pending) cache().exitImpactStep.delete(mint);
  void logSellFill(mint, result);
  return result;
}

/**
 * A landed sell (desk, leftover, trim or auto exit): its quote against what the pool paid, a "sellFill" row in
 * data/auto.jsonl so sell slippage can be measured. Runs after the sell returned, so it adds nothing to it.
 * slipPct > 0: got less than quoted. ponytail: a pending sell that lands later is not measured.
 */
async function logSellFill(mint: string, result: TradeResult): Promise<void> {
  const quoteSol = Number(result.sol);
  if (!result.ok || !result.sent || result.pending || !result.signature || !(quoteSol > 0)) return;
  try {
    // A node a slot behind the confirm answers null: try again, as sellRest does.
    let tx = null;
    for (let i = 0; i < 3 && !tx?.meta; i++) {
      if (i > 0) await sleep(1500);
      tx = await rpcConnection().getParsedTransaction(result.signature, { maxSupportedTransactionVersion: 1, commitment: "confirmed" }).catch(() => null);
    }
    if (!tx?.meta) return;
    const fill = sellFill(txView(tx.transaction.message, tx.meta), keypair().publicKey.toBase58(), mint, tx.meta.fee, result.tipLamports ?? 0);
    if (!fill) return;
    const gotSol = fill.lamports / 1e9;
    const row = { kind: "sellFill", at: Date.now(), mint, signature: result.signature, venue: result.venue, tokens: fill.tokens, quoteSol, gotSol, slipPct: Number(((1 - gotSol / quoteSol) * 100).toFixed(2)), day: new Date().toISOString().slice(0, 10) };
    await appendFile("data/auto.jsonl", JSON.stringify(row) + "\n");
  } catch {
    // unmeasured: the sell itself is booked either way
  }
}

/**
 * Runs a desk sale (and its leftover sale) the user confirmed at a quoted Jupiter price impact: allowed up to
 * maxImpactPct (held to SELL_CONFIRMED_MAX_IMPACT_PCT); every other route and guard is unchanged.
 */
export function withConfirmedImpact<T>(maxImpactPct: number, run: () => Promise<T>): Promise<T> {
  return impactAllow.run(Math.min(SELL_CONFIRMED_MAX_IMPACT_PCT, Math.max(settings().sellMaxImpactPct, maxImpactPct)), run);
}

function sellOnce(start: number, mint: string, slip: number, fraction: number, maxTokens: number | undefined, trim: boolean, urgent: boolean | "loss"): Promise<TradeResult> {
  // A trim has its own key: one still landing must not block the full exit that may follow it. If both land,
  // the later one is sized from the balance it read and fails on chain at worst; the next check resells.
  return urgentHook.run(urgent, () => guarded(`${trim ? "trim" : "sell"}:${mint}`, start, (later) => sellNow(start, mint, slip, later, fraction, maxTokens)));
}

/**
 * After a desk Sell all landed: sell what the wallet still held right after it, once (null: nothing left or
 * not readable). The desk calls it after answering: waiting for it made the click slow.
 */
export async function sellRest(mint: string, signature: string): Promise<TradeResult | null> {
  // A node a slot behind the confirm answers null: try again (after the desk's answer, so no click waits).
  let left: Awaited<ReturnType<typeof leftAfterSell>> = null;
  for (let i = 0; i < 3 && !left; i++) {
    if (i > 0) await sleep(1500);
    left = await leftAfterSell(mint, signature).catch(() => null);
  }
  if (!left) console.warn(`sellRest ${mint}: sell tx ${signature} not readable, leftover not checked`);
  if (!left || left.raw <= 0n) return null;
  // Capped at what is left: a lagging read of the pre-sell balance must not size a sell we cannot fill.
  return sell(mint, undefined, 1, Number(formatUnits(left.raw, left.decimals)));
}

/** Tokens (UI amount) the wallet held right after a sell tx, or null if the tx is not readable yet. */
export async function heldAfterSell(mint: string, signature: string): Promise<number | null> {
  const left = await leftAfterSell(mint, signature);
  return left ? Number(formatUnits(left.raw, left.decimals)) : null;
}

/**
 * Raw tokens the wallet held right after the sell tx, from that tx's own post balances: a balance read
 * can lag the sell and see the tokens it already sold. null = tx not readable yet (no second sell).
 */
async function leftAfterSell(mint: string, signature: string): Promise<{ raw: bigint; decimals: number } | null> {
  // Version 1: multi-hop and bridge sells go out as v1 txs, and a version-0 request refuses those.
  const tx = await confirmConnection().getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 1 });
  if (!tx?.meta) return null;
  const owner = keypair().publicKey.toBase58();
  const post = tx.meta.postTokenBalances?.find((b) => b.mint === mint && b.owner === owner);
  // No post entry: the account was closed or emptied by the sell.
  return post ? { raw: BigInt(post.uiTokenAmount.amount), decimals: post.uiTokenAmount.decimals } : { raw: 0n, decimals: 0 };
}

async function sellNow(start: number, mint: string, slip: number, later: Later, fraction = 1, maxTokens?: number): Promise<TradeResult> {
  try {
    const user = keypair().publicKey;
    const mintPk = new PublicKey(mint);
    const conn = fastConnection();
    const { tokenProgram, decimals } = await mintMeta(conn, mintPk);
    const ata = getAssociatedTokenAddressSync(mintPk, user, false, tokenProgram);
    const online = pumpSdk();
    // One round trip: balance, curve and globals together.
    const [account, sellState, { global, feeConfig }] = await Promise.all([
      getAccount(conn, ata, "processed", tokenProgram).catch((e: unknown) => {
        if (e instanceof TokenAccountNotFoundError) return null;
        throw e;
      }),
      online.fetchSellState(mintPk, user, tokenProgram).catch((e: unknown) => (e instanceof Error ? e : new Error("sell state failed"))),
      globals(online),
    ]);
    if (!account || account.amount <= 0n) return fail("wallet holds none of this coin");
    const raw = sellRaw(account.amount, decimals, fraction, maxTokens);
    if (raw == null) return fail("the bot holds none of this coin");
    if (raw <= 0n) return fail("nothing to sell at this fraction");
    const amount = bn(raw);
    const tokens = formatUnits(raw, decimals);
    if (sellState instanceof Error) {
      // No curve (or an empty one, like PUMP's): only Jupiter can sell it.
      if (NO_CURVE.test(sellState.message)) return await sellJup(start, later, slip, mintPk, user, raw, tokens);
      // A graduated coin can fail inside the SDK's curve quote lookup: try its PumpSwap pool before
      // giving up. Not Jupiter here: the error may be a passing RPC failure on a live curve coin.
      const pooled = await sellPool(start, later, slip, mintPk, user, amount, tokens, false).catch(() => null);
      if (pooled && (pooled.ok || pooled.sent)) return pooled;
      throw sellState;
    }
    // Graduated first, as in prepareBuy: a finished curve's quote field reads as non-SOL.
    if (sellState.bondingCurve.complete) return await sellPool(start, later, slip, mintPk, user, amount, tokens, true, sellState.quoteMint);
    if (!isSolLikeQuoteMint(sellState.quoteMint)) return await sellOther(start, later, slip, mintPk, user, raw, tokens, sellState.quoteMint);

    const quoteAmount = getSellSolAmountFromTokenAmount({
      global,
      feeConfig,
      mintSupply: sellState.bondingCurve.tokenTotalSupply,
      bondingCurve: sellState.bondingCurve,
      amount,
    });
    if (quoteAmount.isZero()) return fail("quote is zero SOL");
    const shared = {
      bondingCurve: sellState.bondingCurve,
      mint: mintPk,
      user,
      amount,
      quoteAmount,
      slippage: slip,
      tokenProgram,
      quoteTokenProgram: sellState.quoteTokenProgram,
    };
    let ixs: TransactionInstruction[];
    try {
      ixs = sellState.bondingCurve.isCashbackCoin
        ? await PUMP_SDK.sellV2Instructions({
            ...shared,
            global,
            bondingCurveAccountInfo: sellState.bondingCurveAccountInfo,
          })
        : await PUMP_SDK.sellV3Instructions(shared);
    } catch (e) {
      if (!isCashback(e)) throw e;
      ixs = await PUMP_SDK.sellV2Instructions({
        ...shared,
        global,
        bondingCurveAccountInfo: sellState.bondingCurveAccountInfo,
      });
    }
    const sol = formatUnits(BigInt(quoteAmount.toString()), 9);
    if (!settings().live) {
      return { ok: true, live: false, sent: false, tokens, sol, venue: "curve", note: QUOTE_ONLY };
    }
    return await execute(start, ixs, { tokens, sol, venue: "curve" }, slip, later);
  } catch (e) {
    return fail(e instanceof Error ? e.message : "sell failed");
  }
}

/**
 * Buy a graduated coin on its canonical PumpSwap pool, spending `sol`. Only SOL-priced pools: a pool
 * priced in another token (PUMP, ...), or no pool yet, goes to Jupiter (buyJup). quoteOnly returns the quote and sends nothing.
 */
/** quoteMint: the finished curve's quote coin (prepareBuy), for a coin that graduated into a pool priced in it. */
async function buyPool(start: number, mint: string, sol: string, later: Later, quoteOnly = false, maxSolPerToken?: number, early?: Promise<PoolState>, minSolPerToken?: number, quoteMint?: PublicKey): Promise<TradeResult> {
  const lamports = requireSpend(sol);
  const user = keypair().publicKey;
  const mintPk = new PublicKey(mint);
  const read = () => ammSdk().swapSolanaState(canonicalPumpPoolPda(mintPk), user);
  let state;
  try {
    // A failed early read (other than no pool) reads again, as a buy without one would have.
    state = early ? await early.catch((e) => (e instanceof Error && NO_POOL.test(e.message) ? Promise.reject(e) : read())) : await read();
    // Its fill (the event's quote in) includes the pool's fees: taken off, or a small buy in a deep pool
    // (moves it under the fee) would always read twice. Raw pump amounts, the footing theirEntry uses.
    const spot = (st: PoolState) => rawPrice(BigInt(st.poolQuoteAmount.toString()), BigInt(st.poolBaseAmount.toString()));
    if (early && minSolPerToken && spot(state) < minSolPerToken / (1 + PUMP_FEE_GUESS)) state = await read();
  } catch (e) {
    // No pool at the SOL address: a coin priced in another token (its pool sits at another address). Route by that
    // token's chain (the curve's quote: from prepareBuy, else one read); else, or with no curve at all, Jupiter.
    if (e instanceof Error && NO_POOL.test(e.message)) {
      const q = quoteMint ?? (await quoteOf(mintPk).catch(() => null));
      if (q && !isSolLikeQuoteMint(q)) return await buyOther(start, mint, sol, later, quoteOnly, q, false, maxSolPerToken);
      return await buyJup(start, mint, sol, later, quoteOnly, maxSolPerToken);
    }
    throw e;
  }
  // Mayhem first: a mayhem coin is never bought, through Jupiter either.
  if (state.pool.isMayhemMode) return fail("mayhem-mode pool");
  if (!isSolLikeQuoteMint(state.pool.quoteMint)) return await buyOther(start, mint, sol, later, quoteOnly, state.pool.quoteMint, false, maxSolPerToken);
  const slip = slipPercent();
  const { quote, quoted } = quotePoolBuy(state, lamports, slip);
  if (quoted.base.isZero()) return fail("quote is zero tokens");
  // Fee-free, as the copied wallet's TradeEvent price is: the pool's LP, protocol and creator fees (up to ~1.25%)
  // would otherwise refuse a copy at the same market price under a tight COPY_MAX_GAP_PCT.
  const far = pastCap(rawPrice(BigInt(quoted.internalQuoteWithoutFees.toString()), BigInt(quoted.base.toString())), maxSolPerToken);
  if (far) return far;
  const tokens = formatUnits(BigInt(quoted.base.toString()), state.baseMintAccount.decimals);
  // What the pool takes for those tokens: the quote, not the full spend (the rest is slippage room).
  const spend = formatUnits(BigInt(quote.toString()), 9);
  if (quoteOnly || !settings().live) {
    return { ok: true, live: settings().live, sent: false, tokens, sol: spend, venue: "pool", note: quoteOnly ? "graduated: PumpSwap quote" : QUOTE_ONLY };
  }
  // v2 where the pool supports it (the SDK falls back to v1 otherwise, e.g. cashback pools).
  const ixs = await poolBuyIxs(state, quote, slip);
  return await execute(start, ixs, { tokens, sol: spend, venue: "pool" }, slip, later);
}

/** A pool buy's quote from a pool snapshot, no reads. `quote`: the SOL it plans to spend, under `lamports`. */
export function quotePoolBuy(state: PoolState, lamports: bigint, slip: number) {
  // The SDK lets the spend rise to quote * (1 + slippage); quote off a smaller amount so the most it
  // can take stays within MAX_BUY_SOL.
  const quote = bn(lamports).muln(1_000_000).divn(Math.round(1_000_000 * (1 + slip / 100)));
  const quoted = buyQuoteInput({
    quote,
    slippage: slip,
    baseReserve: state.poolBaseAmount,
    quoteReserve: state.poolQuoteAmount,
    virtualQuoteReserves: state.pool.virtualQuoteReserves,
    globalConfig: state.globalConfig,
    baseMintAccount: state.baseMintAccount,
    baseMint: state.baseMint,
    coinCreator: state.pool.coinCreator,
    creator: state.pool.creator,
    feeConfig: state.feeConfig,
    quoteMint: state.pool.quoteMint,
    isMayhemMode: state.pool.isMayhemMode,
    creatorFeeBps: state.pool.creatorFeeBps,
  });
  return { quote, quoted };
}

export const poolBuyIxs = (state: PoolState, quote: BN, slip: number) => new PumpAmmSdk().buyQuoteInput(state, quote, slip, { v2: true });

/** One fresh read of a coin's PumpSwap pool for a buyer (group buys). */
export const poolRead = (mint: PublicKey, user: PublicKey): Promise<PoolState> => ammSdk().swapSolanaState(canonicalPumpPoolPda(mint), user);

/** jup: false when the curve read itself failed, so a passing RPC error never reroutes a curve coin. */
/** quote: the finished curve's quote coin, for a coin that graduated into a pool priced in it. */
async function sellPool(start: number, later: Later, slip: number, mint: PublicKey, user: PublicKey, amount: BN, tokens: string, jup = true, quote?: PublicKey): Promise<TradeResult> {
  const pool = canonicalPumpPoolPda(mint);
  let state;
  try {
    state = await ammSdk().swapSolanaState(pool, user);
  } catch (e) {
    if (!(e instanceof Error && NO_POOL.test(e.message))) throw e;
    // Jupiter's route through that pool failed on chain (6024): sellOther routes by the quote chain, Jupiter
    // last.
    if (quote && !isSolLikeQuoteMint(quote)) return await sellOther(start, later, slip, mint, user, BigInt(amount.toString()), tokens, quote);
    if (!jup) return fail("curve is complete and the PumpSwap pool is not open yet");
    return await sellJup(start, later, slip, mint, user, BigInt(amount.toString()), tokens);
  }
  if (!isSolLikeQuoteMint(state.pool.quoteMint)) {
    return await sellOther(start, later, slip, mint, user, BigInt(amount.toString()), tokens, state.pool.quoteMint);
  }
  const quoted = sellBaseInput({
    base: amount,
    slippage: slip,
    baseReserve: state.poolBaseAmount,
    quoteReserve: state.poolQuoteAmount,
    virtualQuoteReserves: state.pool.virtualQuoteReserves,
    feeBucketsTotal: state.pool.protocolFees.add(state.pool.creatorFees),
    globalConfig: state.globalConfig,
    baseMintAccount: state.baseMintAccount,
    baseMint: state.baseMint,
    coinCreator: state.pool.coinCreator,
    creator: state.pool.creator,
    feeConfig: state.feeConfig,
    quoteMint: state.pool.quoteMint,
    isMayhemMode: state.pool.isMayhemMode,
    creatorFeeBps: state.pool.creatorFeeBps,
  });
  const sol = formatUnits(BigInt(quoted.uiQuote.toString()), 9);
  if (!settings().live) {
    return { ok: true, live: false, sent: false, tokens, sol, venue: "pool", note: QUOTE_ONLY };
  }
  // Cashback pools do not take sell_v2; the SDK router uses the same check.
  const amm = new PumpAmmSdk();
  const ixs = supportsTradeV2(state.pool)
    ? await amm.sellV2Instructions(state, amount, quoted.minQuote)
    : await amm.sellInstructions(state, amount, quoted.minQuote);
  return await execute(start, ixs, { tokens, sol, venue: "pool" }, slip, later);
}

// pump multi_hop_swap: the SDK asks ~200k CU per hop.
const HOP_CU_PER_HOP = 220_000;
// Quote coins followed above a coin's own: coin -> Q1 -> Q2 -> Q3 at most.
const MAX_QUOTE_DEPTH = 3;
// Jupiter's leg in a v1 bridge tx: every account is named in the tx (no lookup tables), so a slim route.
const BRIDGE_JUP_ACCOUNTS = 32;

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A pump coin's quote coin, or null when it has no pump curve (a plain token: the end of a chain). Never changes: kept. */
async function quoteOf(mint: PublicKey): Promise<PublicKey | null> {
  const key = mint.toBase58();
  const known = cache().quotes.get(key);
  if (known !== undefined) return known;
  let quote: PublicKey | null;
  try {
    const { tokenProgram } = await mintMeta(fastConnection(), mint);
    quote = (await pumpSdk().fetchBuyState(mint, keypair().publicKey, tokenProgram)).quoteMint;
  } catch (e) {
    // Only "no curve" is a fact about the coin; an RPC error is not kept.
    if (!(e instanceof Error && NO_CURVE.test(e.message))) throw e;
    quote = null;
  }
  cache().quotes.set(key, quote);
  return quote;
}

/**
 * The quote coins above a coin, top first, ending in its own quote: [root, ..., quote]. sol: the root is priced in SOL,
 * so pump hops go all the way (INU on 8pjfN5 on SOL). Else the root is a plain token (CEQnej, WXMR, 3NZ9JM): Jupiter
 * to or from it, pump hops for the rest. Reads are kept per coin, so a chain is read once.
 */
async function quoteChain(quote: PublicKey): Promise<{ chain: PublicKey[]; sol: boolean }> {
  const chain = [quote];
  for (let depth = 0; depth < MAX_QUOTE_DEPTH; depth++) {
    const up = await quoteOf(chain[0]!);
    if (!up) return { chain, sol: false };
    if (isSolLikeQuoteMint(up)) return { chain, sol: true };
    chain.unshift(up);
  }
  throw new Error(`quote chain deeper than ${MAX_QUOTE_DEPTH} coins`);
}

/** Instructions for a v1 tx: no ComputeBudget ones (Jupiter adds them), as v1 carries the budget in the message. */
const v1Ixs = (ixs: TransactionInstruction[]) => ixs.filter((ix) => !ix.programId.equals(ComputeBudgetProgram.programId));

/**
 * These instructions simulated from our wallet as one unsigned v1 tx (no tip, no priority fee): the listed
 * accounts as they would be after it (null: closed or never made). Throws with the program's error. One RPC
 * call.
 */
async function simulateV1(ixs: TransactionInstruction[], cuLimit: number, accounts: PublicKey[]): Promise<({ lamports: number; data: Buffer } | null)[]> {
  const conn = fastConnection();
  const message = compileV1(keypair().publicKey, (await blockhash()).blockhash, v1Ixs(ixs), { computeUnitLimit: cuLimit, priorityFeeLamports: 0 });
  const raw = Buffer.concat([Buffer.from(message), Buffer.alloc(64)]).toString("base64");
  const res = await fetch(conn.rpcEndpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal: AbortSignal.timeout(8_000),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "simulateTransaction", params: [raw, { encoding: "base64", commitment: "processed", sigVerify: false, replaceRecentBlockhash: true, accounts: { encoding: "base64", addresses: accounts.map((a) => a.toBase58()) } }] }),
  });
  noteRpc("trade", res.status === 429);
  const body = (await res.json()) as { error?: { message?: string }; result?: { value: { err: unknown; logs?: string[]; accounts?: ({ lamports: number; data: [string, string] } | null)[] } } };
  if (body.error || !body.result) throw new Error(`route simulation refused: ${body.error?.message ?? `HTTP ${res.status}`}`);
  const v = body.result.value;
  if (v.err) {
    const why = (v.logs ?? []).find((l) => /Error Message|failed:|insufficient/i.test(l)) ?? "";
    throw new Error(`route simulation failed: ${JSON.stringify(v.err)}${why ? ` (${why.replace(/^Program log: /, "").slice(0, 120)})` : ""}`);
  }
  return (v.accounts ?? []).map((a) => (a ? { lamports: a.lamports, data: Buffer.from(a.data[0], "base64") } : null));
}

const tokenAmount = (acc: { data: Buffer } | null) => (acc ? AccountLayout.decode(acc.data).amount : 0n);

/** What a token account (or, for SOL, our wallet) gains from these instructions, by v1 simulation. */
async function simulatedGain(ixs: TransactionInstruction[], cuLimit: number, outMint: PublicKey): Promise<bigint> {
  const conn = fastConnection();
  const user = keypair().publicKey;
  if (isSolLikeQuoteMint(outMint)) {
    // Ends in SOL (unwrapped): our lamports after, less before, plus the 5000 base fee the simulation charged.
    const [before, [after]] = await Promise.all([conn.getBalance(user, "processed"), simulateV1(ixs, cuLimit, [user])]);
    return BigInt((after?.lamports ?? 0) - before + 5_000);
  }
  const { tokenProgram } = await mintMeta(conn, outMint);
  const ata = getAssociatedTokenAddressSync(outMint, user, false, tokenProgram);
  const [held, [after]] = await Promise.all([getAccount(conn, ata, "processed", tokenProgram).catch(() => null), simulateV1(ixs, cuLimit, [ata])]);
  return tokenAmount(after) - (held?.amount ?? 0n);
}

/**
 * A pump-native multi_hop_swap along `path` (SOL first on a buy, last on a sell): its amount out (simulated as the
 * v1 tx it goes out in, so any depth works without a lookup table), the slippage minimum and the instructions.
 */
async function hopRoute(path: PublicKey[], side: "buy" | "sell", amountIn: bigint, slipBps: number) {
  const user = keypair().publicKey;
  const hops = await pumpSdk().resolveMultiHopRoute(path, side);
  const cuLimit = HOP_CU_PER_HOP * hops.length + 100_000;
  const build = (minOut: bigint) => PUMP_SDK.multiHopSwapInstructions({ user, hops, side, amountIn: bn(amountIn), minAmountOut: bn(minOut) });
  const out = await simulatedGain(await build(1n), cuLimit, path[path.length - 1]!);
  if (out <= 0n) throw new Error("multi-hop quote is zero");
  const minOut = (out * BigInt(10_000 - slipBps)) / 10_000n;
  return { out, minOut, ixs: await build(minOut), cuLimit, hops: hops.length };
}

const bridgeCu = (hops: number) => Math.min(1_400_000, HOP_CU_PER_HOP * hops + 100_000 + JUP_CU_LIMIT);

// A move past the margin before it lands fails the whole tx (nothing sold, retried); what the margin leaves
// is swept to SOL right after (sweepBridgeDust).
const BRIDGE_JUP_MARGIN_BPS = 200;

/**
 * A coin whose quote chain ends in a plain token pump cannot reach from SOL (MONEKO on CRIME on WXMR, LTC three pump
 * coins deep on 3NZ9JM): the pump hops down to that token, then the token to SOL through Jupiter, in one v1 tx.
 */
async function sellBridge(start: number, later: Later, slip: number, mint: PublicKey, raw: bigint, tokens: string, chain: PublicKey[]): Promise<TradeResult> {
  const slipBps = Math.round(slip * 100);
  const root = chain[0]!;
  const leg = await hopRoute([mint, ...[...chain].reverse()], "sell", raw, slipBps);
  // Never below the hops' own minimum (a margin wider than the slippage would leave less than they guarantee).
  const margined = (leg.out * BigInt(10_000 - Math.min(BRIDGE_JUP_MARGIN_BPS, slipBps))) / 10_000n;
  const jupIn = margined > leg.minOut ? margined : leg.minOut;
  const jup = await jupBuild(root.toBase58(), SOL_MINT, jupIn, keypair().publicKey.toBase58(), slipBps, BRIDGE_JUP_ACCOUNTS);
  const sol = formatUnits(jup.outAmount, 9);
  if (!settings().live) return { ok: true, live: false, sent: false, tokens, sol, venue: "hop", note: QUOTE_ONLY };
  const result = await execute(start, [...leg.ixs, ...jup.ixs], { tokens, sol, venue: "hop" }, slip, later, { cuLimit: bridgeCu(leg.hops), v1: true });
  if (result.ok && result.sent && !result.pending) void sweepBridgeDust(root, leg.out - jupIn).catch((err) => console.error("bridge dust sweep failed:", err instanceof Error ? err.message : err));
  return result;
}

/**
 * After a bridge sell landed: the root token its hops delivered past what Jupiter spent, sold to SOL (Jupiter, the usual
 * impact limit). Never more than about that leftover, so root tokens held for other reasons stay put.
 */
async function sweepBridgeDust(root: PublicKey, expectedLeft: bigint): Promise<void> {
  if (expectedLeft <= 0n) return;
  await sleep(2_000);
  const conn = fastConnection();
  const user = keypair().publicKey;
  const { tokenProgram, decimals } = await mintMeta(conn, root);
  const held = (await getAccount(conn, getAssociatedTokenAddressSync(root, user, false, tokenProgram), "confirmed", tokenProgram).catch(() => null))?.amount ?? 0n;
  // Up to twice the expected leftover (the hops can beat their simulation), never the whole balance of a held token.
  const left = held < expectedLeft * 2n ? held : expectedLeft * 2n;
  if (left <= 0n) return;
  const r = await sell(root.toBase58(), undefined, 1, Number(formatUnits(left, decimals)));
  console.log(`bridge dust ${formatUnits(left, decimals)} of ${root.toBase58().slice(0, 6)}: ${r.ok && r.sent ? `sold for ${r.sol ?? "?"} SOL` : `not sold: ${r.error ?? "?"}`}`);
}

/**
 * Priced by simulating the whole tx from our wallet. The coin spends only Jupiter's guaranteed minimum; the
 * slippage margin, if any, is root-token dust, swept to SOL after the buy lands.
 */
async function buyBridge(start: number, mint: string, chain: PublicKey[], sol: string, later: Later, quoteOnly: boolean, maxSolPerToken?: number): Promise<TradeResult> {
  const lamports = requireSpend(sol);
  const slipBps = settings().slippageBps;
  const mintPk = new PublicKey(mint);
  const user = keypair().publicKey;
  const root = chain[0]!;
  const [hops, meta, jup] = await Promise.all([
    pumpSdk().resolveMultiHopRoute([...chain, mintPk], "buy"),
    mintMeta(fastConnection(), mintPk),
    jupBuild(SOL_MINT, root.toBase58(), lamports, user.toBase58(), slipBps, BRIDGE_JUP_ACCOUNTS),
  ]);
  const cuLimit = bridgeCu(hops.length);
  const legs = (minOut: bigint) => PUMP_SDK.multiHopSwapInstructions({ user, hops, side: "buy", amountIn: bn(jup.minOut), minAmountOut: bn(minOut) });
  const out = await simulatedGain([...jup.ixs, ...(await legs(1n))], cuLimit, mintPk);
  if (out <= 0n) throw new Error("bridge quote is zero tokens");
  // Priced at Jupiter's expected fill (the simulation spent its minimum), else the slippage margin would read as a
  // price that far above the copied wallet's and refuse every bridged copy.
  const expected = jup.minOut > 0n ? (out * jup.outAmount) / jup.minOut : out;
  const far = pastCap(rawPrice(lamports, expected) / (1 + PUMP_FEE_GUESS), maxSolPerToken);
  if (far) return far;
  const tokens = formatUnits(out, meta.decimals);
  const via = `Jupiter to ${root.toBase58().slice(0, 6)}, then ${hops.length} pump hop${hops.length > 1 ? "s" : ""}`;
  if (quoteOnly || !settings().live) {
    return { ok: true, live: settings().live, sent: false, tokens, sol, venue: "hop", note: quoteOnly ? `${via}: quote` : QUOTE_ONLY };
  }
  const ixs = [...jup.ixs, ...(await legs((out * BigInt(10_000 - slipBps)) / 10_000n))];
  const result = await execute(start, ixs, { tokens, sol, venue: "hop" }, slipBps / 100, later, { cuLimit, v1: true });
  if (result.ok && result.sent && !result.pending) void sweepBridgeDust(root, jup.outAmount - jup.minOut).catch((err) => console.error("bridge dust sweep failed:", err instanceof Error ? err.message : err));
  return result;
}

/** Pump hops all the way from SOL: path is [SOL, ...quote chain, coin]. One v1 tx. */
async function buyHop(start: number, mint: string, path: PublicKey[], sol: string, later: Later, quoteOnly: boolean, maxSolPerToken?: number): Promise<TradeResult> {
  const lamports = requireSpend(sol);
  const mintPk = new PublicKey(mint);
  const [route, meta] = await Promise.all([hopRoute(path, "buy", lamports, settings().slippageBps), mintMeta(fastConnection(), mintPk)]);
  const far = pastCap(rawPrice(lamports, route.out) / (1 + PUMP_FEE_GUESS), maxSolPerToken);
  if (far) return far;
  const tokens = formatUnits(route.out, meta.decimals);
  if (quoteOnly || !settings().live) {
    return { ok: true, live: settings().live, sent: false, tokens, sol, venue: "hop", note: quoteOnly ? `pump multi-hop via ${path.length - 2} coin${path.length > 3 ? "s" : ""}: quote` : QUOTE_ONLY };
  }
  return await execute(start, route.ixs, { tokens, sol, venue: "hop" }, settings().slippageBps / 100, later, { cuLimit: route.cuLimit, v1: true });
}

/** Pump hops all the way to SOL: path is [coin, ...quote chain reversed, SOL]. One v1 tx. */
async function sellHop(start: number, later: Later, slip: number, raw: bigint, tokens: string, path: PublicKey[]): Promise<TradeResult> {
  const route = await hopRoute(path, "sell", raw, Math.round(slip * 100));
  const sol = formatUnits(route.out, 9);
  if (!settings().live) return { ok: true, live: false, sent: false, tokens, sol, venue: "hop", note: QUOTE_ONLY };
  return await execute(start, route.ixs, { tokens, sol, venue: "hop" }, slip, later, { cuLimit: route.cuLimit, v1: true });
}

/**
 * Both routes failed. "no Jupiter route" (which makes callers stop trying the coin) only when both answers are final:
 * pump found no curve or pool, or Jupiter none, for the first route, and Jupiter has no route to the coin. Anything
 * else (a 429, a failed simulation) may pass, so it is reported without that phrase and retried.
 */
function noRoute(firstErr: unknown, jupErr: unknown, first: string): Error {
  const a = errText(firstErr);
  const jup = errText(jupErr);
  const final = /No tradable curve or canonical pool|mayhem|^no Jupiter route/i.test(a) && /^no Jupiter route/.test(jup);
  return new Error(final ? `${jup} (${first}: ${a})` : `nothing sent: ${first} failed (${a}); Jupiter: ${jup.replace("no Jupiter route", "none")}`);
}

/** A Jupiter refusal (price impact, a cap) after the first route failed: one note naming both, so the log shows why. */
function bothRefused(result: TradeResult, firstErr: unknown, first: string): TradeResult {
  return result.ok || result.sent ? result : { ...result, error: `${first} failed (${errText(firstErr)}); Jupiter: ${result.error ?? "refused"}` };
}

const chainName = (chain: PublicKey[]) => chain.map((q) => q.toBase58().slice(0, 6)).join(" > ");

/**
 * A coin priced in another coin: its quote chain decides. Priced in SOL at the top: pump multi-hop all the way (one
 * program, no extra fee), then Jupiter. Else the bridge (Jupiter to the root token, pump from there) first, then
 * Jupiter straight to the coin, whose route through a token-quoted pump pool failed on chain (6024, BOYCOTT).
 */
async function buyOther(start: number, mint: string, sol: string, later: Later, quoteOnly: boolean, quote?: PublicKey, young = false, maxSolPerToken?: number): Promise<TradeResult> {
  if (young) {
    try {
      return await buyJup(start, mint, sol, later, quoteOnly, maxSolPerToken);
    } catch {
      return fail("this pump coin's curve is not visible on the RPC yet; nothing sent");
    }
  }
  if (!quote) return await buyJup(start, mint, sol, later, quoteOnly, maxSolPerToken);
  // The chain read inside the try: an RPC error or a too-deep chain falls back to Jupiter like a failed route.
  let first = `route via ${quote.toBase58().slice(0, 6)}`;
  try {
    const { chain, sol: fromSol } = await quoteChain(quote);
    first = `${fromSol ? "pump multi-hop" : "bridge"} via ${chainName(chain)}`;
    return fromSol
      ? await buyHop(start, mint, [NATIVE_MINT, ...chain, new PublicKey(mint)], sol, later, quoteOnly, maxSolPerToken)
      : await buyBridge(start, mint, chain, sol, later, quoteOnly, maxSolPerToken);
  } catch (firstErr) {
    try {
      return bothRefused(await buyJup(start, mint, sol, later, quoteOnly, maxSolPerToken), firstErr, first);
    } catch (jupErr) {
      throw noRoute(firstErr, jupErr, first);
    }
  }
}

/** The sell side of buyOther: pump hops down to SOL, or the bridge, then Jupiter (refused past SELL_MAX_IMPACT_PCT). */
async function sellOther(start: number, later: Later, slip: number, mint: PublicKey, user: PublicKey, raw: bigint, tokens: string, quote: PublicKey): Promise<TradeResult> {
  let first = `route via ${quote.toBase58().slice(0, 6)}`;
  try {
    const { chain, sol: toSol } = await quoteChain(quote);
    first = `${toSol ? "pump multi-hop" : "bridge"} via ${chainName(chain)}`;
    return toSol ? await sellHop(start, later, slip, raw, tokens, [mint, ...[...chain].reverse(), NATIVE_MINT]) : await sellBridge(start, later, slip, mint, raw, tokens, chain);
  } catch (firstErr) {
    try {
      return bothRefused(await sellJup(start, later, slip, mint, user, raw, tokens), firstErr, first);
    } catch (jupErr) {
      throw noRoute(firstErr, jupErr, first);
    }
  }
}

/** Buy through Jupiter: SOL in, exact `sol` spent. Refuses thin or long routes. */
async function buyJup(start: number, mint: string, sol: string, later: Later, quoteOnly = false, maxSolPerToken?: number): Promise<TradeResult> {
  const lamports = requireSpend(sol);
  const user = keypair().publicKey;
  const [route, meta] = await Promise.all([
    jupBuild(SOL_MINT, mint, lamports, user.toBase58(), settings().slippageBps),
    mintMeta(fastConnection(), new PublicKey(mint)),
  ]);
  const tokens = formatUnits(route.outAmount, meta.decimals);
  const via = `Jupiter via ${route.labels.join(", ")}`;
  if (route.impactPct > JUP_MAX_BUY_IMPACT_PCT) return fail(`Jupiter route moves the price ${route.impactPct.toFixed(1)}% (over ${JUP_MAX_BUY_IMPACT_PCT}%): not bought`);
  if (route.hops > JUP_MAX_HOPS) return fail(`Jupiter route has ${route.hops} hops (over ${JUP_MAX_HOPS}): not bought`);
  // A routed copy (LaunchLab, foreign-quote curves) is capped like a curve one.
  // Fees off, as the copied wallet's event price has none and buyPool takes them off its quote: Jupiter's reply names
  // no fees, so pump's flat guess, as for a curve buy. Fees left in refused copies at the same market price.
  // ponytail: one fee per route, not per hop (a SOL -> PUMP -> coin route pays two).
  const far = pastCap(rawPrice(lamports, route.outAmount) / (1 + PUMP_FEE_GUESS), maxSolPerToken);
  if (far) return far;
  const noImpact = route.impactKnown ? {} : { jupNoImpact: true };
  if (quoteOnly || !settings().live) {
    return { ok: true, live: settings().live, sent: false, tokens, sol, venue: "jupiter", ...noImpact, note: quoteOnly ? `${via}: quote` : QUOTE_ONLY };
  }
  return { ...(await execute(start, route.ixs, { tokens, sol, venue: "jupiter" }, settings().slippageBps / 100, later, { cuLimit: JUP_CU_LIMIT, alts: route.alts })), ...noImpact };
}

/** Sell through Jupiter. Refused past SELL_MAX_IMPACT_PCT price impact (steps up for losing exits): tried again next check. */
async function sellJup(start: number, later: Later, slip: number, mint: PublicKey, user: PublicKey, raw: bigint, tokens: string): Promise<TradeResult> {
  const route = await jupBuild(mint.toBase58(), SOL_MINT, raw, user.toBase58(), Math.round(slip * 100));
  const sol = formatUnits(route.outAmount, 9);
  const losing = urgentHook.getStore() === "loss";
  const key = mint.toBase58();
  const step = losing ? (cache().exitImpactStep.get(key) ?? 0) : 0;
  const allowed = impactAllow.getStore();
  const base = settings().sellMaxImpactPct;
  const steps = [base, ...JUP_EXIT_IMPACT_STEPS.filter((p) => p > base)];
  const ladder = losing ? steps[Math.min(step, steps.length - 1)]! : base;
  // A confirmed sale never gets less room than the loss ladder already gives that coin.
  const maxImpact = allowed != null ? Math.max(allowed, ladder) : ladder;
  // Compared exactly (the caps are hard); shown rounded up, so a refusal never reads "losing 3.0% (over 3%)".
  const impact = Math.ceil(route.impactPct * 10) / 10;
  if (route.impactPct > maxImpact) {
    if (losing) {
      // ponytail: kept per coin until it sells; cleared past 500 (coins that died unsold).
      if (cache().exitImpactStep.size > 500) cache().exitImpactStep.clear();
      cache().exitImpactStep.set(key, step + 1);
    }
    const next = losing && step + 1 < steps.length ? ` (the next try allows ${steps[step + 1]}%)` : "";
    return { ...fail(`Jupiter would sell for ${sol} SOL, losing ${impact.toFixed(1)}% to price impact via ${route.labels.join(", ")} (over ${maxImpact}%): not sent${next}. Try again, or sell on pump.fun`), impactPct: impact, impactCapPct: SELL_CONFIRMED_MAX_IMPACT_PCT };
  }
  if (!settings().live) return { ok: true, live: false, sent: false, tokens, sol, venue: "jupiter", note: QUOTE_ONLY };
  return await execute(start, route.ixs, { tokens, sol, venue: "jupiter" }, slip, later, { cuLimit: JUP_CU_LIMIT, alts: route.alts });
}

async function freshHash(): Promise<Hash> {
  const h = await fastConnection().getLatestBlockhash("confirmed");
  const next = { ...h, at: Date.now() };
  cache().hash = next;
  return next;
}

/**
 * Every 2s a Sender ping, so its keep-alive socket stays open and a send skips the TCP and TLS
 * handshake; every 10s a fresh blockhash.
 * ponytail: runs forever once started; stop it when idle if RPC credits matter.
 */
function startWarm(): void {
  const c = cache();
  if (c.hashTimer) return;
  const warm = () => {
    // One refresh at a time: a slow or rate-limited RPC must not pile up a call every tick.
    if (!c.hashFetching && (!c.hash || Date.now() - c.hash.at >= HASH_REFRESH_MS)) {
      c.hashFetching = true;
      void freshHash()
        .catch(() => undefined)
        .finally(() => {
          c.hashFetching = false;
        });
    }
    const url = settings().senderUrl;
    if (url) void fetch(senderPingUrl(url), { signal: AbortSignal.timeout(SEND_TIMEOUT_MS) }).then((r) => r.arrayBuffer(), () => undefined).catch(() => undefined);
    // Keep a few sockets to the RPC open: a copy's buy runs 3-4 reads at once, and each cold socket
    // costs a TLS handshake (~100ms). The bare origin answers 404 without the key: no credits.
    const rpc = settings().rpcUrl;
    if (rpc) {
      const origin = new URL(rpc).origin + "/";
      for (let i = 0; i < RPC_WARM_SOCKETS; i++) {
        void fetch(origin, { signal: AbortSignal.timeout(SEND_TIMEOUT_MS) }).then((r) => r.arrayBuffer(), () => undefined).catch(() => undefined);
      }
    }
    // Globals (fee config) stay fresh in the background, so a buy never waits on their two reads.
    if (Date.now() - (c.globals?.at ?? 0) > GLOBAL_TTL_MS / 2) void globals(pumpSdk()).catch(() => undefined);
  };
  // A bad RPC or Sender URL must not throw out of the timer: an uncaught throw there kills the server.
  const tick = () => {
    // Idle (nothing trading for a minute): no calls. A send still works, just without warm sockets.
    if (Date.now() > (c.warmUntil ?? 0)) return;
    try {
      warm();
    } catch {
      // next tick tries again; trades report a bad URL themselves
    }
  };
  // Outside any buy's context: a timer first started inside a buy must not carry its onSent hook along.
  // Out of every per-trade context: a timer first started inside a confirmed (Sell anyway) or urgent sale would keep it.
  c.hashTimer = sentHook.exit(() => impactAllow.exit(() => urgentHook.exit(() => signerHook.exit(() => setInterval(tick, WARM_TICK_MS)))));
  c.hashTimer.unref?.();
  tick();
}

/**
 * Keep the trade path warm for the next minute: auto mode calls this on every sync while it has a
 * reason to trade (positions, copied wallets, a buy rule on). Idle, the warm-up stops calling out.
 */
export function warmTrade(): void {
  cache().warmUntil = Date.now() + WARM_IDLE_MS;
  if (settings().rpcUrl) startWarm();
}

async function blockhash(): Promise<Hash> {
  cache().warmUntil = Date.now() + WARM_IDLE_MS;
  startWarm();
  const c = cache();
  const hit = c.hash;
  if (hit && Date.now() - hit.at < HASH_TTL_MS) return hit;
  return freshHash();
}

/** slot: the slot the confirmation was read at, at or just after the tx's own (the copy log's "slots after"). */
type Landing = { kind: "landed"; slot?: number } | { kind: "failed"; error: string } | { kind: "pending" };

/**
 * Wait for confirmed, up to LAND_TIMEOUT_MS. "pending" means not seen yet: the tx may still land.
 * later() is told once the outcome is known, even after the timeout.
 */
async function land(signature: string, hash: Hash, later?: Later): Promise<Landing> {
  // The shared connection: confirmTransaction opens a websocket, and Helius answers an extra one with a 429
  // (rpcConnection's comment).
  const confirm = connection()
    .confirmTransaction({ signature, blockhash: hash.blockhash, lastValidBlockHeight: hash.lastValidBlockHeight }, "confirmed")
    .then(
      (r): Landing => (r.value.err ? { kind: "failed", error: `failed on chain: ${JSON.stringify(r.value.err)}` } : { kind: "landed", slot: r.context.slot }),
      // Expiry, or a dropped socket: not proof it never landed, so stay pending.
      (): Landing => ({ kind: "pending" }),
    );
  void confirm.then((r) => {
    if (r.kind !== "pending") later?.(r.kind === "landed");
  });
  const timeout = new Promise<Landing>((done) => setTimeout(() => done({ kind: "pending" }), LAND_TIMEOUT_MS));
  return Promise.race([confirm, timeout]);
}

// pump bonding-curve program errors that mean "the price moved past SLIPPAGE_BPS before landing".
const CURVE_SLIPPAGE = new Set([6002, 6003, 6042]);

/**
 * The price moved past the slippage allowed, by venue: curve 6002/6003/6042, PumpSwap exceededSlippage 6004,
 * Jupiter 6001 or RouteV2's 6024 (0x1788: its swap ran, then the out amount check failed; Exported for its
 * test.
 */
export function slippageCode(raw: string, venue: TradeResult["venue"]): boolean {
  // ponytail: the code only, not which program raised it; a 6024 from a DEX inside a Jupiter route also reads as
  // slippage (a free trim then retries twice, a losing exit widens). Match the failing program from the logs if one shows up.
  const code = Number(/"Custom":(\d+)/.exec(raw)?.[1]);
  return (
    (venue === "curve" && CURVE_SLIPPAGE.has(code)) ||
    (venue === "pool" && code === 6004) ||
    (venue === "hop" && (code === 6004 || CURVE_SLIPPAGE.has(code))) ||
    (venue === "jupiter" && (code === 6001 || code === 6024))
  );
}

/** A chain error a person can act on. Slippage is the common one on fast coins. */
function chainError(raw: string, venue: TradeResult["venue"], slipPct: number): string {
  const code = Number(/"Custom":(\d+)/.exec(raw)?.[1]);
  if (venue === "curve" && CURVE_SLIPPAGE.has(code)) {
    return `price moved more than the ${slipPct}% slippage allowed before it landed. Nothing traded; only the network fee was paid (tip refunded). Raise SLIPPAGE_BPS (buys, manual sells) or EXIT_SLIPPAGE_BPS (auto exits) (code ${code})`;
  }
  return raw;
}

async function execute(
  start: number,
  ixs: TransactionInstruction[],
  base: Pick<TradeResult, "tokens" | "sol" | "venue">,
  slipPct: number,
  later?: Later,
  opts?: SendOpts,
): Promise<TradeResult> {
  const prepMs = Date.now() - start;
  const s = settings();
  const fee = feeFor(Number(base.sol), Boolean(urgentHook.getStore()), opts?.cuLimit ?? DEFAULT_CU_LIMIT, s);
  const { signature, hash, unsure, viaRpc, raw } = await send(ixs, { ...opts, ...fee });
  const sendMs = Date.now() - start;
  sentHook.getStore()?.();
  // Same signature each time: it lands at most once. Not after the RPC fallback (it retries on its own).
  let resent = 0;
  const resend = viaRpc
    ? undefined
    : setInterval(() => {
        resent++;
        void postSender(raw, signature, hash, fee.tipLamports).catch(() => undefined);
      }, RESEND_MS);
  let outcome: Landing;
  try {
    outcome = await land(signature, hash, later);
  } finally {
    clearInterval(resend);
  }
  const landMs = Date.now() - start;
  const done = { ...base, live: true, sent: true, signature, prepMs, sendMs, landMs, tipLamports: fee.tipLamports, ...(resent ? { resent } : {}), ...(viaRpc ? { note: `sent through the RPC: Sender refused it (${viaRpc})` } : {}) };
  if (outcome.kind === "landed") return { ...done, ok: true, ...(outcome.slot ? { landSlot: outcome.slot } : {}) };
  if (outcome.kind === "failed") return { ...done, ok: false, error: chainError(outcome.error, base.venue, slipPct), ...(slippageCode(outcome.error, base.venue) ? { slippage: true } : {}) };
  const why = unsure ? "Sender's reply was lost" : `not confirmed in ${LAND_TIMEOUT_MS / 1000}s`;
  return { ...done, ok: true, pending: true, note: `${why}; it may still land` };
}

/** Jupiter routes need a higher compute limit and their lookup tables. */
/** v1: send as a version 1 tx (multi-hop and bridge routes: every account named, up to 4096 bytes, no lookup table). */
type SendOpts = { cuLimit?: number; alts?: AddressLookupTableAccount[]; v1?: boolean };
export const DEFAULT_CU_LIMIT = 250_000;

/** Throws only when nothing went out (before the request, or Sender refused it). */

/** The Sender tip: last in every tx, to an account named in the tx itself (Sender refuses a tip loaded from a table). */
function tipIx(payer: PublicKey, lamports: number): TransactionInstruction {
  return SystemProgram.transfer({ fromPubkey: payer, toPubkey: new PublicKey(TIP_ACCOUNTS[Math.floor(Math.random() * TIP_ACCOUNTS.length)]!), lamports });
}

/** The tx send() signs: our compute budget, the instructions, then the Sender tip. Unsigned. */
export function buildTx(payer: PublicKey, recent: string, ixs: TransactionInstruction[], opts: SendOpts & { tipLamports: number; cuPrice: number }): VersionedTransaction {
  const message = new TransactionMessage({
    payerKey: payer,
    recentBlockhash: recent,
    instructions: [
      ComputeBudgetProgram.setComputeUnitLimit({ units: opts.cuLimit ?? DEFAULT_CU_LIMIT }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: opts.cuPrice }),
      ...ixs,
      tipIx(payer, opts.tipLamports),
    ],
  }).compileToV0Message(opts.alts);
  return new VersionedTransaction(message);
}

async function send(ixs: TransactionInstruction[], opts: SendOpts & { tipLamports: number; cuPrice: number }): Promise<{ signature: string; hash: Hash; raw: Uint8Array; unsure?: boolean; viaRpc?: string }> {
  const s = settings();
  if (!s.senderUrl) throw new Error("HELIUS_SENDER_URL is not set");
  const payer = keypair();
  const hash = await blockhash();
  let raw: Uint8Array;
  let signature: string;
  if (opts.v1) {
    // Budget in the message: the same priority fee the CU price would have paid over this limit.
    const cuLimit = opts.cuLimit ?? DEFAULT_CU_LIMIT;
    const message = compileV1(payer.publicKey, hash.blockhash, [...v1Ixs(ixs), tipIx(payer.publicKey, opts.tipLamports)], { computeUnitLimit: cuLimit, priorityFeeLamports: Math.ceil((opts.cuPrice * cuLimit) / 1e6) });
    ({ bytes: raw, signature } = signV1(message, payer));
  } else {
    const tx = buildTx(payer.publicKey, hash.blockhash, ixs, opts);
    tx.sign([payer]);
    const bytes = txSize(tx);
    if (bytes > TX_MAX_BYTES) throw new Error(`tx too large (${bytes} bytes, limit ${TX_MAX_BYTES}): nothing sent`);
    raw = tx.serialize();
    signature = bs58.encode(tx.signatures[0]!);
  }
  try {
    return { ...(await postSender(raw, signature, hash, opts.tipLamports)), raw };
  } catch (err) {
    if (!opts.v1) throw err;
    // Sender refused the v1 tx before forwarding it (nothing went out): the trade RPC sends it to the leader instead.
    // Slower than Sender, but it lands; the tip still goes out with it. Thrown again only if the RPC refuses too.
    try {
      await fastConnection().sendRawTransaction(raw, { skipPreflight: true, maxRetries: 3 });
    } catch (rpcErr) {
      throw new Error(`${errText(err)}; RPC: ${errText(rpcErr)}`);
    }
    return { signature, hash, raw, viaRpc: errText(err) };
  }
}

/** Posts signed tx bytes to Sender. Throws only when Sender refused them (nothing forwarded). */
async function postSender(raw: Uint8Array, signature: string, hash: Hash, tipLamports: number): Promise<{ signature: string; hash: Hash; unsure?: boolean }> {
  const s = settings();
  let res: Response;
  try {
    res = await fetch(senderEndpoint(s.senderUrl!, s.heliusKey, tipLamports, s.rebateAddress), {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      body: JSON.stringify({
      jsonrpc: "2.0",
      id: Date.now().toString(),
      method: "sendTransaction",
      params: [
        Buffer.from(raw).toString("base64"),
        { encoding: "base64", skipPreflight: true, maxRetries: 0 },
      ],
    }),
    });
  } catch {
    // Timeout or dropped connection after the request left: the tx may have been forwarded.
    return { signature, hash, unsure: true };
  }
  const text = await res.text().catch(() => null);
  if (text == null) return { signature, hash, unsure: true }; // reply cut off mid-body
  let json: { result?: string; error?: { message?: string } };
  try {
    json = JSON.parse(text) as typeof json;
  } catch {
    // An error status with a non-JSON body (a 429 or 5xx page) is a refusal: nothing was forwarded.
    if (!res.ok) throw new Error(`Sender HTTP ${res.status}: nothing sent`);
    return { signature, hash, unsure: true };
  }
  if (json.error) throw new Error(json.error.message ?? "sender rejected the transaction");
  if (!res.ok && !json.result) throw new Error(`Sender HTTP ${res.status}: nothing sent`);
  return { signature, hash, unsure: !json.result };
}

/** SOL a wallet keeps when it sends SOL: rent-exempt minimum plus room for the next tx's fee and Sender tip. */
export const SEND_KEEP_LAMPORTS = 3_000_000n;

/**
 * Send SOL (mint null) or a coin from the signing wallet (withSigner, else the main one) to `to`. The recipient's token
 * account is created if it has none. Goes out through execute (Sender tip, resend, landing) like a trade.
 */
export async function transfer(to: string, mint: string | null, amount: string): Promise<TradeResult> {
  const start = Date.now();
  let dest: PublicKey;
  try {
    dest = new PublicKey(to.trim());
  } catch {
    return fail("not a valid address");
  }
  const user = keypair().publicKey;
  if (dest.equals(user)) return fail("that is the same wallet");
  return guarded(`send:${mint ?? "SOL"}`, start, async (later) => {
    const conn = connection();
    let ixs: TransactionInstruction[];
    if (!mint) {
      const lamports = solToLamports(amount);
      if (!(lamports > 0n)) return fail("amount must be above 0");
      const balance = BigInt(await conn.getBalance(user, "confirmed"));
      if (lamports + SEND_KEEP_LAMPORTS > balance) return fail(`only ${formatUnits(balance > SEND_KEEP_LAMPORTS ? balance - SEND_KEEP_LAMPORTS : 0n, 9)} SOL can be sent (${formatUnits(SEND_KEEP_LAMPORTS, 9)} SOL stays for fees and rent)`);
      ixs = [SystemProgram.transfer({ fromPubkey: user, toPubkey: dest, lamports })];
    } else {
      const mintPk = new PublicKey(mint);
      const meta = await mintMeta(conn, mintPk);
      const raw = toUnits(amount, meta.decimals);
      if (!(raw > 0n)) return fail("amount must be above 0");
      const from = getAssociatedTokenAddressSync(mintPk, user, true, meta.tokenProgram);
      const held = await getAccount(conn, from, "confirmed", meta.tokenProgram).catch(() => null);
      if (!held || held.amount < raw) return fail(`this wallet holds ${formatUnits(held?.amount ?? 0n, meta.decimals)} of that coin`);
      const toAta = getAssociatedTokenAddressSync(mintPk, dest, true, meta.tokenProgram);
      ixs = [
        createAssociatedTokenAccountIdempotentInstruction(user, toAta, dest, mintPk, meta.tokenProgram),
        createTransferCheckedInstruction(from, mintPk, toAta, user, raw, meta.decimals, [], meta.tokenProgram),
      ];
    }
    if (!settings().live) return { ok: true, live: false, sent: false, note: QUOTE_ONLY };
    return execute(start, ixs, { sol: mint ? "0" : amount }, 0, later, { cuLimit: 100_000 });
  });
}

/** SOL a swept wallet keeps when it still holds coins (leaveCoins): fees for selling them later. */
export const SWEEP_KEEP_FOR_COINS = 10_000_000n;

/** Most empty token accounts one sweep closes (tx size); a wallet with more is swept again. */
const SWEEP_MAX_CLOSE = 20;

/**
 * Empty the signing wallet into `to`: close its empty token accounts (their rent comes back) and send every lamport
 * left after this tx's fee, so the wallet ends at 0. Refuses while it still holds a coin: sell or send that first.
 */
export async function sweep(to: string, leaveCoins = false): Promise<TradeResult> {
  const start = Date.now();
  let dest: PublicKey;
  try {
    dest = new PublicKey(to.trim());
  } catch {
    return fail("not a valid address");
  }
  const user = keypair().publicKey;
  if (dest.equals(user)) return fail("that is the same wallet");
  return guarded("send:SOL", start, async (later) => {
    const conn = connection();
    const programs = [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID];
    const lists = await Promise.all(programs.map((programId) => conn.getParsedTokenAccountsByOwner(user, { programId }, "confirmed")));
    const close: TransactionInstruction[] = [];
    let rent = 0n;
    const held: string[] = [];
    for (const [i, list] of lists.entries()) {
      for (const { pubkey, account } of list.value) {
        const info = (account.data.parsed as {
          info: { mint: string; tokenAmount: { amount: string }; extensions?: { extension: string; state?: { withheldAmount?: number | string } }[] };
        }).info;
        // Wrapped SOL closes back into SOL; any other coin left must be sold or sent first.
        if (info.tokenAmount.amount !== "0" && info.mint !== NATIVE_MINT.toBase58()) {
          held.push(info.mint);
          continue;
        }
        // Token-2022 transfer fees still withheld in the account make CloseAccount fail, and the whole sweep with it: leave it open.
        if (info.extensions?.some((e) => e.extension === "transferFeeAmount" && Number(e.state?.withheldAmount ?? 0) > 0)) continue;
        if (close.length >= SWEEP_MAX_CLOSE) continue;
        close.push(createCloseAccountInstruction(pubkey, user, user, [], programs[i]!));
        rent += BigInt(account.lamports);
      }
    }
    if (held.length && !leaveCoins) return fail(`still holds ${held.length} coin${held.length > 1 ? "s" : ""} (${held.map((m) => m.slice(0, 6)).join(", ")}): sell or send first`);
    const cuLimit = 10_000 + 5_000 * close.length;
    // execute() pays the full tip and top compute price for a send valued at 0 (feeFor), so the fee is known up front.
    const fee = feeFor(0, false, cuLimit, settings());
    const cost = 5_000n + BigInt(fee.tipLamports) + BigInt(Math.ceil((fee.cuPrice * cuLimit) / 1e6));
    const balance = BigInt(await conn.getBalance(user, "confirmed"));
    // Coins left behind (leaveCoins) keep SWEEP_KEEP_FOR_COINS so they can still be sold or sent from this wallet.
    const lamports = balance + rent - cost - (held.length ? SWEEP_KEEP_FOR_COINS : 0n);
    if (lamports <= 0n) return fail(held.length ? `nothing to sweep: ${formatUnits(balance, 9)} SOL is under the ${formatUnits(cost + SWEEP_KEEP_FOR_COINS, 9)} SOL fee plus what stays for selling its ${held.length} coin${held.length > 1 ? "s" : ""}` : `nothing to sweep: ${formatUnits(balance, 9)} SOL does not cover the ${formatUnits(cost, 9)} SOL fee`);
    const ixs = [...close, SystemProgram.transfer({ fromPubkey: user, toPubkey: dest, lamports })];
    if (!settings().live) return { ok: true, live: false, sent: false, note: QUOTE_ONLY };
    const done = await execute(start, ixs, { sol: "0" }, 0, later, { cuLimit });
    const more = (close.length >= SWEEP_MAX_CLOSE ? "; more empty coin accounts left, sweep again" : "") + (held.length ? `; left ${held.length} coin${held.length > 1 ? "s" : ""} in it (${held.map((m) => m.slice(0, 6)).join(", ")})` : "");
    return { ...done, sol: formatUnits(lamports, 9), ...(done.ok && !done.pending ? { note: `sent ${formatUnits(lamports, 9)} SOL${more}` } : {}) };
  });
}

export type Holding = { mint: string; symbol: string; tokens: number; entry: number | null; lastBuyAt: number };

/** Wallet coins with entry price and last buy time, for the auto-exit engine. */
export async function holdings(): Promise<Holding[]> {
  const list = await bags();
  const owner = keypair().publicKey.toBase58();
  const accounts = (signerHook.getStore() ? cache().otherAccounts?.get(owner) : cache().accounts) ?? new Map<string, string>();
  return Promise.all(
    list.map(async (bag) => {
      const account = accounts.get(bag.mint);
      const memo = cache().entryAt;
      // Same balance as last time: same entry. Saves a getSignaturesForAddress per coin every 10s.
      // An entry read with a tx missing (the RPC had not indexed a fresh buy) is trusted NO_ENTRY_RETRY_MS only, then read
      // again: the stop must not measure from the older buys alone for as long as the balance holds.
      // "No buy found" is trusted for NO_ENTRY_RETRY_MS only once the same balance has come up empty
      // twice in a row (an airdrop, a coin bought long ago). A first miss is retried on the next sync:
      // a buy that just landed may not be listed yet, and its position must not wait a minute for
      // its stop loss. A failed lookup (429, timeout) is never cached.
      const hit = memo.get(bag.mint);
      const sameBalance = hit?.ui === bag.ui;
      let found =
        hit && sameBalance && ((hit.found.entry != null && (hit.found.complete || Date.now() - hit.at < NO_ENTRY_RETRY_MS)) || (hit.misses >= 2 && Date.now() - hit.at < NO_ENTRY_RETRY_MS)) ? hit.found : null;
      if (!found && account) {
        found = await entryOf(connection(), owner, bag.mint, account, solUsdNow()).catch(() => null);
        if (found) {
          const misses = found.entry == null ? (sameBalance && hit?.found.entry == null ? (hit?.misses ?? 0) + 1 : 1) : 0;
          memo.set(bag.mint, { ui: bag.ui, found, at: Date.now(), misses });
        }
      }
      return { mint: bag.mint, symbol: bag.symbol, tokens: Number(bag.ui), entry: found?.entry ?? null, lastBuyAt: found?.lastBuyAt ?? 0 };
    }),
  );
}

const supplyByMint = new Map<string, { supply: number; at: number }>();
// Burns move it slowly. Just under the page's 10 min re-read, so each of those reads the chain once.
const SUPPLY_TTL_MS = 9 * 60_000;

/** The supply each coin's market cap counts (capSupply), for the desk's Entry cap and "if cap hits" line. One RPC call for the coins due; a failed read throws. */
export async function supplies(mints: string[]): Promise<Record<string, number>> {
  const due = mints.filter((m) => Date.now() - (supplyByMint.get(m)?.at ?? 0) > SUPPLY_TTL_MS).slice(0, 50);
  if (due.length > 0) {
    const keys = due.map((m) => new PublicKey(m));
    const infos = await connection().getMultipleAccountsInfo([...keys, ...due.map((m) => new PublicKey(curvePda(m)))]);
    due.forEach((mint, i) => {
      const info = infos[i];
      if (!info) return;
      const { supply, decimals } = unpackMint(keys[i]!, info, info.owner);
      const curve = infos[due.length + i];
      const counted = capSupply(Number(supply) / 10 ** decimals, curve?.data.length ? { mayhem: curveMayhem(curve.data) } : null);
      if (counted > 0) supplyByMint.set(mint, { supply: counted, at: Date.now() });
    });
  }
  return Object.fromEntries(mints.flatMap((m) => (supplyByMint.has(m) ? [[m, supplyByMint.get(m)!.supply]] : [])));
}

/** The trading wallet's address (public). */
export function walletAddress(): string {
  return keypair().publicKey.toBase58();
}

/** Wallet SOL balance, for the header's live wallet value. */
export async function solBalance(): Promise<number> {
  return (await connection().getBalance(keypair().publicKey)) / 1e9;
}

/** solBalance with the chain slot it was read at, so overlapping desk reads keep the newest (RPC nodes lag). */
export async function solBalanceAt(): Promise<{ sol: number; slot: number }> {
  const r = await connection().getBalanceAndContext(keypair().publicKey);
  return { sol: r.value / 1e9, slot: r.context.slot };
}

/** SOL of many wallets in one RPC call (Accounts tab list); null where the read failed. */
export async function solBalances(pubkeys: string[]): Promise<(number | null)[]> {
  const out: (number | null)[] = [];
  for (let i = 0; i < pubkeys.length; i += 100) {
    // A bad pubkey (hand-edited file) reads as null for that wallet only, not a failed list.
    const keys = pubkeys.slice(i, i + 100).map((k) => {
      try {
        return new PublicKey(k);
      } catch {
        return null;
      }
    });
    const good = keys.filter((k): k is PublicKey => k !== null);
    const infos = await connection().getMultipleAccountsInfo(good).catch(() => null);
    let g = 0;
    for (const k of keys) out.push(k && infos ? (infos[g++]?.lamports ?? 0) / 1e9 : null);
  }
  return out;
}

/** Is the desk able to trade: wallet, balance, RPC and Sender reachable. Shows no secret. */
export async function walletCheck() {
  try {
    const s = settings();
    const user = keypair().publicKey;
    const [lamports, senderOk] = await Promise.all([
      connection().getBalance(user),
      s.senderUrl ? fetch(senderPingUrl(s.senderUrl)).then(senderUp, () => false) : false,
    ]);
    return {
      ok: true,
      live: s.live,
      wallet: user.toBase58(),
      sol: formatUnits(BigInt(lamports), 9),
      maxBuySol: s.maxBuySol,
      slippageBps: s.slippageBps,
      tipLamports: s.tipLamports,
      senderOk,
    };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "check failed" };
  }
}

const ENTRY_SIGS = 25;
const NO_ENTRY_RETRY_MS = 60_000;

/** firstSol: what the first buy since the wallet last held none of it spent, fees and tip in (the desk's add buttons).
 * complete: every tx in the window was read and no sender lookup failed, so the figure may be kept for good. A window cut
 * off at ENTRY_SIGS is still complete: older history never changes, so reading it again gives the same answer. */
type Entry = { entry: number | null; lastBuyAt: number; firstSol: number | null; complete: boolean };

/** Main (the bot wallet), the treasury or a saved Accounts wallet: a coin sent from one keeps its entry. */
function ourWallet(pubkey: string): boolean {
  try {
    return pubkey === signerHook.exit(() => keypair()).publicKey.toBase58() || pubkey === treasuryAddress() || hasAccount(pubkey);
  } catch {
    return false;
  }
}

/** Transfer hops the desk follows back to a buy (Main -> side 1 -> side 2). */
const TRANSFER_HOPS = 3;

/**
 * The sender's entry before one send, shared by concurrent lookups (cache().sentEntries). Kept for good when complete
 * (older history never changes); a failed or partial read is kept NO_ENTRY_RETRY_MS, then asked again, so a tx the RPC
 * never returns does not cost a read every poll. A failure here is a null entry for that transfer, never a failed
 * lookup for the recipient's own buys.
 */
async function senderEntry(conn: Connection, from: { owner: string; account: string }, mint: string, solUsd: number, sig: string, hopsLeft: number): Promise<{ entry: number | null; complete: boolean }> {
  const memo: NonNullable<Cache["sentEntries"]> = (cache().sentEntries ??= new Map());
  // hopsLeft in the key: a read that could follow fewer hops is not the answer for one that can follow more.
  const key = `${from.owner}|${mint}|${sig}|${hopsLeft}`;
  let p = memo.get(key);
  if (!p) {
    p = entryOf(conn, from.owner, mint, from.account, solUsd, sig, hopsLeft).then(
      // No SOL price yet can leave a stablecoin buy unpriced: that miss is not kept either.
      (e) => ({ entry: e.entry, complete: e.complete && (e.entry != null || solUsd > 0) }),
      () => ({ entry: null, complete: false }),
    );
    memo.set(key, p);
    void p.then((r) => {
      if (!r.complete) setTimeout(() => memo.delete(key), NO_ENTRY_RETRY_MS).unref();
    });
  }
  return p;
}

/**
 * Average entry for one holding, from the last ENTRY_SIGS txs on its token account (a sender's too, before its send).
 * ponytail: older buys past that window are not counted; raise ENTRY_SIGS for long-held bags.
 * solUsd prices stablecoin buys (0 = none yet: such a holding has no entry). before: only txs older than this one
 * (the sender's side of a transfer, read as it stood before the send). hopsLeft: transfer hops still to follow; 0 (the
 * exit sync, TP/SL orders) reads this wallet's own buys only, so a coin sent in never gets a stop from the sender's entry.
 */
async function entryOf(conn: Connection, user: string, mint: string, tokenAccount: string, solUsd: number, before?: string, hopsLeft = 0): Promise<Entry> {
  const fills = cache().fills;
  const listed = (await conn.getSignaturesForAddress(new PublicKey(tokenAccount), { limit: ENTRY_SIGS, before })).filter((s) => !s.err);
  const sigs = listed.map((s) => s.signature);
  const blockAt = new Map(listed.map((s) => [s.signature, (s.blockTime ?? 0) * 1000]));
  // Keyed by owner too: one tx can move a coin for two of our wallets (a transfer, a bundle), each with its own fill.
  const missing = sigs.filter((sig) => {
    const r = fills.get(`${sig}|${mint}|${user}`);
    return !r || (!r.fill && r.from === undefined);
  });
  if (missing.length > 0) {
    const txs = await conn.getParsedTransactions(missing, { maxSupportedTransactionVersion: 1, commitment: "confirmed" });
    txs.forEach((tx, i) => {
      if (!tx?.meta) return;
      const view = txView(tx.transaction.message, tx.meta);
      const fill = buyFill(view, user, mint, tokenAccount);
      fills.set(`${missing[i]}|${mint}|${user}`, {
        fill,
        at: blockAt.get(missing[i]!) ?? 0,
        heldAfter: heldAfter(view, user, mint),
        from: fill ? null : transferIn(view, user, mint),
      });
    });
  }
  // Newest first (as getSignaturesForAddress lists them); stop at the last sell-all.
  const rows: { fill: Fill | null; at: number; heldAfter: number }[] = [];
  let flat = false;
  let complete = true;
  for (const sig of sigs) {
    const r = fills.get(`${sig}|${mint}|${user}`);
    if (!r) {
      complete = false;
      continue;
    }
    const from = r.from;
    const sent = !flat && !r.fill && from && hopsLeft > 0 && ourWallet(from.owner) ? await senderEntry(conn, from, mint, solUsd, sig, hopsLeft - 1) : null;
    if (sent && !sent.complete) complete = false;
    rows.push(sent?.entry != null && from ? { ...r, fill: { lamports: sent.entry * from.tokens * 1e9, tokens: from.tokens } } : r);
    if (!(r.heldAfter > 0)) flat = true;
  }
  const kept = fillsSinceFlat(rows);
  const lastBuyAt = Math.max(0, ...rows.filter((r) => r.fill && kept.includes(r.fill)).map((r) => r.at));
  // kept is newest first: its last fill is the first buy of this holding, unless the holding is older than
  // the ENTRY_SIGS window (no sell-all found in it), when the real first buy is out of sight: no figure.
  const first = kept.at(-1);
  const cutOff = listed.length >= ENTRY_SIGS && rows.every((r) => r.heldAfter > 0);
  // A stablecoin buy's SOL is its dollars at today's SOL price, so its change reads in dollars, as pump.fun shows it.
  const firstLamports = first ? first.lamports + (first.usd && solUsd > 0 ? (first.usd / solUsd) * 1e9 : 0) : 0;
  return { entry: avgEntrySol(kept, solUsd), lastBuyAt, firstSol: first && !cutOff && firstLamports > 0 ? firstLamports / 1e9 : null, complete };
}

export async function bags(): Promise<Bag[]> {
  const user = keypair().publicKey;
  const conn = connection();
  const programs = [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID];
  const lists = await Promise.all(programs.map((programId) => conn.getParsedTokenAccountsByOwner(user, { programId })));
  const out: Bag[] = [];
  const accounts = new Map<string, string>();
  for (const [i, list] of lists.entries()) {
    for (const { pubkey, account } of list.value) {
      const parsed = account.data.parsed as {
        info: { mint: string; tokenAmount: { amount: string; decimals: number } };
      };
      const amount = parsed.info.tokenAmount;
      if (amount.amount === "0" || parsed.info.mint === NATIVE_MINT.toBase58()) continue;
      // Warm the sell path: it then skips the mint lookup.
      cache().meta.set(parsed.info.mint, { tokenProgram: programs[i]!, decimals: amount.decimals });
      accounts.set(parsed.info.mint, pubkey.toBase58());
      const known = launchByMint(parsed.info.mint);
      out.push({
        mint: parsed.info.mint,
        name: known?.name ?? "",
        symbol: known?.symbol ?? "",
        logo: known?.logo ?? undefined,
        capSol: lastCapSol(parsed.info.mint),
        ui: formatUnits(BigInt(amount.amount), amount.decimals),
      });
    }
  }
  // Coins not on the tape (older, or bought elsewhere) get their name from DAS.
  const unnamed = out.filter((bag) => (!bag.name && !bag.symbol) || !bag.logo);
  if (unnamed.length > 0) {
    const names = await tokenNames(unnamed.map((bag) => bag.mint));
    for (const bag of unnamed) {
      const found = names.get(bag.mint);
      if (!found) continue;
      bag.name ||= found.name;
      bag.symbol ||= found.symbol;
      bag.logo ??= found.logo;
    }
  }
  // Another wallet's accounts are kept apart: the bot's exit sync reads cache().accounts.
  const other = signerHook.getStore();
  if (other) (cache().otherAccounts ??= new Map()).set(other.publicKey.toBase58(), accounts);
  else cache().accounts = accounts;
  return out;
}

/**
 * Entry price per wallet coin, asked for after bags() so a fresh buy's Sell button never waits on it.
 * One failed lookup (a 429, a slow RPC) leaves that row without a %, not the whole wallet empty.
 */
export async function entries(hops = TRANSFER_HOPS): Promise<Record<string, { entry: number | null; firstSol: number | null }>> {
  const owner = keypair().publicKey.toBase58();
  // Another wallet (withSigner): the token accounts its own bags() read stored.
  const accounts = (signerHook.getStore() ? cache().otherAccounts?.get(owner) : cache().accounts) ?? new Map<string, string>();
  // The desk waits for the SOL price (the exit sync does not): without it a USDC buy reads as no buy.
  const sol = await solUsd();
  const pairs = await Promise.all(
    [...accounts].map(async ([mint, account]) => {
      const found = await entryOf(connection(), owner, mint, account, sol, undefined, hops).catch(() => null);
      return [mint, { entry: found?.entry ?? null, firstSol: found?.firstSol ?? null }] as const;
    }),
  );
  return Object.fromEntries(pairs);
}

const EVENT_BUILD_LOG = "data/event-build.jsonl";
// Standard pump supply: 1e9 tokens at 6 decimals.
const PUMP_TOTAL_SUPPLY = new BN("1000000000000000");

/**
 * The curve snapshot a copied buy's TradeEvent implies, without reading the chain (Fix B). Fields the event does not
 * carry are guessed: token program (cached, else Token-2022), creator fee rate (none set), holder reward (off),
 * supply (pump's 1e9), curve token balance (its real token reserves). The shadow check below says which guesses hold.
 */
function snapFromEvent(ev: CurveEvent, mint: string): CurveSnap {
  const known = cache().meta.get(mint);
  const vQuote = ev.virtualQuoteReserves && !ev.virtualQuoteReserves.isZero() ? ev.virtualQuoteReserves : ev.virtualSolReserves;
  const rQuote = ev.realQuoteReserves && !ev.realQuoteReserves.isZero() ? ev.realQuoteReserves : ev.realSolReserves;
  const bondingCurve = {
    virtualTokenReserves: ev.virtualTokenReserves,
    virtualQuoteReserves: vQuote,
    realTokenReserves: ev.realTokenReserves,
    realQuoteReserves: rQuote,
    tokenTotalSupply: PUMP_TOTAL_SUPPLY,
    complete: false,
    creator: ev.creator,
    isMayhemMode: ev.mayhemMode,
    isCashbackCoin: !ev.cashbackFeeBasisPoints.isZero(),
    quoteMint: ev.quoteMint ?? NATIVE_MINT,
    creatorFeeBps: new BN(0),
    canEditCreatorFee: false,
    isHolderReward: false,
    creatorFee: new BN(0),
  } as unknown as CurveSnap["state"]["bondingCurve"];
  return {
    at: Date.now(),
    tokenProgram: known?.tokenProgram ?? TOKEN_2022_PROGRAM_ID,
    decimals: known?.decimals ?? 6,
    state: {
      quoteMint: ev.quoteMint && isSolLikeQuoteMint(ev.quoteMint) ? NATIVE_MINT : (ev.quoteMint ?? NATIVE_MINT),
      quoteTokenProgram: TOKEN_PROGRAM_ID,
      bondingCurveAccountInfo: null as unknown as CurveSnap["state"]["bondingCurveAccountInfo"],
      bondingCurve,
      associatedUserAccountInfo: null,
      curveBaseTokenBalance: ev.realTokenReserves,
    },
  };
}

/** Builds the buy from the event and logs how it differs from the one built off the read (sent already). */
async function shadowEventBuild(mint: string, mintPk: PublicKey, user: PublicKey, lamports: bigint, read: CurveSnap, built: Awaited<ReturnType<typeof buildCurveBuy>>, ev: CurveEvent): Promise<void> {
  const row: Record<string, unknown> = { at: Date.now(), mint };
  try {
    if (!("ixs" in built)) return;
    const evSnap = snapFromEvent(ev, mint);
    row.tokenProgramOk = evSnap.tokenProgram.equals(read.tokenProgram);
    row.cashbackOk = evSnap.state.bondingCurve.isCashbackCoin === read.state.bondingCurve.isCashbackCoin;
    row.creatorFeeBps = String(read.state.bondingCurve.creatorFeeBps ?? "");
    row.holderReward = read.state.bondingCurve.isHolderReward;
    row.reservesSame = evSnap.state.bondingCurve.virtualTokenReserves.eq(read.state.bondingCurve.virtualTokenReserves);
    row.ataExisted = read.state.associatedUserAccountInfo != null;
    const alt = await buildCurveBuy(evSnap, mintPk, user, lamports);
    if (!("ixs" in alt)) {
      row.ok = false;
      row.error = "error" in alt ? alt.error : "not a curve buy";
    } else {
      const key = (ixs: TransactionInstruction[]) => ixs.map((ix) => `${ix.programId.toBase58()}:${ix.keys.map((k) => `${k.pubkey.toBase58()}${k.isWritable ? "w" : ""}`).join(",")}`);
      const a = key(built.ixs);
      const b = key(alt.ixs);
      row.sameKeys = a.length === b.length && a.every((x, i) => x === b[i]);
      if (!row.sameKeys) row.keyDiff = a.flatMap((x, i) => (x === b[i] ? [] : [i])).slice(0, 4);
      const t1 = Number(built.tokens);
      const t2 = Number(alt.tokens);
      row.tokensPct = t1 > 0 ? Math.round(((t2 - t1) / t1) * 10_000) / 100 : null;
      row.ok = row.sameKeys === true;
    }
  } catch (e) {
    row.ok = false;
    row.error = e instanceof Error ? e.message.slice(0, 200) : String(e);
  }
  await appendFile(EVENT_BUILD_LOG, JSON.stringify(row) + "\n").catch(() => undefined);
}
