import { isSolLikeQuoteMint, PUMP_SDK, pumpIdl } from "@pump-fun/pump-sdk";
import { pumpAmmJson } from "@pump-fun/pump-swap-sdk";

// AMM and router programs whose swaps the copier follows besides the pump curve. A tx that invokes one
// may move a coin the curve events do not show, so its balances are read too.
export const PUMP_AMM_ID = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";
const SWAP_PROGRAMS = [
  PUMP_AMM_ID, // PumpSwap
  "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4", // Jupiter v6
  "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8", // Raydium AMM v4
  "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C", // Raydium CPMM
  "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK", // Raydium CLMM
  "LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj", // Raydium LaunchLab
  "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo", // Meteora DLMM
  "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG", // Meteora DAMM v2
  "Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB", // Meteora pools
  "dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN", // Meteora DBC
  "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc", // Orca Whirlpool
  // Terminals / aggregators copy wallets actually first-buy through. A miss here means the later
  // pump-program add is skipped as "already holds it".
  "FLASHX8DrLbgeR8FcfNV1F5krxYcYMUdBkrP1EPBtxB9", // Axiom
  "GMgnVFR8Jb39LoXsEVzb3DvBy3ywCmdmJquHUy1Lrkqb", // GMGN
  "6m2CDdhRgxpH4WjvdzxAYbGxwdGUz5MziiL5jek2kBma", // OKX DEX router
  "proVF4pMXVaYqmy4NjniPh4pqKNfMmsihgd4wdkCX3u", // OKX DEX router v2
  "DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH", // DFlow v4
  "T1TANpTeScyeqVzzgNViGDNrkQ6qHz9KrSBS4aNXvGT", // Titan
  "term9YPb9mzAsABaqN71A4xdbxHmpBNZavpBiQKZzN3", // terminal router
  "6Vo3245eszAb5wuqEMw8mGdbfRUdKbHhDHP5LcaGuTAB", // terminal router
];
// Short names for the copy-skip log's venue; any other program shows as its first 8 characters.
const VENUES: Record<string, string> = {
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P": "pump",
  [PUMP_AMM_ID]: "pumpswap",
  JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4: "jupiter",
  LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj: "launchlab",
  dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN: "meteora-dbc",
  FLASHX8DrLbgeR8FcfNV1F5krxYcYMUdBkrP1EPBtxB9: "axiom",
  GMgnVFR8Jb39LoXsEVzb3DvBy3ywCmdmJquHUy1Lrkqb: "gmgn",
};
// Plumbing every tx invokes: not a venue.
const PLUMBING = /^(ComputeBudget111111111111111111111111111111|11111111111111111111111111111111|ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL|TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA|TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb|MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr)$/;

/** The programs the tx called at the top level, named where known: where a copied wallet traded. */
/** The pump curve program ran anywhere in the tx, also under a router (Axiom, GMGN, Jupiter invoke it at depth 2+). */
export function touchesCurve(logs: string[]): boolean {
  return logs.some((line) => /^Program 6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P invoke \[\d+\]$/.test(line));
}

export function venueOf(logs: string[]): string {
  const ids = new Set<string>();
  for (const line of logs) {
    const m = /^Program (\w+) invoke \[1\]$/.exec(line);
    if (m && !PLUMBING.test(m[1]!)) ids.add(m[1]!);
  }
  return [...ids].map((id) => VENUES[id] ?? id.slice(0, 8)).join(",") || "?";
}

type BalanceRow = { owner?: string; mint: string; uiTokenAmount: { amount: string; decimals?: number } };
/** The parts of a pushed (jsonParsed) tx balanceBuys reads. */
export type BalanceTx = {
  transaction: { message: { accountKeys: { pubkey: string; signer: boolean }[] } };
  meta: { fee?: number; preBalances?: number[]; postBalances?: number[]; preTokenBalances?: BalanceRow[] | null; postTokenBalances?: BalanceRow[] | null } | null;
};
// What W must have spent beyond the network fee: more than a token account's rent (~0.002 SOL), so a transfer
// in whose account W paid for is not a buy.
const BUY_MIN_LAMPORTS = 5_000_000;
// A sell's SOL back must beat one token account's rent refund (2_039_280 lamports, an emptied account closed).
const SELL_MIN_LAMPORTS = 2_100_000;

