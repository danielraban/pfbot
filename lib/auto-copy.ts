// Copy trading: reading a copied wallet's txs (stream first, RPC as fallback), its fill, and turning its first buy into ours.
import { appendJsonl, appendLog, type Engine, today, type Watched } from "./auto-engine";
import { type PushedTx, signers, streamHas, streamUp, streamWallets } from "./tx-stream";
import { envSettings, gatekeeperReads, heliusRpc, settings } from "./env";
import { balanceTraded, type BalanceTx, type CurveEvent, isTradeTx, logDeltas, logsTruncated, PUMP_AMM_ID, swapsOffCurve, touchesCurve, venueOf } from "./copy-logs";
import { NOT_COINS } from "./jupiter";
import { curveEarly, DEFAULT_CU_LIMIT, poolEarly, PUMP_FEE_GUESS, rawPrice, rpcConnection, TIP_ACCOUNTS } from "./trade";
import { copyBuySol, fillCapUsd, redExitDue, stablesPaid, USD_STABLES } from "./cost";
import { bookRow, buyBlocked, cloneWave, gateAndBuy, HAND_SKIP_MS, launchedAt, startRecording } from "./auto";
import { check } from "./auto-exits";
import { recheckVerdict } from "./copy-recheck";
import { archivedLaunch, curveCap, lastCapSol, curveCapSol, dexFlows, launchByMint, openCurveCapSol, quotedInOther, tokenNames } from "./tape";
import { solUsd, solUsdNow } from "./sol-price";
import { copyMaxAge, saveWallets, walletMinSol, walletMinAgeSec } from "./auto-wallets";
import { Connection, type ParsedTransactionWithMeta, PublicKey } from "@solana/web3.js";
import { SOL_MINT } from "./launches";
import { isRent, pctKnown } from "./auto-pure";
import { getAssociatedTokenAddressSync, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, unpackAccount } from "@solana/spl-token";
import { isSolLikeQuoteMint } from "@pump-fun/pump-sdk";
import { copyPaused, paperPct } from "./copy-book";
import { shadowGmgn } from "./gmgn-shadow";
import { setTimeout as sleep } from "node:timers/promises";
import { feeFor, onGatekeeper } from "./sender-url";
import { keptTrades } from "./chart-data";
import { activityRows, CHECK_COINS, type CheckRow, checkVerdict, latestCoins, type WalletCheck } from "./copy-check";
import { gmgn, gmgnBackoff, gmgnError } from "./gmgn";

// Every copied wallet's buy the bot did not copy, with the reason and venue (onCopyDeltas).
export const COPY_SKIPS = "data/copy-skips.jsonl";

// A pushed tx is kept this long for a log path that needs the whole tx after acting on its curve events: the
// read window (txDeltas: 1 s, then 0.8 s twice).
export const RECHECK_MIN_STOP_SEC = 30;

export const STREAM_KEEP_MS = 3_000;

/**
 * The stream's copy of this tx: kept already (within STREAM_KEEP_MS), else the push if it comes within `ms`.
 * "failed": the stream pushed it as failed. null: none (stream down, not watching W, or it missed it).
 */
export function streamCopy(e: Engine, W: string, signature: string, ms: number): Promise<PushedTx | "failed" | null> {
  const kept = e.streamTxs?.get(signature);
  if (kept && Date.now() - kept.at <= STREAM_KEEP_MS) return Promise.resolve(kept.tx);
  if (!streamUp() || !streamHas(W)) return Promise.resolve(null);
  return new Promise((done) => {
    const waiters: NonNullable<Engine["streamWaiters"]> = (e.streamWaiters ??= new Map());
    const finish = (tx: PushedTx | "failed" | null) => {
      clearTimeout(timer);
      const rest = (waiters.get(signature) ?? []).filter((f) => f !== finish);
      if (rest.length) waiters.set(signature, rest);
      else waiters.delete(signature);
      done(tx);
    };
    const timer = setTimeout(() => finish(null), ms);
    timer.unref?.();
    waiters.set(signature, [...(waiters.get(signature) ?? []), finish]);
  });
}

export const STREAM_SYNC_MS = 5_000;

/** First sight of a copied wallet's tx, from its logs or the tx stream: true once, false after. */
export function markSeen(e: Engine, key: string): boolean {
  if (e.copySeen.has(key)) return false;
  e.copySeen.add(key);
  // Oldest out (insert order), never all at once: a clear between a tx's logs and its stream copy let both copy it.
  if (e.copySeen.size > 5_000) for (const old of e.copySeen) {
    e.copySeen.delete(old);
    if (e.copySeen.size <= 4_000) break;
  }
  return true;
}

/** The tx stream (COPY_TX_STREAM) follows the copied wallets: same list, nothing happens. */
export function syncTxStream(e: Engine): void {
  const s = settings();
  // A Helius socket: on Gatekeeper when the boot choice puts Helius reads there (lib/env.ts gatekeeperReads).
  const url = s.copyTxStream && s.heliusKey ? (gatekeeperReads(envSettings()) ? onGatekeeper(heliusRpc(s.heliusKey)) : heliusRpc(s.heliusKey)).replace(/^http/, "ws") : null;
  const wallets = e.copy.filter((c) => c.copy && !c.disabled).map((c) => c.wallet);
  streamWallets(url, wallets, (tx) => onStreamTx(e, tx));
}

/** A copied wallet's tx from the stream: the same path as its logs, with the tx already in hand. */
export function onStreamTx(e: Engine, tx: PushedTx): void {
  // A failed tx: any log path waiting on it stops waiting (its RPC read finds the same failure).
  if (tx.transaction.meta?.err) {
    // Known failed: a log path waiting on it stops reading at once.
    for (const done of e.streamWaiters?.get(tx.signature) ?? []) done("failed");
    return;
  }
  for (const done of e.streamWaiters?.get(tx.signature) ?? []) done(tx);
  const copied = new Set(e.copy.filter((c) => c.copy && !c.disabled).map((c) => c.wallet));
  // Helius may leave logMessages out of a big tx: the truncated marker sends it down the balance read (the pushed tx).
  const logs = tx.transaction.meta?.logMessages ?? ["Program log: log truncated"];
  // Not a trade by its logs (a venue SWAP_PROGRAMS does not list): still a buy or sell when its balances say so, read
  // from the tx in hand (no call). onCopyTx then finds no curve events and reads the same balances (txDeltas).
  // ponytail: the stream only; with COPY_TX_STREAM off such a buy is still missed (reading every tx costs credits).
  const trade = isTradeTx(logs);
  for (const W of signers(tx, copied)) {
    if (!trade && !balanceTraded(tx.transaction as unknown as BalanceTx, W, NOT_COINS)) continue;
    const key = `${W}:${tx.signature}`;
    const stats = e.copy.find((c) => c.wallet === W);
    if (!stats) continue;
    // Its logs got here first: their path is running and may need this whole tx (onCopyTx's read): keep it for that.
    if (!markSeen(e, key)) {
      keepStreamTx(e, tx);
      continue;
    }
    e.copyConn ??= rpcConnection();
    void onCopyTx(e, e.copyConn, W, stats, tx.signature, logs, Date.now(), tx.slot, tx);
  }
}

/** Kept STREAM_KEEP_MS for a log path that acted first. Re-pushed: moved to the back, so the oldest stay in front. */
export function keepStreamTx(e: Engine, tx: PushedTx): void {
  const kept = (e.streamTxs ??= new Map());
  kept.delete(tx.signature);
  kept.set(tx.signature, { tx, at: Date.now() });
  // Oldest first (insert order): drop while the front is past its time, so a push usually costs one check.
  const now = Date.now();
  for (const [sig, k] of kept) {
    if (now - k.at <= STREAM_KEEP_MS) break;
    kept.delete(sig);
  }
}

/**
 * A copy's cap at the wallet's price, kept from its buy (no tip in it, no live SOL price): unknown (0) clears an old one.
 * Pump mints only: the cap assumes pump's 1e9 supply, so any other coin's is unknown (its wallet's time stop, as before).
 */
export function setCopyCap(e: Engine, mint: string, capUsd: number | undefined): void {
  const caps = (e.copyCapOf ??= new Map());
  caps.delete(mint); // re-set at the back: insert order is buy order
  if (capUsd && capUsd > 0 && mint.endsWith("pump")) caps.set(mint, capUsd);
  // Oldest out: an open copy is among the newest few hundred buys.
  if (caps.size > 5_000) for (const old of caps.keys()) {
    caps.delete(old);
    if (caps.size <= 4_000) break;
  }
}

/** Moves a copy's kept cap from the wallet's price to our fill, once the fill is read (about 2 s after the buy). */
export function setFillCap(e: Engine, mint: string, gapPct: number): void {
  const cap = e.copyCapOf?.get(mint);
  if (cap) setCopyCap(e, mint, fillCapUsd(cap, gapPct));
}

