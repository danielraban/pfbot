import { computeFeesBps } from "@pump-fun/pump-swap-sdk";
import { isSolLikeQuoteMint } from "@pump-fun/pump-sdk";
import { AccountLayout, getAssociatedTokenAddressSync, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, unpackMint } from "@solana/spl-token";
import { type AccountInfo, ComputeBudgetProgram, type Keypair, PublicKey, type TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import BN from "bn.js";
import { appendFile } from "node:fs/promises";
import { settings } from "./env";
import { curveQuoteIn, groupLamports, poolQuoteKept } from "./group-buy-pure";
import { JitoRefused, jitoTip, jitoTipIx, landBundle, signatureOf } from "./jito";
import { TX_MAX_BYTES, txSize } from "./jupiter";
import { formatUnits, toUnits } from "./money";
import { buildCurveBuy, buyBlocked, claimGroupBuy, curveRead, DEFAULT_CU_LIMIT, NO_CURVE, NO_POOL, poolBuyIxs, poolRead, quotePoolBuy, rpcConnection } from "./trade";

/**
 * Group buy: 2 to 5 of our extra wallets buy a coin that already trades, in one Jito bundle: same slot, in order, or
 * nothing lands. Each wallet pays and signs its own tx; the last one also pays the tip. SOL-priced pump curves and
 * PumpSwap pools only: anything else is refused, never sent another way. Group sells do not come here: each wallet
 * sells on its own, so one failed sell cannot stop the rest (app/api/accounts).
 */

const GROUP_LOG = "data/group-buys.jsonl";
/** On top of a wallet's buy: rent for its coin and wrapped SOL accounts and pump's per-user account, and the tx fee. */
const GROUP_RENT_SOL = 0.008;
const UNSEEN = "check the wallets before buying again";
const OTHER_VENUE = "group buys work only on coins priced in SOL on pump.fun or PumpSwap: buy this one wallet by wallet";

export type GroupRow = { wallet: string; sol: string; tokens: string; signature?: string; landed?: boolean; error?: string };
export type GroupResult = { ok: boolean; live: boolean; error?: string; note?: string; pending?: boolean; venue?: "curve" | "pool"; rows?: GroupRow[]; bundleId?: string; slot?: number; tipSol?: number; sizes?: number[] };

type Built = { ixs: TransactionInstruction[]; tokens: string };

/** Every wallet's buy in bundle order, each quoted on the reserves the buys before it leave. Throws when the coin cannot take one. */
export async function buildGroupBuys(mint: PublicKey, users: PublicKey[], lamports: bigint[]): Promise<{ venue: "curve" | "pool"; buys: Built[] }> {
  const snap = await curveRead(mint, users[0]!, false).catch((e: unknown) => {
    throw e instanceof Error && NO_CURVE.test(e.message) ? new Error(OTHER_VENUE) : e;
  });
  if (snap.state.bondingCurve.complete) return { venue: "pool", buys: await poolBuys(mint, users, lamports) };
  if (!isSolLikeQuoteMint(snap.state.quoteMint)) throw new Error(OTHER_VENUE);
  const infos = await accountInfos(users.map((u) => getAssociatedTokenAddressSync(mint, u, true, snap.tokenProgram)));
  const buys: Built[] = [];
  let { bondingCurve, curveBaseTokenBalance } = snap.state;
  for (const [i, user] of users.entries()) {
    const built = await buildCurveBuy({ ...snap, state: { ...snap.state, bondingCurve, curveBaseTokenBalance, associatedUserAccountInfo: infos[i]! } }, mint, user, lamports[i]!);
    if (!("ixs" in built)) throw new Error("error" in built && built.error ? built.error : OTHER_VENUE);
    buys.push({ ixs: built.ixs, tokens: built.tokens });
    const out = toUnits(built.tokens, snap.decimals);
    // The buy that finishes the curve sells the rest at other prices and shuts it: the next wallet's buy would fail.
    if (out >= BigInt(bondingCurve.realTokenReserves.toString())) throw new Error("these buys would finish the curve: use less SOL, or wait until it has graduated");
    const tokens = new BN(out.toString());
    const quoteIn = new BN(curveQuoteIn(BigInt(bondingCurve.virtualTokenReserves.toString()), BigInt(bondingCurve.virtualQuoteReserves.toString()), out).toString());
    bondingCurve = {
      ...bondingCurve,
      virtualTokenReserves: bondingCurve.virtualTokenReserves.sub(tokens),
      realTokenReserves: bondingCurve.realTokenReserves.sub(tokens),
      virtualQuoteReserves: bondingCurve.virtualQuoteReserves.add(quoteIn),
      realQuoteReserves: bondingCurve.realQuoteReserves.add(quoteIn),
    };
    curveBaseTokenBalance = curveBaseTokenBalance.sub(tokens);
  }
  return { venue: "curve", buys };
}

async function poolBuys(mint: PublicKey, users: PublicKey[], lamports: bigint[]): Promise<Built[]> {
  const first = await poolRead(mint, users[0]!).catch((e: unknown) => {
    throw e instanceof Error && NO_POOL.test(e.message) ? new Error(OTHER_VENUE) : e;
  });
  const { pool } = first;
  if (pool.isMayhemMode) throw new Error("mayhem-mode pool");
  if (!isSolLikeQuoteMint(pool.quoteMint)) throw new Error(OTHER_VENUE);
  const bases = users.map((u) => getAssociatedTokenAddressSync(first.baseMint, u, true, first.baseTokenProgram));
  const quotes = users.map((u) => getAssociatedTokenAddressSync(pool.quoteMint, u, true, first.quoteTokenProgram));
  const infos = await accountInfos([...bases, ...quotes]);
  const slip = settings().slippageBps / 100;
  const buys: Built[] = [];
  let { poolBaseAmount, poolQuoteAmount } = first;
  for (const [i, user] of users.entries()) {
    const state = { ...first, poolBaseAmount, poolQuoteAmount, user, userBaseTokenAccount: bases[i]!, userQuoteTokenAccount: quotes[i]!, userBaseAccountInfo: infos[i]!, userQuoteAccountInfo: infos[users.length + i]! };
    const { quote, quoted } = quotePoolBuy(state, lamports[i]!, slip);
    if (quoted.base.isZero()) throw new Error("quote is zero tokens");
    buys.push({ ixs: await poolBuyIxs(state, quote, slip), tokens: formatUnits(BigInt(quoted.base.toString()), first.baseMintAccount.decimals) });
    const fees = computeFeesBps({
      globalConfig: first.globalConfig,
      feeConfig: first.feeConfig,
      creator: pool.creator,
      baseMintSupply: new BN(first.baseMintAccount.supply.toString()),
      baseMint: first.baseMint,
      baseReserve: poolBaseAmount,
      quoteReserve: poolQuoteAmount.add(pool.virtualQuoteReserves),
      quoteMint: pool.quoteMint,
      isMayhemMode: pool.isMayhemMode,
      creatorFeeBps: pool.creatorFeeBps,
    });
    poolBaseAmount = poolBaseAmount.sub(quoted.base);
    poolQuoteAmount = poolQuoteAmount.add(new BN(poolQuoteKept(BigInt(quoted.internalQuoteWithoutFees.toString()), BigInt(fees.lpFeeBps.toString())).toString()));
  }
  return buys;
}

/** Accounts in one or more reads of 100 (the RPC's limit). */
async function accountInfos(keys: PublicKey[]): Promise<(AccountInfo<Buffer> | null)[]> {
  const out: (AccountInfo<Buffer> | null)[] = [];
  for (let i = 0; i < keys.length; i += 100) out.push(...(await rpcConnection().getMultipleAccountsInfo(keys.slice(i, i + 100))));
  return out;
}

/** The unsigned bundle: one tx per wallet, the Jito tip last in the last one. */
export function groupTxs(users: PublicKey[], buys: Built[], tip: number, blockhash: string): VersionedTransaction[] {
  return users.map((payerKey, i) => {
    const instructions = [ComputeBudgetProgram.setComputeUnitLimit({ units: DEFAULT_CU_LIMIT }), ...buys[i]!.ixs, ...(i === users.length - 1 ? [jitoTipIx(payerKey, tip)] : [])];
    return new VersionedTransaction(new TransactionMessage({ payerKey, recentBlockhash: blockhash, instructions }).compileToV0Message());
  });
}

/** Buy `mint` from each wallet in one bundle. With PUMP_LIVE off: built, sizes checked and simulated, nothing sent. */
export async function groupBuy(mint: string, buyers: { kp: Keypair; name: string; sol: string }[]): Promise<GroupResult> {
  const { live, maxBuySol, tipLamports } = settings();
  const fail = (error: string): GroupResult => ({ ok: false, live, error });
  if (buyBlocked(mint)) return fail("this coin is blocked from buying (BLOCK_MINTS / lib/trade.ts): nothing sent");
  const users = buyers.map((b) => b.kp.publicKey);
  const owners = users.map((u) => u.toBase58());
  let release: (() => void) | null = null;
  try {
    const lamports = groupLamports(buyers.map((b) => b.sol), maxBuySol);
    const tip = jitoTip(tipLamports);
    if (live) {
      release = claimGroupBuy(mint, owners);
      if (!release) return fail("one of these wallets has a buy of this coin that may still land: wait 90 s or check the wallet");
    }
    const conn = rpcConnection();
    const [{ venue, buys }, infos, { blockhash }] = await Promise.all([buildGroupBuys(new PublicKey(mint), users, lamports), accountInfos(users), conn.getLatestBlockhash("confirmed")]);
    for (const [i, b] of buyers.entries()) {
      const have = (infos[i]?.lamports ?? 0) / 1e9;
      const need = Number(lamports[i]!) / 1e9 + GROUP_RENT_SOL + (i === buyers.length - 1 ? tip / 1e9 : 0);
      if (have < need) {
        release?.();
        return fail(`${b.name} holds ${have.toFixed(4)} SOL, its part needs about ${need.toFixed(4)}: nothing sent`);
      }
    }
    const txs = groupTxs(users, buys, tip, blockhash);
    const sizes = txs.map(txSize);
    if (sizes.some((n) => n > TX_MAX_BYTES)) throw new Error(`a transaction is ${Math.max(...sizes)} bytes, over ${TX_MAX_BYTES}: nothing sent`);
    txs.forEach((tx, i) => tx.sign([buyers[i]!.kp]));
    // Each on the chain as it is now. A later wallet's buy expects the dearer price the ones before it leave, so it
    // passes here too: a failure is that wallet's own (SOL, accounts) or the price already running.
    const sims = await Promise.all(txs.map((tx) => conn.simulateTransaction(tx, { sigVerify: false, commitment: "processed" })));
    const bad = sims.findIndex((s) => s.value.err);
    if (bad >= 0) throw new Error(`${buyers[bad]!.name}'s buy would fail: ${JSON.stringify(sims[bad]!.value.err)} ${sims[bad]!.value.logs?.slice(-2).join(" | ") ?? ""}: nothing sent`);

    const rows: GroupRow[] = buyers.map((b, i) => ({ wallet: owners[i]!, sol: b.sol.trim(), tokens: buys[i]!.tokens }));
    const base = { live, venue, rows, tipSol: tip / 1e9, sizes };
    if (!live) return { ...base, ok: true, note: "quote only (PUMP_LIVE off): built and simulated, nothing sent" };

    const signatures = txs.map(signatureOf);
    let sent: GroupResult;
    try {
      sent = await landBundle(conn, txs, base, { landed: "bought", unseen: UNSEEN });
    } catch (err) {
      if (err instanceof JitoRefused) throw err;
      sent = { ...base, ok: true, pending: true, note: `Jito's answer was lost: ${UNSEEN}` };
    }
    const result = await perWallet(sent, signatures);
    // Landed or failed for good: free the wallets. Anything else may still land, so the holds run out on their own.
    if (!result.pending) release?.();
    await appendFile(GROUP_LOG, `${JSON.stringify({ at: Date.now(), mint, ...result })}\n`).catch(() => undefined);
    return result;
  } catch (err) {
    // Thrown before the bundle left, or Jito refused it: nothing went out.
    release?.();
    return fail(err instanceof Error ? err.message : String(err));
  }
}

/** The chain's word on each wallet's tx: Jito's status covers the bundle, and a rare fork can drop part of it. */
async function perWallet(r: GroupResult, signatures: string[]): Promise<GroupResult> {
  const found = await rpcConnection().getSignatureStatuses(signatures).catch(() => null);
  const st = found?.value ?? signatures.map(() => null);
  const rows = r.rows!.map((row, i) => ({ ...row, signature: signatures[i]!, landed: Boolean(st[i] && !st[i]!.err), ...(st[i]?.err ? { error: JSON.stringify(st[i]!.err) } : {}) }));
  const slot = st.find((s) => s)?.slot;
  const base = { ...r, rows, ...(slot ? { slot } : {}) };
  const landed = rows.filter((x) => x.landed).length;
  if (landed === rows.length) return { ...base, ok: true, pending: false, error: undefined, note: "all wallets bought" };
  if (rows.some((x) => x.error)) return { ...base, ok: false, pending: rows.some((x) => !x.landed && !x.error), note: undefined, error: `${landed} of ${rows.length} wallets bought: ${UNSEEN}` };
  if (landed) return { ...base, ok: true, pending: true, note: `${landed} of ${rows.length} wallets seen on chain so far: ${UNSEEN}` };
  // Jito says landed, our RPC has not seen it yet.
  if (r.ok && !r.pending) return { ...base, pending: true, note: `Jito says it landed, not on our RPC yet: ${UNSEEN}` };
  return base;
}

/** What each wallet holds of a coin, and its SOL: one account read for all (both token programs), no per-wallet calls. */
export async function groupHoldings(mint: string, wallets: string[]): Promise<{ wallet: string; ui: string; sol: number }[]> {
  const mintPk = new PublicKey(mint);
  const owners = wallets.map((w) => new PublicKey(w));
  const [mintInfo, ...rest] = await accountInfos([mintPk, ...owners.flatMap((o) => [o, ...[TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID].map((p) => getAssociatedTokenAddressSync(mintPk, o, true, p))])]);
  if (!mintInfo) throw new Error("coin not found on chain");
  const { decimals } = unpackMint(mintPk, mintInfo, mintInfo.owner);
  return wallets.map((wallet, i) => {
    const [own, ...atas] = rest.slice(i * 3, i * 3 + 3);
    const raw = atas.reduce((n, a) => n + (a && a.data.length >= AccountLayout.span ? AccountLayout.decode(a.data).amount : 0n), 0n);
    return { wallet, ui: formatUnits(raw, decimals), sol: (own?.lamports ?? 0) / 1e9 };
  });
}