/**
 * Coins W bought in this tx by its balances alone: its balance of a coin went up while it spent SOL (or wSOL, or a
 * stablecoin). Catches a buy on a venue the log checks do not know. A coin sent in with nothing paid (3zoRA2's
 * earlier tokens, paid by another account) is not a buy. notCoins: SOL, stables and the like (lib/jupiter's NOT_COINS).
 */
export function balanceBuys(tx: BalanceTx, W: string, notCoins: ReadonlySet<string>): string[] {
  const meta = tx.meta;
  if (!meta) return [];
  const sum = (rows: BalanceRow[] | null | undefined, keep: (mint: string) => boolean) => {
    const out = new Map<string, bigint>();
    // decimals 0: an NFT or a receipt token, never a coin to copy.
    for (const b of rows ?? []) if (b.owner === W && keep(b.mint) && b.uiTokenAmount.decimals !== 0) out.set(b.mint, (out.get(b.mint) ?? 0n) + BigInt(b.uiTokenAmount.amount));
    return out;
  };
  const coin = (mint: string) => !notCoins.has(mint);
  const pre = sum(meta.preTokenBalances, coin);
  const post = sum(meta.postTokenBalances, coin);
  const bought = [...post].filter(([mint, amount]) => amount > (pre.get(mint) ?? 0n)).map(([mint]) => mint);
  if (bought.length === 0) return [];
  // Money out: any drop in SOL, stables or staked SOL it holds, or lamports past the fee it paid.
  const moneyPre = sum(meta.preTokenBalances, (m) => notCoins.has(m));
  const moneyPost = sum(meta.postTokenBalances, (m) => notCoins.has(m));
  const paidToken = [...moneyPre].some(([mint, amount]) => amount > (moneyPost.get(mint) ?? 0n));
  const me = tx.transaction.message.accountKeys.findIndex((k) => k.pubkey === W);
  const lamports = me >= 0 ? (meta.preBalances?.[me] ?? 0) - (meta.postBalances?.[me] ?? 0) - (me === 0 ? (meta.fee ?? 0) : 0) : 0;
  return paidToken || lamports > BUY_MIN_LAMPORTS ? bought : [];
}

/**
 * W traded a coin in this tx by its balances: a buy (balanceBuys) or any coin of its going down (a sell, also
 * on a venue the log checks do not know).
 */