/**
 * The one recheck of a copy skipped under COPY_MIN_CAP_USD (desk delay): one curve read, then the normal copy buy if
 * the cap is now in [min, 3x min]. No seenAt (COPY_MAX_LATE_MS); its price cap (COPY_MAX_GAP_PCT) is from the price it
 * was rechecked at, not the wallet's (past it by design). Free give-ups (sold out, taken) before the read.
 */
/** On the wallet's line and in COPY_SKIPS: the skip row said "rechecking", this is how it ended (kept past a restart). */
function recheckSay(e: Engine, W: string, stats: Watched, tr: Watched["trades"][number], mint: string, symbol: string) {
  return (what: string) => {
    // The wallet's live entry when it still has one (removed and re-added meanwhile: the old object is off the desk).
    const now = e.copy.find((c) => c.wallet === W) ?? stats;
    now.last = what;
    tr.note = what;
    appendJsonl(COPY_SKIPS, { at: Date.now(), day: today(), wallet: W, mint, symbol, reason: what, recheck: true });
  };
}

export async function recheckCopy(e: Engine, W: string, stats: Watched, mint: string, symbol: string, copiedAt: number, skippedAt: number, tr: Watched["trades"][number], bought: { slot: number; delta: number }): Promise<void> {
  const say = recheckSay(e, W, stats, tr, mint, symbol);
  const after = Math.round((Date.now() - skippedAt) / 1000);
  // The wallet as it is now, not as it was at the skip: removed or disabled meanwhile, no copy (its sells are no longer watched).
  const live = e.copy.find((c) => c.wallet === W);
  if (!settings().autoBuy || !live?.copy || live.disabled) return say(`rechecked ${symbol} after ${after} s: not copied (AUTO_BUY off, or wallet no longer copied)`);
  const blocked = buyBlocked(mint);
  if (blocked) return say(`rechecked ${symbol} after ${after} s: ${blocked.replace(/^auto: /, "")}`);
  const taken = Boolean(e.boughtMints?.has(mint) || e.positions.has(mint) || e.pending.has(mint) || e.copyInFlight.has(mint));
  // Sell-outs are stamped on chain time, like copiedAt: one after the skipped buy means it left the coin.
  const soldOut = (e.copySoldOutAt?.get(`${W}:${mint}`) ?? 0) > copiedAt;
  const minCapUsd = settings().copyMinCapUsd;
  const free = recheckVerdict({ capUsd: 1, minCapUsd: 1, soldOut, taken });
  if (free !== "buy") return say(`rechecked ${symbol} after ${after} s: ${free}`);
  // An RPC error is not "left its curve": said as what it is (the one recheck is spent either way).
  let curve: Awaited<ReturnType<typeof curveCap>>;
  try {
    curve = await curveCap(mint);
  } catch (err) {
    return say(`rechecked ${symbol} after ${after} s: curve read failed (${err instanceof Error ? err.message.slice(0, 80) : "error"})`);
  }
  let flow: Awaited<ReturnType<typeof dexFlows>>[number] | undefined;
  let capUsd: number | null = null;
  if (curve && !curve.quote) capUsd = curve.cap * (solUsdNow() || (await solUsd()));
  else if (curve?.quote) {
    // Graduated, mayhem and off-pump coins stay refused: a graduated cap sits over the 3x-min band anyway, and
    // DexScreener lags new pools.
    flow = (await dexFlows([mint]).catch(() => [])).find((f) => f.mint === mint);
    capUsd = flow?.capUsd ?? null;
  }
  const verdict = recheckVerdict({ capUsd, minCapUsd, maxCapUsd: settings().copyMaxCapUsd, soldOut: false, taken: false });
  if (verdict !== "buy") return say(`rechecked ${symbol} after ${after} s: ${verdict}`);
  // The gates the skip ran before (the cap skip is early and free), now, for a coin back in the band only.
  if (e.cantBuy.has(mint) || Date.now() - (e.noRouteAt?.get(mint) ?? 0) < NO_ROUTE_WAIT_MS) return say(`rechecked ${symbol} after ${after} s: no route to buy it`);
  const maxAgeMin = copyMaxAge(e);
  const minAgeSec = walletMinAgeSec(e, W);
  if (maxAgeMin > 0 || minAgeSec > 0) {
    const archived = archivedLaunch(mint);
    const dated = archived ? undefined : (flow ?? (await dexFlows([mint]).catch(() => [])).find((f) => f.mint === mint));
    const born = archived ? launchedAt(archived) : dated?.createdAt;
    if (maxAgeMin > 0 && (!born || (Date.now() - born) / 60_000 > maxAgeMin)) return say(`rechecked ${symbol} after ${after} s: ${born ? `${Math.round((Date.now() - born) / 60_000)} min old` : "launch time unknown"} (copies only under ${maxAgeMin} min)`);
    if (minAgeSec > 0 && born && Date.now() - born < minAgeSec * 1000) return say(`rechecked ${symbol} after ${after} s: ${Math.round((Date.now() - born) / 1000)} s old (copies only coins ${minAgeSec}s+ old)`);
    const wave = cloneWave(mint, archived?.symbol || dated?.symbol || symbol);
    if (wave) return say(`rechecked ${symbol} after ${after} s: ${wave}`);
  }
  const reentryMin = settings().copyReentryMin;
  if (reentryMin > 0) {
    const history = await lastTradeAt(W, mint, bought.slot, REENTRY_READ_MS, bought.delta, copiedAt);
    if (history?.held) return say(`rechecked ${symbol} after ${after} s: it already held it (an add, not its first buy)`);
    if (history?.at && Date.now() - history.at < reentryMin * 60_000) return say(`rechecked ${symbol} after ${after} s: it traded this coin ${Math.round((Date.now() - history.at) / 60_000)} min ago (COPY_REENTRY_MIN ${reentryMin})`);
  }
  // Checked again after the read: a copy or another rule may have started meanwhile.
  if (e.boughtMints?.has(mint) || e.positions.has(mint) || e.pending.has(mint) || e.copyInFlight.has(mint)) return say(`rechecked ${symbol} after ${after} s: already bought or being bought`);
  if (handTradedRecently(e, mint)) return say(`rechecked ${symbol} after ${after} s: you traded it by hand in the last day`);
  // A quoted curve's cap came from DexScreener (can lag): never judged low-cap.
  const row = await buyLate(e, W, mint, symbol, capUsd, tr.sol, copiedAt, { capUnsure: !!curve?.quote });
  say(`rechecked ${symbol} after ${after} s at $${((capUsd ?? 0) / 1000).toFixed(1)}k: ${row ? `${row.ok ? "copied" : "not copied"}: ${row.note}` : "not copied: a limit (MAX_OPEN, daily loss) or another buy stopped it"}`);
}

/**
 * A copy refused for its price gap (COPY_MAX_GAP_PCT past the wallet's) gets one more try after the desk's recheck delay.
 * The buy path prices it afresh against the wallet's own entry, so it buys only if the price came back inside the gap.
 * The gates it passed at the skip (age, clone wave, re-entry) are not read again; the ones that move are.
 */
export async function recheckGap(e: Engine, W: string, stats: Watched, mint: string, symbol: string, copiedAt: number, skippedAt: number, tr: Watched["trades"][number], entry: { solPerToken: number; postSolPerToken?: number }): Promise<void> {
  const say = recheckSay(e, W, stats, tr, mint, symbol);
  const after = Math.round((Date.now() - skippedAt) / 1000);
  const live = e.copy.find((c) => c.wallet === W);
  if (!settings().autoBuy || !live?.copy || live.disabled) return say(`rechecked ${symbol} after ${after} s (gap): not copied (AUTO_BUY off, or wallet no longer copied)`);
  const blocked = buyBlocked(mint);
  if (blocked) return say(`rechecked ${symbol} after ${after} s (gap): ${blocked.replace(/^auto: /, "")}`);
  if (e.boughtMints?.has(mint) || e.positions.has(mint) || e.pending.has(mint) || e.copyInFlight.has(mint)) return say(`rechecked ${symbol} after ${after} s (gap): already bought or being bought`);
  if ((e.copySoldOutAt?.get(`${W}:${mint}`) ?? 0) > copiedAt) return say(`rechecked ${symbol} after ${after} s (gap): the wallet sold out of it`);
  if (handTradedRecently(e, mint)) return say(`rechecked ${symbol} after ${after} s (gap): you traded it by hand in the last day`);
  // Its cap now, for the buy row and COPY_MAX_CAP_USD; the price check itself is the buy path's.
  let capUsd: number | null = null;
  try {
    const curve = await curveCap(mint);
    if (curve && !curve.quote) capUsd = curve.cap * (solUsdNow() || (await solUsd()));
  } catch {
    // No cap: the buy path still prices it.
  }
  const maxCapUsd = settings().copyMaxCapUsd;
  if (maxCapUsd > 0 && capUsd != null && capUsd > maxCapUsd) return say(`rechecked ${symbol} after ${after} s (gap): cap $${Math.round(capUsd).toLocaleString()} now (copies only under $${maxCapUsd.toLocaleString()})`);
  const row = await buyLate(e, W, mint, symbol, capUsd, tr.sol, copiedAt, { entry });
  say(`rechecked ${symbol} after ${after} s (gap): ${row ? `${row.ok ? "copied" : "not copied"}: ${row.note}` : "not copied: a limit (MAX_OPEN, daily loss) or another buy stopped it"}`);
}