export function balanceTraded(tx: BalanceTx, W: string, notCoins: ReadonlySet<string>): boolean {
  if (balanceBuys(tx, W, notCoins).length > 0) return true;
  const meta = tx.meta;
  if (!meta) return false;
  const held = (rows: BalanceRow[] | null | undefined) => {
    const out = new Map<string, bigint>();
    for (const b of rows ?? []) if (b.owner === W && !notCoins.has(b.mint)) out.set(b.mint, (out.get(b.mint) ?? 0n) + BigInt(b.uiTokenAmount.amount));
    return out;
  };
  const post = held(meta.postTokenBalances);
  if (![...held(meta.preTokenBalances)].some(([mint, amount]) => amount > (post.get(mint) ?? 0n))) return false;
  // A sell only when money came back: SOL (past an emptied token account's rent refund), wSOL or a stable up. A plain
  // transfer out (to its own second wallet, a CEX) is not a sell: read as one, it closed our copy early (review).
  const money = (rows: BalanceRow[] | null | undefined) => {
    const out = new Map<string, bigint>();
    for (const b of rows ?? []) if (b.owner === W && notCoins.has(b.mint)) out.set(b.mint, (out.get(b.mint) ?? 0n) + BigInt(b.uiTokenAmount.amount));
    return out;
  };
  const moneyPost = money(meta.postTokenBalances);
  const gotToken = [...moneyPost].some(([mint, amount]) => amount > (money(meta.preTokenBalances).get(mint) ?? 0n));
  const me = tx.transaction.message.accountKeys.findIndex((k) => k.pubkey === W);
  const lamports = me >= 0 ? (meta.postBalances?.[me] ?? 0) - (meta.preBalances?.[me] ?? 0) + (me === 0 ? (meta.fee ?? 0) : 0) : 0;
  // A coin of its going up too: a coin-to-coin swap (sold A for B on an unlisted venue).
  const pre = held(meta.preTokenBalances);
  const coinUp = [...post].some(([mint, amount]) => amount > (pre.get(mint) ?? 0n));
  // Lamports back past an emptied account's rent refund (0.00204 SOL): a dust sell of a dead coin (0.002 SOL) counts.
  return gotToken || coinUp || lamports > SELL_MIN_LAMPORTS;
}
const SWAP_INVOKE = new RegExp(`^Program (${SWAP_PROGRAMS.join("|")}) invoke`);
// PumpSwap trades decode from their log events (logDeltas), and so do the terminal routers' pump trades (their own
// invoke is only a wrapper): none of them needs the tx read or the stream wait. A Jupiter, Raydium... leg inside a
// router still invokes that program, which matches here.
const LOG_DECODED = new Set([PUMP_AMM_ID, "term9YPb9mzAsABaqN71A4xdbxHmpBNZavpBiQKZzN3", "6Vo3245eszAb5wuqEMw8mGdbfRUdKbHhDHP5LcaGuTAB"]);
const OFF_LOG_INVOKE = new RegExp(`^Program (${SWAP_PROGRAMS.filter((p) => !LOG_DECODED.has(p)).join("|")}) invoke`);
// Helius onLogs drops the rest of a fat router tx: no Buy line, no events, so the first fill was missed.
const LOG_TRUNCATED = /log truncated/i;

/** Helius cut the logs (a big tx): the curve events in them may be partial. */
export function logsTruncated(logs: string[]): boolean {
  return logs.some((line) => LOG_TRUNCATED.test(line));
}

/** A trade worth looking at: a pump curve buy/sell, a swap through the programs above, or truncated logs. */
export function isTradeTx(logs: string[]): boolean {
  return logs.some((line) => LOG_TRUNCATED.test(line) || /Instruction: (Buy|Sell)/.test(line) || SWAP_INVOKE.test(line));
}

/** The tx also swaps somewhere the log events do not cover (Jupiter, Raydium, Axiom...), so they may miss a coin. */
export function swapsOffCurve(logs: string[]): boolean {
  return logs.some((line) => LOG_TRUNCATED.test(line) || OFF_LOG_INVOKE.test(line));
}

const TRADE_EVENT = Buffer.from(pumpIdl.events.find((ev) => ev.name === "TradeEvent")!.discriminator);
const AMM_BUY = Buffer.from(pumpAmmJson.events.find((ev) => ev.name === "BuyEvent")!.discriminator);
const AMM_SELL = Buffer.from(pumpAmmJson.events.find((ev) => ev.name === "SellEvent")!.discriminator);

/**
 * Token change for wallet W per mint (pump curve TradeEvent) and per pool (PumpSwap Buy/SellEvent),
 * and the trade's chain time in ms, from the log lines: no RPC call. Empty when W made no pump trade
 * here (a Jupiter or Raydium swap, or events cut from long logs): the caller reads the tx then.
 */
/** A pump curve TradeEvent, as decoded: a copied buy's curve state right after it (Fix B shadow, lib/trade.ts). */
export type CurveEvent = ReturnType<typeof PUMP_SDK.decodeTradeEventBc>;