/**
 * A copy bought after the wallet's buy (a recheck, or Check wallet trades): copy rule, copy exits, and at least a
 * RECHECK_MIN_STOP_SEC time stop (e.rechecked). The buy row, or undefined when a limit stopped it before the buy step.
 */
async function buyLate(e: Engine, W: string, mint: string, symbol: string, capUsd: number | null, theirSol: number | undefined, copiedAt: number, opts: { entry?: { solPerToken: number; postSolPerToken?: number }; capUnsure?: boolean } = {}) {
  const { entry, capUnsure } = opts;
  e.copyInFlight.set(mint, W);
  const asked = Date.now();
  // Its price cap: the price it was rechecked at (SOL per token, the copy gate's 6-decimal footing) +
  // COPY_MAX_GAP_PCT, as a first-buy copy's.
  const usd = solUsdNow() || (await solUsd());
  if (entry) e.theirEntry?.set(mint, { wallet: W, solPerToken: entry.solPerToken, ...(entry.postSolPerToken ? { postSolPerToken: entry.postSolPerToken } : {}) });
  else if (capUsd && usd > 0) e.theirEntry?.set(mint, { wallet: W, solPerToken: capUsd / usd / 1e9 });
  // ponytail: never pruned; a few rechecks a day.
  (e.rechecked ??= new Set()).add(mint);
  try {
    await gateAndBuy(e, { mint, symbol, warnings: [] }, { capUsd: capUsd ?? 0, change: 0, rule: "copy", devBuySol: 0, copiedAt, copiedFrom: W, sol: copySol(theirSol, false), capUnsure });
  } finally {
    e.copyInFlight.delete(mint);
    if (!e.positions.has(mint) && !e.pending.has(mint)) e.theirEntry?.delete(mint);
  }
  return e.buys.find((b) => b.mint === mint && b.at >= asked && b.rule === "copy" && b.copiedFrom === W);
}

/**
 * A copy's size from what the wallet paid (copyBuySol). big: the COPY_BIG_BUY tier too; off for a recheck, which buys
 * minutes later at a moved price, where the big buy that justified the size is stale.
 */
function copySol(theirSol: number | null | undefined, big: boolean): string | undefined {
  const s = settings();
  return copyBuySol(theirSol, s.copySizePct, Number(s.maxBuySol), big ? { atSol: s.copyBigBuyAtSol, sol: s.copyBigBuySol } : undefined);
}

function handTradedRecently(e: Engine, mint: string): boolean {
  return Date.now() - (e.handTraded?.get(mint) ?? 0) < HAND_SKIP_MS;
}

/** Token change per mint for wallet W, read from the tx. Only for trades without curve events. */
/** streamed: the tx stream's copy, raced against every RPC try's wait (never waited for); "failed" ends the read. */
export async function txDeltas(conn: Connection, W: string, signature: string, pushed?: PushedTx, streamed?: Promise<PushedTx | "failed" | null>): Promise<{ deltas: Map<string, number>; sol: Map<string, number>; at: number } | "failed" | null> {
  // Pushed whole by the tx stream (COPY_TX_STREAM): nothing to read. Its keys are base58 strings, not PublicKeys:
  // String() below reads both.
  let tx = pushed ? (pushed.transaction as unknown as ParsedTransactionWithMeta) : null;
  // Seen at processed: confirmed lags about a second behind. Ask at 1s, then every 0.8s, at most
  // 3 calls (~2.6s): enough for a normal confirm, few credits on a dropped tx.
  // A tx or "failed" resolves the race; no stream copy (null) leaves each wait to run out as before.
  const fromStream = streamed?.then((t) => (t === "failed" ? t : t?.transaction.meta ? (t.transaction as unknown as ParsedTransactionWithMeta) : new Promise<never>(() => undefined)));
  for (let i = 0; i < 3 && !tx?.meta; i++) {
    const wait = new Promise<null>((done) => setTimeout(() => done(null), i === 0 ? 1_000 : 800));
    const got = await Promise.race(fromStream ? [wait, fromStream] : [wait]);
    if (got === "failed") return "failed";
    if (got?.meta) {
      tx = got;
      break;
    }
    tx = await conn.getParsedTransaction(signature, { maxSupportedTransactionVersion: 1, commitment: "confirmed" }).catch(() => null);
  }
  if (!tx?.meta) return null;
  if (!tx.transaction.message.accountKeys.some((k) => k.signer && String(k.pubkey) === W)) return null;
  const held = (rows: typeof tx.meta.postTokenBalances) => {
    const out = new Map<string, number>();
    for (const b of rows ?? []) {
      // SOL and stablecoins are what it paid with or sold for, never a coin to copy; nor an NFT (decimals 0).
      if (b.owner !== W || NOT_COINS.has(b.mint) || b.uiTokenAmount.decimals === 0) continue;
      out.set(b.mint, (out.get(b.mint) ?? 0) + Number(b.uiTokenAmount.amount));
    }
    return out;
  };
  const pre = held(tx.meta.preTokenBalances);
  const post = held(tx.meta.postTokenBalances);
  const out = new Map<string, number>();
  for (const mint of new Set([...pre.keys(), ...post.keys()])) out.set(mint, (post.get(mint) ?? 0) - (pre.get(mint) ?? 0));
  // What it paid (+) or got (−) in lamports, SOL and wSOL, when the tx trades one coin: its entry price for
  // COPY_MAX_GAP_PCT.
  const sol = new Map<string, number>();
  const coins = [...out.keys()].filter((mint) => out.get(mint) !== 0);
  const me = tx.transaction.message.accountKeys.findIndex((k) => String(k.pubkey) === W);
  const sum = (rows: typeof tx.meta.postTokenBalances, mint: string) =>
    (rows ?? []).filter((b) => b.owner === W && b.mint === mint).reduce((total, b) => total + Number(b.uiTokenAmount.amount), 0);
  // Paid in a USD stablecoin: its dollars at the cached SOL price (no read), on top of any SOL it paid. Paid in a
  // staked SOL (JitoSOL, mSOL, bSOL: not 1:1 with SOL): no price (left unknown).
  const tok = (rows: typeof tx.meta.postTokenBalances) => (rows ?? []).map((r) => ({ owner: r.owner, mint: r.mint, amount: r.uiTokenAmount.amount, decimals: r.uiTokenAmount.decimals }));
  const usdPaid = stablesPaid({ preTok: tok(tx.meta.preTokenBalances), postTok: tok(tx.meta.postTokenBalances) }, W);
  const usd = solUsdNow();
  const otherMoney = (usdPaid !== 0 && !(usd > 0)) || [...NOT_COINS].some((mint) => mint !== SOL_MINT && !USD_STABLES.has(mint) && sum(tx.meta!.preTokenBalances, mint) !== sum(tx.meta!.postTokenBalances, mint));
  if (coins.length === 1 && me >= 0 && !otherMoney) {
    // Less the network and priority fee when it paid them (fee payer, index 0), and what it paid that is not the
    // price: rent of accounts the tx created (its token account, ~0.002 SOL) and tips to Sender or Jito. Left in,
    // they raised its price ~6% on a 0.05 SOL buy and loosened COPY_MAX_GAP_PCT by as much.
    // ponytail: tips to other landing services (Nozomi, bloXroute) stay in; add their accounts if one shows up.
    const fee = me === 0 ? tx.meta.fee : 0;
    const keys = tx.transaction.message.accountKeys;
    let notPrice = 0;
    if (me === 0) {
      for (let i = 1; i < keys.length; i++) {
        const gain = tx.meta.postBalances[i]! - tx.meta.preBalances[i]!;
        // A new account only at rent size: a curve the same tx created (a dev's create-and-buy) holds the price too.
        // Rent exactly: (128 + data bytes) * 6960 lamports. A fee landing in an account a claim emptied (pump's creator
        // vault) is not rent, and is already in PUMP_FEE_GUESS.
        if (gain > 0 && ((tx.meta.preBalances[i] === 0 && gain <= RENT_MAX_LAMPORTS && isRent(gain)) || TIPS.has(String(keys[i]!.pubkey)))) notPrice += gain;
      }
    }
    const spent = tx.meta.preBalances[me]! - tx.meta.postBalances[me]! - fee + sum(tx.meta.preTokenBalances, SOL_MINT) - sum(tx.meta.postTokenBalances, SOL_MINT) + (usdPaid !== 0 ? (usdPaid / usd) * 1e9 : 0);
    // Never past zero: a sell (spent < 0) is left as it was.
    // Pump's fee (~1.25%) taken off a buy too: our side (buyNow's `ours`) and the curve events are fee-free.
    // ponytail: a router's own fee (Axiom, Jupiter, ~1%) stays in; it varies by router and is not in the tx's events.
    const paid = spent > 0 ? (spent - notPrice) / (1 + PUMP_FEE_GUESS) : spent;
    if (spent < 0 || paid > 0) sol.set(coins[0]!, paid);
    // Received with nothing paid past rent and tips: a transfer in (or an airdrop riding a tipped tx), not a buy. Left
    // in, it went on with no price, so no COPY_MIN_WALLET_SOL check, and copied a coin the wallet never bought (review).
    else if ((out.get(coins[0]!) ?? 0) > 0) out.delete(coins[0]!);
  }
  return { deltas: out, sol, at: (tx.blockTime ?? Date.now() / 1000) * 1000 };
}

// Rent of the accounts a buy creates (token account ~0.00204 SOL, pump's volume accumulator less): more is a price.
export const RENT_MAX_LAMPORTS = 5_000_000;

// Tip accounts whose lamports are no part of a copied wallet's price: Helius Sender's and Jito's.
export const TIPS = new Set([
  ...TIP_ACCOUNTS,
  "96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5",
  "HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe",
  "Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY",
  "ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49",
  "DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh",
  "ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt",
  "DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL",
  "3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT",
]);

// COPY_REENTRY_MIN's history read: past this the copy buys anyway, a slow RPC must not cost the entry.
export const REENTRY_READ_MS = 400;

// Signatures read per token account for COPY_REENTRY_MIN's history.
export const REENTRY_PAGE = 50;

// A wallet's buys this close together are one entry in pieces: the later piece is still its first buy.
export const SPLIT_ENTRY_MS = 60_000;

/**
 * When the wallet last traded this coin before the buy seen in slot (ms), from its token account's history
 * (both token programs, one call each, in parallel). at 0: never.
 */
export async function lastTradeAt(W: string, mint: string, slot: number, ms: number, boughtRaw: number, boughtAt: number): Promise<{ at: number; held: boolean } | null> {
  try {
    const owner = new PublicKey(W);
    const mintPk = new PublicKey(mint);
    const conn = rpcConnection();
    const programs = [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID];
    const atas = programs.map((program) => getAssociatedTokenAddressSync(mintPk, owner, true, program));
    // Same one call per program.
    const reads = atas.map((ata) => conn.getSignaturesForAddress(ata, { limit: REENTRY_PAGE }, "confirmed"));
    // Unread (behind slot, failed): not held, the history alone decides as before.
    const balance = conn
      .getMultipleAccountsInfo(atas, { commitment: "processed", minContextSlot: slot })
      .then((infos) => infos.reduce((sum, info, i) => sum + (info ? Number(unpackAccount(atas[i]!, info, programs[i]).amount) : 0), 0))
      .catch(() => 0);
    const read = Promise.all([Promise.all(reads), balance]).catch(() => null);
    const late = new Promise<null>((done) => setTimeout(() => done(null), ms).unref?.());
    const both = await Promise.race([read, late]);
    if (!both) return null;
    const [lists, now] = both;
    // Dust left after a sell-out (under 1% of this buy) is not a holding.
    const leftover = now - boughtRaw > boughtRaw * 0.01;
    // Failed transactions (a buy that missed on slippage) traded nothing.
    // ponytail: every signature on its token account counts, a dust transfer sent to it too (a spammer can make a
    // first buy read as a re-entry); telling them apart needs a tx read each, too slow on the buy path
    const times = lists
      .flat()
      // No blockTime (not finalized, or the node leaves it out): unknown, never counted as a recent trade.
      .filter((s) => s.slot < slot && !s.err && s.blockTime != null)
      .map((s) => s.blockTime! * 1000)
      .sort((a, b) => b - a);
    // Skip this entry's own earlier pieces (each under SPLIT_ENTRY_MS from the next): the trade before them
    // is the one that counts.
    // From the buy's own chain time, not now: our lag must not shrink the split-entry window.
    let edge = boughtAt;
    const start = edge;
    // Held only with a trade before this entry and no earlier pieces of it: the balance also holds those pieces,
    // their sizes unknown without tx reads. ponytail: a split add to an old holding then reads as an entry.
    for (const at of times) {
      if (edge - at > SPLIT_ENTRY_MS) return { at, held: leftover && edge === start };
      edge = at;
    }
    // Many trades, all pieces: a busy re-trader, not "never traded" (its oldest trade read). 10 that went through, or a
    // full raw page with at least one (failed ones dropped above could hide the rest). None that went through: failed
    // txs alone (often other wallets' bots) are no trade of its own, so it never traded.
    // ponytail: no sides without tx reads, so a sell-out and rebuy under 60 s apart reads as one entry
    const busy = times.length >= 10 || (times.length > 0 && lists.some((l) => l.length >= REENTRY_PAGE));
    return busy ? { at: times.at(-1)!, held: false } : { at: 0, held: false };
  } catch {
    return null;
  }
}

/** PumpSwap pool -> its coin. A pool's base mint never changes, so a lookup is kept for good. */
export const poolCoin = new Map<string, string>();

// Pool account layout: 8-byte discriminator, bump u8, index u16, creator, then base_mint. Checked against a
// live pool (DpTt69N9... -> 4vRRbUAt...pump); the SDK has no pool decoder to lean on.
export const POOL_BASE_MINT_OFFSET = 43;

/** PumpSwap pool -> its quote mint (right after base_mint), so a pool priced in another coin is not read as SOL. */
export const poolQuote = new Map<string, string>();

// Copies of coins Jupiter had no route for are skipped this long, then tried again.
export const NO_ROUTE_WAIT_MS = 2 * 60_000;

export async function poolCoins(conn: Connection, pools: string[]): Promise<Map<string, string>> {
  const missing = pools.filter((pool) => !poolCoin.has(pool));
  if (missing.length > 0) {
    const infos = await conn
      .getMultipleAccountsInfo(missing.map((pool) => new PublicKey(pool)), "processed")
      .catch(() => [] as null[]);
    infos.forEach((info, i) => {
      // Only a PumpSwap pool account: anything else at that address would map to the wrong coin.
      if (info && info.owner.toBase58() === PUMP_AMM_ID && info.data.length >= POOL_BASE_MINT_OFFSET + 32) {
        poolCoin.set(missing[i]!, new PublicKey(info.data.subarray(POOL_BASE_MINT_OFFSET, POOL_BASE_MINT_OFFSET + 32)).toBase58());
        if (info.data.length >= POOL_BASE_MINT_OFFSET + 64) poolQuote.set(missing[i]!, new PublicKey(info.data.subarray(POOL_BASE_MINT_OFFSET + 32, POOL_BASE_MINT_OFFSET + 64)).toBase58());
      }
    });
  }
  return new Map(pools.flatMap((pool) => (poolCoin.has(pool) ? [[pool, poolCoin.get(pool)!] as const] : [])));
}