export function logDeltas(
  logs: string[],
  W: string,
): {
  deltas: Map<string, number>;
  pools: Map<string, number>;
  /** SOL lamports W paid (+) or got (−) per mint (curve) and per pool (PumpSwap): its price, beside the tokens. */
  sol: Map<string, number>;
  poolSol: Map<string, number>;
  /**
   * The curve's price right after W's trade, SOL per token (6 decimals), per mint: the event's virtual
   * reserves.
   */
  post: Map<string, number>;
  /** That buy's whole event, per mint (same rule as post): the curve as it left it. */
  events: Map<string, CurveEvent>;
  /** Quote coins of non-SOL curves W bought on: the route it paid through, not a coin it bought. */
  routes: Set<string>;
  at: number;
} {
  // BigInt: raw u64 amounts can pass 2^53. Callers only use the sign.
  const sum = new Map<string, bigint>();
  // PumpSwap events name the pool, not the coin: the caller maps pool -> coin (one cached read per pool).
  const pools = new Map<string, bigint>();
  const sol = new Map<string, bigint>();
  const poolSol = new Map<string, bigint>();
  const post = new Map<string, number>();
  const events = new Map<string, CurveEvent>();
  const routes = new Set<string>();
  let at = 0;
  const add = (map: Map<string, bigint>, key: string, d: bigint, ts: { toString(): string }) => {
    map.set(key, (map.get(key) ?? 0n) + d);
    at = Math.max(at, Number(ts.toString()) * 1000);
  };
  for (const line of logs) {
    if (!line.startsWith("Program data: ")) continue;
    const data = Buffer.from(line.slice("Program data: ".length), "base64");
    if (data.length < 8) continue;
    const tag = data.subarray(0, 8);
    try {
      if (tag.equals(TRADE_EVENT)) {
        const ev = PUMP_SDK.decodeTradeEventBc(data.subarray(8));
        if (ev.user.toBase58() !== W) continue;
        const amount = BigInt(ev.tokenAmount.toString());
        add(sum, ev.mint.toBase58(), ev.isBuy ? amount : -amount, ev.timestamp);
        // SOL paid, and the price it left the curve at, only for a curve priced in SOL.
        const solQuoted = !ev.quoteMint || isSolLikeQuoteMint(ev.quoteMint);
        if (!solQuoted && ev.isBuy) routes.add(ev.quoteMint!.toBase58());
        if (solQuoted) {
          const lamports = BigInt(ev.solAmount.toString());
          add(sol, ev.mint.toBase58(), ev.isBuy ? lamports : -lamports, ev.timestamp);
          // Its last buy of the coin in this tx wins: the price its buy left the curve at. Sells are left out: a buy
          // then a partial sell in one tx would set the price after the sell, too low for COPY_GAP_FROM=post's cap.
          const vSol = Number(ev.virtualSolReserves.toString()) / 1e9;
          const vTok = Number(ev.virtualTokenReserves.toString()) / 1e6;
          if (ev.isBuy && vSol > 0 && vTok > 0) {
            post.set(ev.mint.toBase58(), vSol / vTok);
            events.set(ev.mint.toBase58(), ev);
          }
        }
      } else if (tag.equals(AMM_BUY)) {
        const ev = PUMP_SDK.decodeBuyEventAmm(data.subarray(8));
        if (ev.user.toBase58() === W) {
          add(pools, ev.pool.toBase58(), BigInt(ev.baseAmountOut.toString()), ev.timestamp);
          add(poolSol, ev.pool.toBase58(), BigInt(ev.quoteAmountIn.toString()), ev.timestamp);
        }
      } else if (tag.equals(AMM_SELL)) {
        const ev = PUMP_SDK.decodeSellEventAmm(data.subarray(8));
        if (ev.user.toBase58() === W) {
          add(pools, ev.pool.toBase58(), -BigInt(ev.baseAmountIn.toString()), ev.timestamp);
          add(poolSol, ev.pool.toBase58(), -BigInt(ev.quoteAmountOut.toString()), ev.timestamp);
        }
      }
    } catch {
      // an event from a layout this SDK cannot read: the tx read covers it
    }
  }
  const toNum = (m: Map<string, bigint>) => new Map([...m].map(([k, d]) => [k, Number(d)]));
  return { deltas: toNum(sum), pools: toNum(pools), sol: toNum(sol), poolSol: toNum(poolSol), post, events, routes, at };
}