export async function onCopyTx(
  e: Engine,
  conn: Connection,
  W: string,
  stats: Watched,
  signature: string,
  logs: string[],
  seenAt: number,
  slot: number,
  /** The whole tx, from the tx stream: an off-curve leg is read from it, not fetched. */
  pushed?: PushedTx,
): Promise<void> {
  // Cut logs (a big tx): a stream copy already kept gives the whole tx's logs (free).
  if (logsTruncated(logs)) {
    const kept = pushed ?? e.streamTxs?.get(signature)?.tx;
    const whole = kept?.transaction.meta?.logMessages;
    if (kept && whole && !logsTruncated(whole)) {
      pushed = kept;
      logs = whole;
    }
  }
  const fromLogs = logDeltas(logs, W);
  // PumpSwap legs name their pool: map it to its coin (cached; one read per new pool, at processed).
  let unresolved = false;
  if (fromLogs.pools.size > 0) {
    const coins = await poolCoins(conn, [...fromLogs.pools.keys()]);
    for (const [pool, d] of fromLogs.pools) {
      const mint = coins.get(pool);
      // A pool with SOL or a stablecoin as its base is not a coin trade to copy.
      if (mint && NOT_COINS.has(mint)) continue;
      if (mint) {
        fromLogs.deltas.set(mint, (fromLogs.deltas.get(mint) ?? 0) + d);
        // Its quote amount is SOL only on a SOL (or wSOL) pool.
        const quote = poolQuote.get(pool);
        if (quote && d > 0 && !NOT_COINS.has(quote) && !isSolLikeQuoteMint(new PublicKey(quote))) fromLogs.routes.add(quote);
        if (quote && isSolLikeQuoteMint(new PublicKey(quote))) {
          fromLogs.sol.set(mint, (fromLogs.sol.get(mint) ?? 0) + (fromLogs.poolSol.get(pool) ?? 0));
          // A copied buy on a SOL pool: its pool read starts now, beside the gates (poolEarly). Not for a coin the
          // buy would refuse on what is known here for free (held, bought before, a copy of it going out, another buy
          // going out, under COPY_MIN_WALLET_SOL, the wallet paused): a skip found later (an add, the gap) wastes one read.
          const paidSol = (fromLogs.poolSol.get(pool) ?? 0) / 1e9;
          const minSol = walletMinSol(e, W);
          if (
            d > 0 && stats.copy && settings().autoBuy && !e.buying && !e.positions.has(mint) && !e.boughtMints?.has(mint) && !e.copyInFlight.has(mint) &&
            !(minSol > 0 && paidSol < minSol) && !copyPaused(e.copyBook, W, { lossSol: settings().copyPauseLossSol, streak: settings().copyPauseStreak }, today())
          ) poolEarly(mint);
        }
      } else unresolved = true;
    }
  }
  // A buy whose SOL price the logs cannot give (a curve or pool priced in another coin): left to the tx read, which
  // has it, or the copy would run with no COPY_MIN_WALLET_SOL or COPY_MAX_GAP_PCT check.
  const unpriced = stats.copy ? [...fromLogs.deltas].filter(([m, d]) => d > 0 && !((fromLogs.sol.get(m) ?? 0) > 0)).map(([m]) => m) : [];
  for (const m of unpriced) fromLogs.deltas.delete(m);
  for (const m of fromLogs.routes) fromLogs.deltas.delete(m);
  // Where it traded and which tx, for the copy-skip log.
  const via = { sig: signature, logs };
  const curveLegs = fromLogs.deltas.size > 0 ? onCopyDeltas(e, W, stats, fromLogs.deltas, fromLogs.at || Date.now(), seenAt, slot, fromLogs.sol, fromLogs.post, via, fromLogs.events) : undefined;
  if (curveLegs && !unresolved && unpriced.length === 0 && !swapsOffCurve(logs)) return curveLegs;
  // Only txs that swap off the curve get here. The whole tx: pushed with this call, else the RPC read raced
  // against the stream's copy (kept or arriving; whichever is first, a missed stream tx adds no wait).
  const otherLegs = txDeltas(conn, W, signature, pushed, pushed ? undefined : streamCopy(e, W, signature, STREAM_KEEP_MS)).then((read) => {
    if (read === "failed") return; // failed on chain (stream): nothing traded, nothing missed
    if (!read) {
      if (!curveLegs) stats.last = `missed a trade: tx not readable within 3s ${new Date().toLocaleTimeString()}`;
      return;
    }
    for (const mint of [...fromLogs.deltas.keys(), ...fromLogs.routes]) read.deltas.delete(mint);
    return onCopyDeltas(e, W, stats, read.deltas, read.at, seenAt, slot, read.sol, undefined, via);
  });
  await Promise.all([curveLegs, otherLegs]);
}

// pump.fun's curve fee both ways plus some slippage, in %. ponytail: a flat estimate, not measured per trade.
export const PAPER_FEE_PCT = 2.5;

export const PAPER_LAG_MS = 1_300;

export const PAPER_OPEN_MAX = 500;

/**
 * Cap in SOL for the would-be copies: the pump curve (one RPC call), else DexScreener (free; graduated
 * coins, PumpSwap) converted at the SOL price. Null when neither knows the coin.
 */
export async function paperCap(mint: string): Promise<number | null> {
  const curve = await openCurveCapSol(mint);
  if (curve && curve > 0) return curve;
  const usd = solUsdNow() || (await solUsd());
  const cap = (await dexFlows([mint]).catch(() => [])).find((f) => f.mint === mint)?.capUsd;
  return cap && cap > 0 && usd > 0 ? cap / usd : null;
}

/** A watched wallet bought: price our would-be copy now (curve, else DexScreener). */
export function openPaper(e: Engine, W: string, mint: string, symbol: string): void {
  const key = `${W}:${mint}`;
  const open = e.paperOpen!;
  if (open.has(key)) return; // an add: the round trip is already open
  open.set(key, { cap: 0, at: Date.now(), symbol });
  shadowGmgn(e, mint, { wallet: W, paper: true, signalAt: Date.now() });
  if (open.size > PAPER_OPEN_MAX) open.delete(open.keys().next().value!);
  void sleep(PAPER_LAG_MS).then(() => paperCap(mint)).then((cap) => {
    const p = open.get(key);
    if (!p) return;
    if (cap && cap > 0) p.cap = cap;
    else open.delete(key);
  });
}

/** It sold out (or added, for COPY_ADD_EXIT wallets): close the would-be copy at the price now and log it. */
export function closePaper(e: Engine, W: string, mint: string): void {
  const key = `${W}:${mint}`;
  const p = e.paperOpen!.get(key);
  if (!p) return;
  e.paperOpen!.delete(key);
  if (!(p.cap > 0)) return; // its entry price never arrived
  void sleep(PAPER_LAG_MS).then(() => paperCap(mint)).then((exit) => {
    const s = settings();
    const size = Number(s.autoBuySol);
    // The buy's sized tip, and a full exit's: urgent, so always TIP_LAMPORTS.
    const fee = PAPER_FEE_PCT + (size > 0 ? ((feeFor(size, false, DEFAULT_CU_LIMIT, s).tipLamports + s.tipLamports) / 1e9 / size) * 100 : 0);
    const pct = exit ? paperPct(p.cap, exit, fee) : null;
    if (pct == null) return; // no price for it anywhere now
    const row = { kind: "paperCopy", at: Date.now(), wallet: W, mint, symbol: p.symbol, pct: Number(pct.toFixed(2)), entryCap: p.cap, exitCap: exit, holdSec: Math.round((Date.now() - p.at) / 1000) };
    appendLog(row);
    bookRow(e, { ...row, day: today() });
  });
}

/** What wallet W holds of a coin, from each trade the bot sees (first buy vs add, sell-outs, probes). */
export function recordHolding(e: Engine, W: string, mint: string, delta: number, copiedAt: number, sol?: Map<string, number>) {
  const key = `${W}:${mint}`;
  const minLamports = walletMinSol(e, W) * 1e9;
  const small = delta > 0 && minLamports > 0 && (sol?.get(mint) ?? Infinity) < minLamports;
  const bought = e.copyBought?.get(key) ?? 0;
  // Holdings so far from small buys only (a probe under COPY_MIN_WALLET_SOL): its next real buy is still its first.
  const smallOnly = e.copySmallOnly?.has(key) ?? false;
  if (delta > 0 && small && bought <= 0) (e.copySmallOnly ??= new Map()).set(key, copiedAt);
  else if (delta > 0 && !small) e.copySmallOnly?.delete(key);
  // Its entry: the first buy from zero, plus pieces within SPLIT_ENTRY_MS of it (649o buys in two ~20 s apart).
  const entryAt = bought > 0 ? e.copyEntryAt?.get(key) : delta > 0 ? copiedAt : undefined;
  if (bought + delta > 0) {
    e.copyBought?.set(key, bought + delta);
    if (entryAt != null) (e.copyEntryAt ??= new Map()).set(key, entryAt);
  } else {
    // Any sell leaving nothing we saw it hold: a holding from before we watched it counts too (dump-and-rebuy).
    if (delta < 0) (e.copySoldOutAt ??= new Map()).set(key, copiedAt);
    e.copyBought?.delete(key);
    e.copyEntryAt?.delete(key);
    e.copySmallOnly?.delete(key);
  }
  return { small, bought, smallOnly, entryAt };
}

export async function onCopyDeltas(
  e: Engine,
  W: string,
  stats: Watched,
  deltas: Map<string, number>,
  copiedAt: number,
  seenAt: number,
  /** Slot the copied trade was seen in: balance reads must be at least this fresh. */
  slot: number,
  /** Lamports it paid per mint, when the logs said (curve and PumpSwap): its entry price. */
  sol?: Map<string, number>,
  /** The curve's price right after its trade, SOL per token, per mint (COPY_GAP_FROM=post). */
  post?: Map<string, number>,
  /** The copied tx and where it traded: written with each skipped buy to COPY_SKIPS. */
  via?: { sig: string; logs: string[] },
  /** Its curve TradeEvent per mint, for the event-built buy's shadow check (curveEarly). */
  events?: Map<string, CurveEvent>,
): Promise<void> {
  for (const [mint, delta] of deltas) {
    if (delta === 0) continue;
    stats.seen++;
    // Name from the tape now; a coin not on the tape gets its name from Helius later, never before the buy.
    // Watch-only wallets keep the short mint: a Helius name lookup for every coin they touch adds up.
    const symbol = launchByMint(mint)?.symbol || mint.slice(0, 6);
    if (!launchByMint(mint)?.symbol && stats.copy) {
      void tokenNames([mint])
        .then((names) => {
          const named = names.get(mint)?.symbol;
          if (!named) return;
          const rec = e.rec.get(mint);
          if (rec) rec.symbol = named;
          const pos = e.positions.get(mint);
          if (pos) pos.symbol = named;
        })
        .catch(() => undefined);
    }
    stats.last = `${delta > 0 ? "bought" : "sold"} ${symbol} ${new Date().toLocaleTimeString()}`;
    const lamports = sol?.get(mint);
    // Cap when it traded: its curve buy's own price × pump's 1B supply, else the tape's last tick (which can be
    // minutes old: a tape row without PumpPortal trades keeps its creation cap). No RPC on the trade path.
    const postPrice = post?.get(mint);
    // Off the curve (or venue unknown), a curve tick on the tape is frozen from before graduation: pool ticks only.
    const offCurve = !via || !touchesCurve(via.logs);
    const capSol = (postPrice ? postPrice * 1e9 : null) ?? lastCapSol(mint, offCurve) ?? undefined;
    const tr: Watched["trades"][number] = { at: Date.now(), mint, symbol, side: delta > 0 ? "buy" : "sell", ...(lamports ? { sol: Math.abs(lamports) / 1e9 } : {}), ...(capSol ? { capSol } : {}), ...(stats.copy ? {} : { watch: true as const }) };
    stats.trades = keptTrades([tr, ...stats.trades], tr.at);
    // A trade keeps a Watch all wallet watching. Saved off the trade path, so a restart before the next sweep keeps it.
    if (stats.idleOff) {
      stats.idleOff = undefined;
      setImmediate(() => saveWallets(e));
    }
    // What the bot did with this trade: on the wallet's line and on the trade's row in the desk's copy log.
    const say = (what: string) => {
      stats.last = what;
      tr.note = what;
      // A copied wallet's buy not copied: kept on disk too, so a missed first buy can be traced afterwards. In the
      // background (appendJsonl); buys that reach the gate are in data/auto.jsonl already.
      if (stats.copy && delta > 0 && /^(skipped|ignored) /.test(what)) {
        const price = post?.get(mint) ?? (lamports && lamports > 0 ? rawPrice(BigInt(Math.round(lamports)), BigInt(Math.round(delta))) : null);
        appendJsonl(COPY_SKIPS, { at: Date.now(), day: today(), wallet: W, mint, symbol, reason: what, solPaid: lamports ? lamports / 1e9 : null, price, venue: via ? venueOf(via.logs) : null, sig: via?.sig ?? null });
      }
    };
    const key = `${W}:${mint}`;
    const { small, bought, smallOnly, entryAt } = recordHolding(e, W, mint, delta, copiedAt, sol);
    if (!stats.copy) {
      // Watch-only: what copying it would have earned. A full sell-out (or an add, where adds make us sell) closes it.
      if (delta > 0 && settings().copyAddExit.includes(W) && e.paperOpen!.has(key)) closePaper(e, W, mint);
      else if (delta > 0 && !small) openPaper(e, W, mint, symbol);
      else if (bought + delta <= 0) closePaper(e, W, mint);
    }
    if (delta > 0) {
      // Wallets not in COPY_ADD_EXIT are held through their adds, as a plain
      // copy. A re-entry after selling out is a new cycle.
      const held = e.positions.get(mint);
      if (held || e.pending.has(mint)) {
        // Only the wallet we copied this coin from can trigger the sell; another wallet buying the
        // same coin is just ignored (we already hold it).
        if (held?.rule === "copy" && (held.copiedFrom ?? W) === W && settings().copyAddExit.includes(W)) {
          say(`sold ${symbol} on its add ${new Date().toLocaleTimeString()}`);
          void check(e, held, "copy add");
        } else if (held?.rule === "copy" && (held.copiedFrom ?? W) === W) {
          say(`added to ${symbol}: holding ${new Date().toLocaleTimeString()}`);
        } else {
          say(`ignored ${symbol} (already held) ${new Date().toLocaleTimeString()}`);
        }
        continue;
      }
      if (!stats.copy || !settings().autoBuy) {
        // A watch-only buy needs no note: the trade's watch flag says it.
        if (stats.copy) tr.note = "not copied: AUTO_BUY is off";
        continue;
      }
      // Only a wallet's first buy of a coin is copied: never a coin the bot bought before (by any rule, or a
      // copy of another wallet), and never a buy by a wallet already holding it (an add, or a second piece).
      if (e.boughtMints?.has(mint)) {
        say(`skipped ${symbol}: bought before (only a first buy is copied)`);
        continue;
      }
      if (handTradedRecently(e, mint)) {
        say(`skipped ${symbol}: you traded it by hand in the last day`);
        continue;
      }
      // A piece of its entry (the first piece not copied: busy, or under COPY_MIN_WALLET_SOL) is still its first buy.
      if (bought > 0 && !smallOnly && !(entryAt != null && copiedAt - entryAt <= SPLIT_ENTRY_MS)) {
        say(`skipped ${symbol}: it already holds it (an add, not its first buy)`);
        (e.heldEarlier ??= new Map()).set(key, Date.now());
        continue;
      }
      // Held earlier (an add we skipped), then sold and bought back: a re-entry, not a first buy. Free: no read. After
      // the add check, so a wallet still holding is logged as an add, not as a buy back.
      if (Date.now() - (e.heldEarlier?.get(key) ?? 0) < HAND_SKIP_MS) {
        say(`skipped ${symbol}: it held this coin earlier (sold and bought back, not its first buy)`);
        continue;
      }
      if (small) {
        say(`skipped ${symbol}: it paid ${(sol!.get(mint)! / 1e9).toFixed(3)} SOL (copies only buys of ${walletMinSol(e, W)}+ SOL)`);
        continue;
      }
      // Free, so before the paid reads below. The cap is measured only for a pump.fun SOL coin (1e9 supply, 6
      // decimals: rawPrice's footing) whose price the trade shows.
      const minCapUsd = settings().copyMinCapUsd;
      const maxCapUsd = settings().copyMaxCapUsd;
      const theirPrice = post?.get(mint) ?? (lamports && lamports > 0 ? rawPrice(BigInt(Math.round(lamports)), BigInt(Math.round(delta))) : 0);
      const measurable = theirPrice > 0 && mint.endsWith("pump") && !quotedInOther(mint);
      // Cached SOL price only: no wait on the copy path. A measurable coin with no SOL price yet (a cold start, a failed
      // fetch) is skipped while either cap is on: an unknown USD cap must not pass a limit it might break.
      const usdNow = solUsdNow();
      if (measurable && !(usdNow > 0) && (minCapUsd > 0 || maxCapUsd > 0)) {
        say(`skipped ${symbol}: cap unknown, the SOL price has not loaded (a cap limit is on)`);
        continue;
      }
      const capAtTheirs = measurable ? theirPrice * 1e9 * usdNow : 0;
      if (minCapUsd > 0 && capAtTheirs > 0 && capAtTheirs < minCapUsd) {
        const later = e.copyRecheckSec ?? 0;
        const once = later > 0 && !(e.copyRechecked ??= new Set()).has(key);
        say(`skipped ${symbol}: cap $${Math.round(capAtTheirs).toLocaleString()} at the wallet's price (copies only coins at $${minCapUsd.toLocaleString()}+)${once ? `; rechecking in ${later} s` : ""}`);
        if (once) {
          // ponytail: one key per under-cap skip, never pruned; cleared past 5000 (a few a day in practice).
          if (e.copyRechecked!.size > 5_000) e.copyRechecked!.clear();
          e.copyRechecked!.add(key);
          const skippedAt = Date.now();
          setTimeout(() => void recheckCopy(e, W, stats, mint, symbol, copiedAt, skippedAt, tr, { slot, delta }).catch((err) => console.error("copy recheck failed:", err)), later * 1000).unref?.();
        }
        continue;
      }
      // COPY_MAX_CAP_USD: the same measured cap, from above. Not rechecked (a choice: a coin can dump back under it, but
      // a late buy of a big coin is the one this limit is for).
      if (maxCapUsd > 0 && capAtTheirs > maxCapUsd) {
        say(`skipped ${symbol}: cap $${Math.round(capAtTheirs).toLocaleString()} at the wallet's price (copies only coins under $${maxCapUsd.toLocaleString()})`);
        continue;
      }
      if (e.cantBuy.has(mint) || Date.now() - (e.noRouteAt?.get(mint) ?? 0) < NO_ROUTE_WAIT_MS) {
        say(`skipped ${symbol}: no route to buy it (Jupiter has none, or mayhem pool)`);
        continue;
      }
      // Price recording only past the free skips above (held, bought before, an add, small, no route): those buys
      // are never copied, and each recording costs a curve read.
      if (!e.positions.has(mint)) {
        // Cached price; only a cold start (before boot's fetch lands) waits for one.
        const usd = solUsdNow() || (await solUsd());
        // Tape rows are not priced (only held coins are), so their cap is the one from the create. Read the curve
        // once instead (one call per copied coin), after the recording starts and never before the buy.
        const fresh = !e.rec.has(mint);
        startRecording(e, { mint, symbol, rule: "copy", capUsd: 0, solUsd: usd, wallet: W });
        if (fresh && e.rec.has(mint)) {
          void curveCapSol(mint).then((sol) => {
            const cap = (sol ?? 0) * usd;
            const rec = e.rec.get(mint);
            if (!rec) return;
            rec.capUsdAtSignal = Math.round(cap);
          });
        }
      }
      // Only young coins: launch time from the 6h archive (no call), else one DexScreener read.
      // Unknown age is skipped too: a coin we never saw launch and DexScreener cannot date.
      const maxAgeMin = copyMaxAge(e);
      const gateStart = Date.now();
      const archived = archivedLaunch(mint);
      const archivedBorn = archived ? launchedAt(archived) : undefined;
      // COPY_MIN_AGE_SEC (or the wallet's own): too young is skipped like too old. Unknown launch time: only the max skips.
      const minAgeSec = walletMinAgeSec(e, W);
      const tooOld = (born: number | undefined): boolean => {
        const ageMin = born ? (Date.now() - born) / 60_000 : null;
        if (minAgeSec > 0 && ageMin != null && ageMin * 60 < minAgeSec) {
          say(`skipped ${symbol}: ${Math.round(ageMin * 60)} s old (copies only coins ${minAgeSec}s+ old)`);
          return true;
        }
        if (maxAgeMin <= 0 || (ageMin != null && ageMin <= maxAgeMin)) return false;
        say(`skipped ${symbol}: ${ageMin == null ? "launch time unknown" : `${Math.round(ageMin)} min old`} (copies only under ${maxAgeMin} min)`);
        return true;
      };
      // Dated by the archive: skipped before any history read is spent on it.
      if (archivedBorn != null && tooOld(archivedBorn)) continue;
      // The buy's curve read starts now, after the free skips above (no route, too old by the archive), while the
      // slower checks below run (COPY_REENTRY_MIN's history read, DexScreener's age, the pause): a pump trade the
      // logs decoded (curve or PumpSwap), a wallet not paused. Unused (one read wasted) if one of them skips it.
      // A sell-out the bot saw itself inside COPY_REENTRY_MIN decides it: no history read, no wait, no curve read.
      const reentryMin = settings().copyReentryMin;
      const soldOut = e.copySoldOutAt?.get(key) ?? null;
      if (reentryMin > 0 && soldOut != null && Date.now() - soldOut < reentryMin * 60_000) {
        say(`skipped ${symbol}: it sold out of this coin ${Math.round((Date.now() - soldOut) / 60_000)} min ago (COPY_REENTRY_MIN ${reentryMin})`);
        continue;
      }
      // One copy of a coin at a time: a second wallet's arriving mid-buy is skipped (before its curve read
      // starts, so it costs nothing), so it never takes the first's entry price (its cap) or in-flight mark.
      const inFlight = e.copyInFlight.get(mint);
      if (inFlight) {
        say(`skipped ${symbol}: a copy of it from ${inFlight === W ? "this wallet" : inFlight.slice(0, 4)} is going out`);
        continue;
      }
      const pausedNow = copyPaused(e.copyBook, W, { lossSol: settings().copyPauseLossSol, streak: settings().copyPauseStreak }, today());
      // Not when the buy will be refused anyway (MAX_OPEN, daily loss): a free check, so that copy spends no curve read.
      // Only with the curve's post-trade price: buyNow takes the early read only when it has that to check it against
      // (PumpSwap and tx-read buys have none, and their read would go unused).
      // Nor while another buy is going out: gateAndBuy refuses it (e.buying), so its read would go unused.
      // ponytail: a copy the history read then skips (add, re-entry) still costs this one read; starting it after
      // that read would add ~100 ms to every copy that passes (no trade-path latency), so the read stays early.
      // And only with the wallet's SOL paid (theirEntry below needs it to set the price the read is checked against).
      const early = !pausedNow && post?.has(mint) && (sol?.get(mint) ?? 0) > 0 && !e.buying && !buyBlocked(mint);
      // Its token account history (up to REENTRY_READ_MS on the buy path), only for a coin launched before we
      // started watching the wallet: after that, copyBought saw every trade it made in it (no read).
      // ponytail: a websocket reconnect gap can hide a buy from copyBought; reading always would cost 400 ms
      // a copy.
      const watchedAll = archivedBorn != null && archivedBorn > (stats.since ?? Infinity);
      // Not after a probe we saw (smallOnly): the history read would count that probe as a trade and turn its real
      // first buy into a "re-entry"; the bot watched it from the probe on.
      const last = reentryMin > 0 && !watchedAll && !smallOnly ? lastTradeAt(W, mint, slot, REENTRY_READ_MS, delta, copiedAt) : null;
      // The early read lives EARLY_MS (0.3 s). With no history read: dated by the archive, start it now; else after
      // DexScreener's age read (300-600 ms). With a history read (up to 0.4 s) it would expire unused, so it starts once
      // that read has passed the copy (below), overlapping the gate.
      if (early && !last && archivedBorn != null) curveEarly(mint, events?.get(mint));
      // Not in the archive: DexScreener dates it, alongside the history read.
      // Either age limit needs the launch time: the min age is not tied to the max being on.
      const needAge = maxAgeMin > 0 || minAgeSec > 0;
      const dated = archivedBorn == null && needAge ? (await dexFlows([mint])).find((f) => f.mint === mint) : undefined;
      if (archivedBorn == null && needAge && tooOld(dated?.createdAt)) continue;
      // Most copied coins have no name on the tape yet: the archive row or the age read above carries it, so no extra read.
      const wave = cloneWave(mint, archived?.symbol || dated?.symbol || symbol);
      if (wave) {
        say(`skipped ${symbol}: ${wave}`);
        continue;
      }
      if (early && !last && archivedBorn == null) curveEarly(mint, events?.get(mint));
      const ageMs = Date.now() - gateStart;
      // The history read (none when watched since launch: a seen sell-out above covers it). It cannot tell a sell
      // from a buy and folds trades under 60 s apart into one entry.
      const readStart = Date.now();
      const history = last ? await last : null;
      const reentryMs = last ? Date.now() - readStart : 0;
      if (history?.held) {
        say(`skipped ${symbol}: it already holds it from ${Math.round((Date.now() - history.at) / 60_000)} min ago (an add, not its first buy)`);
        continue;
      }
      // A seen sell-out inside the window already skipped it above: the read alone decides here.
      const ago = history?.at ? Date.now() - history.at : Infinity;
      if (ago < reentryMin * 60_000) {
        say(`skipped ${symbol}: it traded this coin ${Math.round(ago / 60_000)} min ago (COPY_REENTRY_MIN ${reentryMin})`);
        continue;
      }
      if (early && last) curveEarly(mint, events?.get(mint));
      // Checked again after the reads: another copy may have started meanwhile (its history read let it overtake).
      if (e.copyInFlight.has(mint)) {
        say(`skipped ${symbol}: a copy of it from ${e.copyInFlight.get(mint)!.slice(0, 4)} is going out`);
        continue;
      }
      // Its price, to compare with what our copy pays once it lands (settleOwn). Raw pump amounts: 6 decimals.
      const paid = sol?.get(mint) ?? 0;
      if (paid > 0) e.theirEntry?.set(mint, { wallet: W, solPerToken: rawPrice(BigInt(Math.round(paid)), BigInt(Math.round(delta))), ...(post?.get(mint) ? { postSolPerToken: post.get(mint) } : {}) });
      // Kept for a gap recheck: the buy path drops theirEntry when nothing is bought.
      const theirs = e.theirEntry?.get(mint);
      e.copyInFlight.set(mint, W);
      // Held already (another rule, or an earlier copy): this signal buys nothing new to look up.
      const heldBefore = e.positions.has(mint) || e.pending.has(mint);
      const asked = Date.now();
      const lastBefore = stats.last;
      try {
        await gateAndBuy(e, { mint, symbol, warnings: [] }, { capUsd: capAtTheirs > 0 ? capAtTheirs : 0, change: 0, rule: "copy", devBuySol: 0, copiedAt, copiedFrom: W, seenAt, copySlot: slot, gateParts: { ageMs, reentryMs }, sol: copySol(paid / 1e9, true) });
      } finally {
        // The buy row says what happened (bought, failed, price ran past theirs); else gateAndBuy's word on the
        // wallet's line (paused, SOL too low); else it was turned away before the buy step.
        const row = e.buys.find((b) => b.mint === mint && b.at >= asked && b.rule === "copy" && b.copiedFrom === W);
        say(
          row
            ? `${row.ok ? "copied" : "not copied"}: ${row.note}`
            : stats.last !== lastBefore && stats.last?.includes(symbol)
              ? stats.last
              : "not copied: another buy was going out, or a limit (MAX_OPEN, daily loss) stopped it",
        );
        e.copyInFlight.delete(mint);
        // Only once the buy is done (spawning the CLI before it would hold up the send), and only if it bought.
        // Live buys only: with PUMP_LIVE off a quote opens a position too.
        if (settings().live && !heldBefore && (e.positions.has(mint) || e.pending.has(mint))) {
          shadowGmgn(e, mint, { wallet: W, paper: false, signalAt: seenAt });
        }
        // Nothing bought (no position, no buy still landing): no gap to measure.
        if (!e.positions.has(mint) && !e.pending.has(mint)) e.theirEntry?.delete(mint);
        // Refused for its gap: one more try after the desk's recheck delay, priced against the wallet's own entry.
        const later = e.copyRecheckSec ?? 0;
        if (row && !row.ok && row.note.startsWith("price ran too far past") && theirs && later > 0 && !(e.copyRechecked ??= new Set()).has(key)) {
          if (e.copyRechecked.size > 5_000) e.copyRechecked.clear();
          e.copyRechecked.add(key);
          const entry = { solPerToken: theirs.solPerToken, ...(theirs.postSolPerToken ? { postSolPerToken: theirs.postSolPerToken } : {}) };
          tr.note = `${tr.note ?? ""}; rechecking in ${later} s`;
          const skippedAt = Date.now();
          setTimeout(() => void recheckGap(e, W, stats, mint, symbol, copiedAt, skippedAt, tr, entry).catch((err) => console.error("gap recheck failed:", err)), later * 1000).unref?.();
        }
      }
    } else {
      // Its sell only stops copy adds into a coin it is leaving.
      const pos = e.positions.get(mint);
      const landing = !pos && (e.copyInFlight.get(mint) === W || (e.pending.has(mint) && e.copiedFromOf.get(mint) === W));
      if (landing || (pos?.rule === "copy" && (pos.copiedFrom ?? W) === W)) {
        if (!e.walletLeaving?.has(mint)) appendLog({ kind: "walletLeft", at: Date.now(), mint, wallet: W });
        (e.walletLeaving ??= new Set()).add(mint);
        // COPY_RED_EXIT: a copy already down when its wallet sells is sold now; green ones ride their own exits.
        const pct = pos ? pctKnown(e, pos) : null;
        if (pos && redExitDue(settings().copyRedExit, W, pct)) {
          say(`selling ${symbol} at ${pct!.toFixed(1)}%: the wallet sold while our copy was red (COPY_RED_EXIT)`);
          void check(e, pos, "copy exit");
        } else {
          // Still landing, or no price tick yet: the first exit check with a price sells it if it is red then.
          if ((landing || (pos && pct == null)) && settings().copyRedExit.length > 0) (e.redPending ??= new Map()).set(mint, Date.now());
          say(`ignored its sell of ${symbol}: copies exit on their own stops, not the wallet's sells`);
        }
      }
    }
  }
}

// One wallet every CHECK_GAP_MS keeps under GMGN_DISPLAY's 20 a minute too.
const CHECK_GAP_MS = 4_000;
// A 429 (or the display budget) waits this long, then tries the same wallet again; CHECK_TRIES in all.
const CHECK_PAUSE_MS = 60_000;
const CHECK_TRIES = 3;
// A finished run this recent is returned as it is: a second click spends no GMGN call.
const CHECK_FRESH_MS = 60_000;

/** The live copy gates for one checked coin, as they stand now. capNowUsd: the cap to judge it at. */
function checkWhy(e: Engine, W: string, c: CheckRow, capNowUsd: number | null): string[] {
  const s = settings();
  const why = checkVerdict(c, {
    taken: Boolean(e.boughtMints?.has(c.mint) || e.positions.has(c.mint) || e.pending.has(c.mint) || e.copyInFlight.has(c.mint)),
    handTraded: handTradedRecently(e, c.mint),
    blocked: buyBlocked(c.mint),
    noRoute: e.cantBuy.has(c.mint) || Date.now() - (e.noRouteAt?.get(c.mint) ?? 0) < NO_ROUTE_WAIT_MS,
    wave: cloneWave(c.mint, c.symbol),
    minSol: walletMinSol(e, W),
    minCapUsd: s.copyMinCapUsd,
    maxCapUsd: s.copyMaxCapUsd,
    reentryMin: s.copyReentryMin,
    capNowUsd,
  });
  // The buy's price cap is set from its cap as a pump.fun coin's (1e9 supply): any other coin would buy uncapped.
  if (!c.mint.endsWith("pump")) why.push("not a pump.fun coin (the check buys only those)");
  return why;
}

/** The last check with each coin's reasons as of now (positions and limits move between polls). */
export function walletCheckStatus(e: Engine): (Omit<WalletCheck, "rows"> & { rows: (CheckRow & { why: string[] })[] }) | null {
  const job = e.walletCheck;
  if (!job) return null;
  return { ...job, rows: job.rows.map((r) => ({ ...r, why: checkWhy(e, r.wallet, r, r.capNowUsd) })) };
}

/**
 * Starts a check of every watched wallet (copied or watch-only, not disabled): its latest CHECK_COINS opening buys from
 * GMGN, one wallet at a time, then their caps now from DexScreener in one batch. Nothing is bought. Returns at once;
 * the page polls walletCheckStatus.
 */
export function startWalletCheck(e: Engine): void {
  const job = e.walletCheck;
  if (job && (job.doneAt == null || Date.now() - job.doneAt < CHECK_FRESH_MS)) return;
  const wallets = e.copy.filter((c) => !c.disabled);
  const run: WalletCheck = { startedAt: Date.now(), doneAt: null, total: wallets.length, read: 0, rows: [], errors: [], note: null };
  e.walletCheck = run;
  void (async () => {
    for (const w of wallets) {
      for (let tries = 1; ; tries++) {
        try {
          const raw = await gmgn(["portfolio", "activity", "--chain", "sol", "--wallet", w.wallet, "--limit", "50"], "display");
          for (const c of latestCoins(activityRows(raw), CHECK_COINS, NOT_COINS)) run.rows.push({ ...c, wallet: w.wallet, ...(w.kol ? { kol: w.kol } : {}), copy: w.copy, capNowUsd: null, bornAt: null });
          run.note = null;
          break;
        } catch (err) {
          const how = gmgnBackoff(err);
          if (how === "off") {
            run.note = `GMGN is not set up: ${gmgnError(err, "no CLI or key")}`;
            run.doneAt = Date.now();
            return;
          }
          if ((how === "pause" || how === "budget") && tries < CHECK_TRIES) {
            run.note = `GMGN ${how === "pause" ? "rate limit" : "display budget"}: waiting ${CHECK_PAUSE_MS / 1000} s`;
            await sleep(CHECK_PAUSE_MS);
            continue;
          }
          run.errors.push(`${w.kol ?? w.wallet.slice(0, 6)}: ${gmgnError(err, "GMGN read failed")}`);
          break;
        }
      }
      run.read++;
      await sleep(CHECK_GAP_MS);
    }
    const flows = await dexFlows([...new Set(run.rows.map((r) => r.mint))]).catch(() => []);
    const byMint = new Map(flows.map((f) => [f.mint, f]));
    for (const r of run.rows) {
      const f = byMint.get(r.mint);
      r.capNowUsd = f?.capUsd ?? null;
      r.bornAt = f?.createdAt ?? null;
    }
    run.note = null;
    run.doneAt = Date.now();
  })().catch((err) => {
    run.note = `check failed: ${err instanceof Error ? err.message.slice(0, 120) : err}`;
    run.doneAt = Date.now();
  });
}

/**
 * Buy a coin from the last check as a copy of its wallet, after one fresh look: its curve's cap (else DexScreener's)
 * and every gate again. ok when it bought; the note says what happened or why not.
 */
export async function buyChecked(e: Engine, W: string, mint: string): Promise<{ ok: boolean; note: string }> {
  const c = e.walletCheck?.rows.find((r) => r.wallet === W && r.mint === mint);
  if (!c) return { ok: false, note: "not in the last check: run it again" };
  if (!e.copy.some((w) => w.wallet === W && !w.disabled)) return { ok: false, note: "that wallet is no longer watched" };
  let capUsd: number | null = null;
  try {
    const curve = await curveCap(mint);
    if (curve && !curve.quote) capUsd = curve.cap * (solUsdNow() || (await solUsd()));
  } catch {
    // Read failed: DexScreener's cap below.
  }
  const fromDex = capUsd == null;
  capUsd ??= (await dexFlows([mint]).catch(() => [])).find((f) => f.mint === mint)?.capUsd ?? null;
  if (!capUsd) return { ok: false, note: "no market cap for it now, so no price cap for the buy" };
  const why = checkWhy(e, W, c, capUsd);
  if (why.length) return { ok: false, note: why.join("; ") };
  const row = await buyLate(e, W, mint, c.symbol, capUsd, c.sol ?? undefined, c.at, { capUnsure: fromDex });
  return row ? { ok: row.ok, note: row.note } : { ok: false, note: "not bought: a limit (MAX_OPEN, daily loss) or another buy stopped it" };
}
