import { OnlinePumpSdk, PUMP_SDK, bondingCurveMarketCap, bondingCurvePda, feeSharingConfigPda, getBuyTokenAmountFromSolAmount } from "@pump-fun/pump-sdk";
import { GLOBAL_CONFIG_PDA, PUMP_AMM_FEE_CONFIG_PDA, PUMP_AMM_PROGRAM_ID, PUMP_AMM_SDK, POOL_ACCOUNT_NEW_SIZE, PumpAmmSdk, buyQuoteInput, computeFeesBps, lpMintAta, lpMintPda, poolPda } from "@pump-fun/pump-swap-sdk";
import {
  AuthorityType,
  createAssociatedTokenAccountIdempotentInstruction,
  createBurnInstruction,
  createInitializeMetadataPointerInstruction,
  createInitializeMintInstruction,
  createMintToInstruction,
  createSetAuthorityInstruction,
  ExtensionType,
  getAssociatedTokenAddressSync,
  getMintLen,
  LENGTH_SIZE,
  NATIVE_MINT,
  type RawMint,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  TYPE_SIZE,
} from "@solana/spl-token";
import { createInitializeInstruction, createUpdateAuthorityInstruction, pack } from "@solana/spl-token-metadata";
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { put } from "@vercel/blob";
import BN from "bn.js";
import { randomBytes } from "node:crypto";
import { appendFile, readFile } from "node:fs/promises";
import { settings } from "./env";
import { JITO_MAX_TXS, jitoTip, jitoTipIx, landBundle } from "./jito";
import { TX_MAX_BYTES } from "./jupiter";
import { curveProgress } from "./launches";
import { BUYER_RENT_SOL, LAUNCH_RENT_SOL, coinMetadata, cumulativeShares, IMAGE_TYPES, MAX_COIN_IMAGE_BYTES, parseLaunchLog, tokenAccountAmount, validateMetadata, validateShares, type CoinFields } from "./launch-meta";
import { solToLamports } from "./money";
import { keypair, rpcConnection } from "./trade";

/**
 * Launch tab: a pump.fun coin made and dev-bought in one Jito bundle. tx1 = create_v2, tx2 = the dev buy and the Jito
 * tip, so both land in the same slot, in order, or neither does: no buy can get between them (coin repo D19: a dev buy
 * sent after the create landed was front-run and failed). The signing wallet (Main, or an extra one under withSigner)
 * is creator, payer and dev buyer: a creator that does not sign gets no claim button on pump.fun.
 */

const CREATE_CU = 180_000;
const BUY_CU = 150_000;
/** Coin repo D5 measured create_fee_sharing_config + update_fee_shares at 165k-211k CU. */
const SPLIT_CU = 300_000;
const LAUNCH_LOG = "data/launches.jsonl";
const LAUNCH_NOTES = { landed: "launched", unseen: "check the mint before launching again" };

export type LaunchResult = {
  ok: boolean;
  live: boolean;
  error?: string;
  note?: string;
  mint?: string;
  bundleId?: string;
  signatures?: string[];
  /** Sent and not seen landed or failed in time: check the mint on pump.fun before launching again. */
  pending?: boolean;
  /** Raw tokens the dev buy gets on the fresh curve, and its share of supply in %. */
  tokens?: string;
  supplyPct?: number;
  /** Every buy in the bundle (dev first), and their combined share of supply in %. */
  holdings?: LaunchHolding[];
  bundlePct?: number;
  /** Creator fee split set in the bundle, bps per address. */
  split?: FeeShare[];
  /** PumpSwap launch: the pool, the SOL put in it, and the share of supply the creator kept out of it. */
  pool?: string;
  poolSol?: string;
  keptPct?: number;
  sizes?: number[];
};

/** Upload the image and metadata JSON to public Vercel Blob; returns the uri for create_v2. Needs BLOB_READ_WRITE_TOKEN. */
export async function uploadMetadata(image: { bytes: Buffer; type: string }, fields: CoinFields): Promise<string> {
  const token = process.env.BLOB_READ_WRITE_TOKEN;
  if (!token) throw new Error("BLOB_READ_WRITE_TOKEN is not set: add it to .env, or paste a metadata uri instead");
  const ext = IMAGE_TYPES[image.type];
  if (!ext) throw new Error("image must be png, jpg, gif or webp");
  if (!image.bytes.length || image.bytes.length > MAX_COIN_IMAGE_BYTES) throw new Error("image must be under 1 MB");
  const id = `${fields.symbol.replace(/[^A-Za-z0-9]/g, "") || "coin"}-${randomBytes(8).toString("hex")}`;
  const img = await put(`coins/${id}${ext}`, image.bytes, { access: "public", contentType: image.type, token });
  const meta = await put(`coins/${id}.json`, JSON.stringify(coinMetadata({ ...fields, image: img.url })), { access: "public", contentType: "application/json", token });
  if (meta.url.length > 200) throw new Error("metadata uri is over 200 characters");
  return meta.url;
}

const bn = (n: bigint) => new BN(n.toString());

/** One creator fee shareholder: any address, in bps (10,000 = 100%). */
export type FeeShare = { address: string; bps: number };

/** A bundle buyer: one of our wallets, its own tx (it pays and signs), bought right after the dev buy. */
export type BundleBuyer = { kp: Keypair; sol: string };

/** One wallet's part of the launch: what it spent and the tokens it gets on the fresh curve. */
export type LaunchHolding = { wallet: string; sol: string; tokens: string; supplyPct: number };

/** Quotes are taken off 0.5% less SOL: rounding between the cumulative quotes never pushes a buy over its SOL cap. */
const QUOTE_SHAVE = 995n;

/**
 * Make the coin, dev-buy it from the signing wallet, then buy it from each bundle buyer, all in one Jito bundle.
 * devBuySol "0": no dev buy. With PUMP_LIVE off: built, sizes checked and the create simulated, nothing sent.
 */
export async function launchCoin(p: { name: string; symbol: string; uri: string; devBuySol: string; holderReward: boolean; buyers?: BundleBuyer[]; split?: FeeShare[] }): Promise<LaunchResult> {
  const live = settings().live;
  const fail = (error: string): LaunchResult => ({ ok: false, live, error });
  try {
    validateMetadata(p.name, p.symbol, p.uri);
    const user = keypair();
    const buyers = p.buyers ?? [];
    const cap = solToLamports(settings().maxBuySol);
    const devLamports = Number(p.devBuySol) > 0 ? solToLamports(p.devBuySol.trim()) : 0n;
    const buyerLamports = buyers.map((b) => solToLamports(b.sol.trim()));
    if (devLamports > cap || buyerLamports.some((l) => l > cap)) return fail(`a buy is above MAX_BUY_SOL (${settings().maxBuySol})`);
    if (buyerLamports.some((l) => !(l > 0n))) return fail("each bundle buy needs SOL above 0");
    const keys = [user, ...buyers.map((b) => b.kp)].map((k) => k.publicKey.toBase58());
    if (new Set(keys).size !== keys.length) return fail("a wallet is in the bundle twice (the launching wallet buys through the dev buy)");
    const split = p.split ?? [];
    if (split.length) {
      // Holder-rewards coins pay creator fees to holders: there is nothing to split.
      if (p.holderReward) return fail("a fee split needs creator fees: holder-rewards coins pay holders instead");
      validateShares(split);
      for (const s of split) new PublicKey(s.address);
    }
    const txCount = 1 + (split.length ? 1 : 0) + (devLamports > 0n ? 1 : 0) + buyers.length;
    if (txCount > JITO_MAX_TXS) return fail(`a bundle holds ${JITO_MAX_TXS} txs: the create, the fee split, the dev buy and the bundle buys together are ${txCount}`);

    const conn = rpcConnection();
    const tip = jitoTip(settings().tipLamports);
    // The last tx's payer also pays the Jito tip (kept in the last tx: a tip there is only paid if every tx before it ran).
    const lastPayer = buyers.length ? buyers.at(-1)!.kp : user;
    const balances = await Promise.all([user, ...buyers.map((b) => b.kp)].map((k) => conn.getBalance(k.publicKey, "confirmed")));
    const needs = [Number(devLamports) / 1e9 + LAUNCH_RENT_SOL, ...buyerLamports.map((l) => Number(l) / 1e9 + BUYER_RENT_SOL)];
    needs[needs.length - 1]! += tip / 1e9;
    for (const [i, need] of needs.entries()) {
      if (balances[i]! / 1e9 < need) return fail(`${keys[i]!.slice(0, 4)}… holds ${(balances[i]! / 1e9).toFixed(4)} SOL; its part needs about ${need.toFixed(4)}`);
    }

    const sdk = new OnlinePumpSdk(conn);
    const [global, feeConfig] = await Promise.all([sdk.fetchGlobal(), sdk.fetchFeeConfig()]);
    // Generated here, used once, never stored.
    const mint = Keypair.generate();
    const quote = (l: bigint) => BigInt(getBuyTokenAmountFromSolAmount({ global, feeConfig, mintSupply: null, bondingCurve: null, amount: bn((l * QUOTE_SHAVE) / 1000n), quoteMint: NATIVE_MINT }).toString());
    const [devTokens, ...buyerTokens] = cumulativeShares([devLamports, ...buyerLamports], quote);
    // createV2AndBuyInstructions is [create_v2, the buyer's token account, buy]. For a bundle buyer its create is dropped:
    // the public way to build a buy on a curve that does not exist yet, with the real creator's vault.
    const pieces = (buyer: PublicKey, tokens: bigint, lamports: bigint, creator = user.publicKey) =>
      PUMP_SDK.createV2AndBuyInstructions({
        global,
        mint: mint.publicKey,
        name: p.name.trim(),
        symbol: p.symbol.trim(),
        uri: p.uri,
        creator,
        user: buyer,
        amount: bn(tokens),
        solAmount: bn(lamports),
        mayhemMode: false,
        holderReward: p.holderReward,
      });
    // The split makes the coin's fee sharing config its creator, before any buy: buys must name that one's fee vault, or
    // pump refuses them (ConstraintSeeds on creator_vault) and the whole bundle drops.
    const buyCreator = split.length ? feeSharingConfigPda(mint.publicKey) : user.publicKey;
    const [create] = await pieces(user.publicKey, devTokens!, devLamports);
    const devBuy = (await pieces(user.publicKey, devTokens!, devLamports, buyCreator)).slice(1);
    if (!create || devBuy.length !== 2) return fail("pump-sdk returned an unexpected create + buy shape");
    const buyerIxs = await Promise.all(buyers.map(async (b, i) => (await pieces(b.kp.publicKey, buyerTokens[i]!, buyerLamports[i]!, buyCreator)).slice(1)));

    const { blockhash } = await conn.getLatestBlockhash("confirmed");
    const build = (payer: Keypair, cu: number, body: TransactionInstruction[], signers: Keypair[]) => {
      const message = new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: blockhash, instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: cu }), ...body] });
      const tx = new VersionedTransaction(message.compileToV0Message());
      tx.sign(signers);
      return tx;
    };
    // The split goes right after the create, before any buy: no creator fee is waiting yet, so no sweep is needed.
    const splitIxs = split.length
      ? [
          await PUMP_SDK.createFeeSharingConfig({ creator: user.publicKey, mint: mint.publicKey, pool: null }),
          await PUMP_SDK.updateFeeSharesV2({
            authority: user.publicKey,
            mint: mint.publicKey,
            currentShareholders: [user.publicKey],
            newShareholders: split.map((s) => ({ address: new PublicKey(s.address), shareBps: s.bps })),
            quoteMint: NATIVE_MINT,
            quoteTokenProgram: TOKEN_PROGRAM_ID,
            bondingCurveComplete: false,
          }),
        ]
      : [];
    const plan: { payer: Keypair; cu: number; body: TransactionInstruction[]; signers: Keypair[] }[] = [
      { payer: user, cu: CREATE_CU, body: [create], signers: [user, mint] },
      ...(splitIxs.length ? [{ payer: user, cu: SPLIT_CU, body: splitIxs, signers: [user] }] : []),
      ...(devLamports > 0n ? [{ payer: user, cu: BUY_CU, body: devBuy, signers: [user] }] : []),
      ...buyers.map((b, i) => ({ payer: b.kp, cu: BUY_CU, body: buyerIxs[i]!, signers: [b.kp] })),
    ];
    plan.at(-1)!.body.push(jitoTipIx(lastPayer.publicKey, tip));
    const txs = plan.map((t) => build(t.payer, t.cu, t.body, t.signers));
    const sizes = txs.map((tx) => tx.serialize().length);
    if (sizes.some((s) => s > TX_MAX_BYTES)) return fail(`transaction is ${Math.max(...sizes)} bytes, over ${TX_MAX_BYTES}`);

    const supply = BigInt(global.tokenTotalSupply.toString());
    const pct = (t: bigint) => (supply > 0n ? Number((t * 1_000_000n) / supply) / 10_000 : 0);
    const holdings: LaunchHolding[] = [
      ...(devLamports > 0n ? [{ wallet: keys[0]!, sol: p.devBuySol.trim(), tokens: devTokens!.toString(), supplyPct: pct(devTokens!) }] : []),
      ...buyers.map((b, i) => ({ wallet: keys[i + 1]!, sol: b.sol.trim(), tokens: buyerTokens[i]!.toString(), supplyPct: pct(buyerTokens[i]!) })),
    ];
    const quoted = {
      mint: mint.publicKey.toBase58(),
      tokens: devTokens!.toString(),
      supplyPct: pct(devTokens!),
      holdings,
      bundlePct: pct(devTokens! + buyerTokens.reduce((a, b) => a + b, 0n)),
      ...(split.length ? { split } : {}),
      sizes,
    };
    if (!live) {
      const sim = await conn.simulateTransaction(txs[0]!, { sigVerify: false });
      if (sim.value.err) return fail(`create simulation failed: ${JSON.stringify(sim.value.err)} ${sim.value.logs?.slice(-3).join(" | ") ?? ""}`);
      return { ok: true, live, note: "quote only (PUMP_LIVE off): built and simulated, nothing sent", ...quoted };
    }

    const result = await landBundle(conn, txs, { live, ...quoted }, LAUNCH_NOTES);
    await appendFile(LAUNCH_LOG, `${JSON.stringify({ at: Date.now(), wallet: keys[0], name: p.name, symbol: p.symbol, uri: p.uri, devBuySol: p.devBuySol, holderReward: p.holderReward, ...result })}\n`).catch(() => undefined);
    return result;
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}

/**
 * Pay out a launched coin's creator fees, signed by the wallet that launched it (withSigner) or Main. With a fee split
 * the program pays every shareholder (permissionless distribute); without one they go to the creator wallet.
 */
export async function claimFees(mintAddress: string): Promise<{ ok: boolean; error?: string; note?: string; signature?: string }> {
  if (!settings().live) return { ok: false, error: "quote only (PUMP_LIVE off): nothing claimed" };
  try {
    const conn = rpcConnection();
    const user = keypair();
    const mint = new PublicKey(mintAddress);
    const sdk = new OnlinePumpSdk(conn);
    const shared = (await conn.getAccountInfo(feeSharingConfigPda(mint))) != null;
    // Say so instead.
    if (!shared) {
      const waiting = Number((await sdk.getCreatorVaultBalanceBothPrograms(user.publicKey)).toString());
      if (!(waiting > 0)) return { ok: false, error: "nothing to claim: 0 SOL of creator fees waiting" };
    }
    const ixs = shared ? (await sdk.buildDistributeCreatorFeesInstructions(mint, { payer: user.publicKey })).instructions : await sdk.collectCoinCreatorFeeInstructions(user.publicKey);
    if (!ixs.length) return { ok: false, error: "nothing to claim" };
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
    const tx = new VersionedTransaction(new TransactionMessage({ payerKey: user.publicKey, recentBlockhash: blockhash, instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), ...ixs] }).compileToV0Message());
    tx.sign([user]);
    const signature = await conn.sendRawTransaction(tx.serialize());
    const done = await conn.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
    if (done.value.err) return { ok: false, signature, error: `claim failed on chain: ${JSON.stringify(done.value.err)}` };
    return { ok: true, signature, note: shared ? "fees paid out to the split" : "fees collected to the creator wallet" };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** One launched coin as the history table shows it: its log row plus what the chain says now. */
export type LaunchRow = {
  at: number;
  name: string;
  symbol: string;
  mint: string;
  wallet: string;
  pending?: boolean;
  bundlePct?: number;
  holdings?: LaunchHolding[];
  split?: FeeShare[];
  signatures?: string[];
  /** "pool": launched straight into a PumpSwap pool (pool set); unset: a pump.fun curve launch. */
  mode?: "pool";
  pool?: string;
  keptPct?: number;
  /** Market cap in SOL, on the curve or from the pool's reserves; null once graduated or unread. */
  capSol: number | null;
  /** Pool launches: LP tokens the launching wallet still holds (raw). */
  lp?: string;
  /** Pool launches: SOL left in the pool's quote vault (lamports); near 0 after the liquidity is withdrawn. */
  poolLamports?: string;
  graduated: boolean;
  /** Curve launches: how full the bonding curve is, 0-100; unset for pools and unread curves. */
  progress?: number | null;
  /** A fee sharing config exists on chain (claims pay the split). */
  shared: boolean;
  /** Curve launches with no split: creator fees waiting for the launching wallet, lamports. Its vault holds every coin it launched. Null: unread. */
  feesLamports?: string | null;
  /** Which of our wallets still hold it, raw tokens (6 decimals). */
  held: { wallet: string; tokens: string }[];
};

const HISTORY_MAX = 50;
/** getMultipleAccountsInfo takes at most 100 keys a call. */
const RPC_BATCH = 100;

/** The logged launches, newest first, with each coin's curve, split and our wallets' bags read in one batched pass. */
export async function launchHistory(wallets: string[]): Promise<LaunchRow[]> {
  const text = await readFile(LAUNCH_LOG, "utf8").catch(() => "");
  const rows = parseLaunchLog<Omit<LaunchRow, "capSol" | "graduated" | "shared" | "held">>(text).slice(0, HISTORY_MAX);
  if (!rows.length) return [];
  const owners = [...new Set(wallets)].map((w) => new PublicKey(w));
  // Per coin, its state accounts then one token account per wallet (both kinds of launch are Token-2022): a curve
  // launch reads its curve and sharing config, a pool launch its two vaults and the launcher's LP account.
  const lists = rows.map((row) => {
    const mint = new PublicKey(row.mint);
    const state = row.pool
      ? [
          getAssociatedTokenAddressSync(mint, new PublicKey(row.pool), true, TOKEN_2022_PROGRAM_ID),
          getAssociatedTokenAddressSync(NATIVE_MINT, new PublicKey(row.pool), true, TOKEN_PROGRAM_ID),
          lpMintAta(lpMintPda(new PublicKey(row.pool)), new PublicKey(row.wallet)),
        ]
      : [bondingCurvePda(mint), feeSharingConfigPda(mint)];
    return [...state, ...owners.map((o) => getAssociatedTokenAddressSync(mint, o, true, TOKEN_2022_PROGRAM_ID))];
  });
  const keys = lists.flat();
  const conn = rpcConnection();
  const infos: (Awaited<ReturnType<typeof conn.getMultipleAccountsInfo>>[number])[] = [];
  const batches = Array.from({ length: Math.ceil(keys.length / RPC_BATCH) }, (_, i) => keys.slice(i * RPC_BATCH, (i + 1) * RPC_BATCH));
  infos.push(...(await Promise.all(batches.map((b) => conn.getMultipleAccountsInfo(b)))).flat());
  let at = 0;
  const out: LaunchRow[] = rows.map((row, r) => {
    const got = infos.slice(at, (at += lists[r]!.length));
    const state = got.slice(0, got.length - owners.length);
    const atas = got.slice(state.length);
    const held = owners.map((o, i) => ({ wallet: o.toBase58(), tokens: tokenAccountAmount(atas[i]?.data).toString() })).filter((h) => h.tokens !== "0");
    if (row.pool) {
      const [baseVault, quoteVault, lpAccount] = state;
      // No vault: the pool is not on chain (a launch that never landed, or a missed read), so no cap and no LP status.
      if (!baseVault) return { ...row, capSol: null, graduated: false, shared: false, held };
      const base = tokenAccountAmount(baseVault.data);
      const quote = tokenAccountAmount(quoteVault?.data);
      // Price per raw token is quote / base lamports; times the whole supply is the cap.
      const capSol = base > 0n ? Number((quote * POOL_SUPPLY) / base) / 1e9 : null;
      return { ...row, capSol, graduated: false, shared: false, held, lp: tokenAccountAmount(lpAccount?.data).toString(), poolLamports: quote.toString() };
    }
    const [a, b] = state;
    const curve = a ? PUMP_SDK.decodeBondingCurveNullable(a) : null;
    const capSol = curve && !curve.complete ? Number(bondingCurveMarketCap({ mintSupply: curve.tokenTotalSupply, virtualQuoteReserves: curve.virtualQuoteReserves, virtualTokenReserves: curve.virtualTokenReserves }).toString()) / 1e9 : null;
    // Progress is SOL toward graduation, so a non-SOL-quoted curve has none.
    const progress = a && curve?.quoteMint.equals(NATIVE_MINT) ? curveProgress(a.data) : null;
    return { ...row, capSol, graduated: Boolean(curve?.complete), progress, shared: b != null, held };
  });
  // One vault read per launching wallet (pump curve and PumpSwap vaults), shared by all its coins.
  const sdk = new OnlinePumpSdk(conn);
  const creators = [...new Set(out.filter((r) => !r.pool && !r.shared).map((r) => r.wallet))];
  const fees = new Map(await Promise.all(creators.map(async (w) => [w, await sdk.getCreatorVaultBalanceBothPrograms(new PublicKey(w)).then((b) => b.toString()).catch(() => null)] as const)));
  return out.map((r) => (r.pool || r.shared ? r : { ...r, feesLamports: fees.get(r.wallet) ?? null }));
}

/** A direct launch's supply: 1,000,000,000 tokens at 6 decimals, like a pump.fun coin. */
const POOL_SUPPLY = 1_000_000_000_000_000n;
const POOL_DECIMALS = 6;
const POOL_TX_CU = 300_000;
/** Buys in the bundle quote off reserves estimated from the buys before them; 2% covers the estimate. */
const POOL_BUY_SLIPPAGE_PCT = 2;
/**
 * Most SOL a pool launch seeds: a guard against a typed 50 for 0.5, kept apart from MAX_BUY_SOL so seeding a pool never
 * raises the copy and desk buy cap. The Launch tab also confirms the amount before a live send.
 */
const POOL_MAX_SOL = 10;
/** Smallest bundle buy on a pool: below it the SDK's quote rounds to nothing (it takes 1 lamport off the input). */
const POOL_MIN_BUY_LAMPORTS = 100_000n;

/**
 * Launch straight into a PumpSwap pool, no bonding curve, in one Jito bundle:
 * tx1 a Token-2022 mint with its metadata (update authority dropped), the whole supply minted to the launching
 * wallet and the mint authority revoked (no freeze authority ever); tx2 the SOL/token pool (index 0) holding
 * poolPct of supply and poolSol; then each bundle buyer's buy on that pool. The launching wallet keeps the LP tokens
 * (Burn LP on the Launched tab) and the rest of the supply. PumpSwap pays no creator fee on such a pool.
 */
export async function launchPool(p: { name: string; symbol: string; uri: string; poolSol: string; poolPct: number; buyers?: BundleBuyer[] }): Promise<LaunchResult> {
  const live = settings().live;
  const fail = (error: string): LaunchResult => ({ ok: false, live, error });
  try {
    validateMetadata(p.name, p.symbol, p.uri);
    const user = keypair();
    const buyers = p.buyers ?? [];
    const cap = solToLamports(settings().maxBuySol);
    const quoteIn = solToLamports(p.poolSol.trim());
    if (!(quoteIn > 0n)) return fail("SOL into the pool must be above 0");
    if (quoteIn > solToLamports(String(POOL_MAX_SOL))) return fail(`SOL into the pool is above ${POOL_MAX_SOL}`);
    // Checked before the BigInt below: NaN or Infinity would throw a RangeError there.
    if (!Number.isFinite(p.poolPct) || p.poolPct > 100) return fail("tokens into the pool must be at least 0.01% and at most 100% of supply");
    const baseIn = (POOL_SUPPLY * BigInt(Math.round(p.poolPct * 100))) / 10_000n;
    if (!(baseIn > 0n)) return fail("tokens into the pool must be at least 0.01% and at most 100% of supply");
    const buyerLamports = buyers.map((b) => solToLamports(b.sol.trim()));
    if (buyerLamports.some((l) => l < POOL_MIN_BUY_LAMPORTS || l > cap)) return fail(`each bundle buy needs at least ${Number(POOL_MIN_BUY_LAMPORTS) / 1e9} SOL and at most MAX_BUY_SOL (${settings().maxBuySol})`);
    const keys = [user, ...buyers.map((b) => b.kp)].map((k) => k.publicKey.toBase58());
    if (new Set(keys).size !== keys.length) return fail("a wallet is in the bundle twice");
    if (2 + buyers.length > JITO_MAX_TXS) return fail(`a bundle holds ${JITO_MAX_TXS} txs: the mint, the pool and at most ${JITO_MAX_TXS - 2} bundle buys`);

    const conn = rpcConnection();
    const tip = jitoTip(settings().tipLamports);
    const mint = Keypair.generate();
    const meta = { mint: mint.publicKey, name: p.name.trim(), symbol: p.symbol.trim(), uri: p.uri, additionalMetadata: [] as [string, string][], updateAuthority: user.publicKey };
    const mintLen = getMintLen([ExtensionType.MetadataPointer]);
    // Funded for the metadata too: its initialize grows the account and needs the rent already there.
    const mintRent = await conn.getMinimumBalanceForRentExemption(mintLen + TYPE_SIZE + LENGTH_SIZE + pack(meta).length);
    const balances = await Promise.all([user, ...buyers.map((b) => b.kp)].map((k) => conn.getBalance(k.publicKey, "confirmed")));
    const needs = [Number(quoteIn) / 1e9 + mintRent / 1e9 + LAUNCH_RENT_SOL, ...buyerLamports.map((l) => Number(l) / 1e9 + BUYER_RENT_SOL)];
    // A pool buy may spend its quote plus the slippage: quoted off that much less, so the most it spends is the SOL typed.
    const buyerQuotes = buyerLamports.map((l) => (l * 100n) / BigInt(100 + POOL_BUY_SLIPPAGE_PCT));
    needs[needs.length - 1]! += tip / 1e9;
    for (const [i, need] of needs.entries()) {
      if (balances[i]! / 1e9 < need) return fail(`${keys[i]!.slice(0, 4)}… holds ${(balances[i]! / 1e9).toFixed(4)} SOL; its part needs about ${need.toFixed(4)}`);
    }

    const userAta = getAssociatedTokenAddressSync(mint.publicKey, user.publicKey, false, TOKEN_2022_PROGRAM_ID);
    const mintIxs = [
      SystemProgram.createAccount({ fromPubkey: user.publicKey, newAccountPubkey: mint.publicKey, space: mintLen, lamports: mintRent, programId: TOKEN_2022_PROGRAM_ID }),
      // No pointer authority: the metadata address can never be repointed.
      createInitializeMetadataPointerInstruction(mint.publicKey, null, mint.publicKey, TOKEN_2022_PROGRAM_ID),
      createInitializeMintInstruction(mint.publicKey, POOL_DECIMALS, user.publicKey, null, TOKEN_2022_PROGRAM_ID),
      createInitializeInstruction({ programId: TOKEN_2022_PROGRAM_ID, metadata: mint.publicKey, updateAuthority: user.publicKey, mint: mint.publicKey, mintAuthority: user.publicKey, name: meta.name, symbol: meta.symbol, uri: p.uri }),
      // Metadata frozen and supply fixed: what buyers and GMGN check first.
      createUpdateAuthorityInstruction({ programId: TOKEN_2022_PROGRAM_ID, metadata: mint.publicKey, oldAuthority: user.publicKey, newAuthority: null }),
      createAssociatedTokenAccountIdempotentInstruction(user.publicKey, userAta, user.publicKey, mint.publicKey, TOKEN_2022_PROGRAM_ID),
      createMintToInstruction(mint.publicKey, userAta, user.publicKey, POOL_SUPPLY, [], TOKEN_2022_PROGRAM_ID),
      createSetAuthorityInstruction(mint.publicKey, user.publicKey, AuthorityType.MintTokens, null, [], TOKEN_2022_PROGRAM_ID),
    ];

    const [gcInfo, fcInfo] = await conn.getMultipleAccountsInfo([GLOBAL_CONFIG_PDA, PUMP_AMM_FEE_CONFIG_PDA]);
    if (!gcInfo) return fail("PumpSwap global config not found");
    const globalConfig = PUMP_AMM_SDK.decodeGlobalConfig(gcInfo);
    const feeConfig = fcInfo ? PUMP_AMM_SDK.decodeFeeConfig(fcInfo) : null;
    // The mint and pool do not exist yet inside the bundle, so the SDK's on-chain reads are built here by hand.
    // The bump for the hand-built Pool: same seeds as the SDK's poolPda, checked against it so a seed change cannot slip by.
    const [poolKey, poolBump] = PublicKey.findProgramAddressSync([Buffer.from("pool"), Buffer.from([0, 0]), user.publicKey.toBuffer(), mint.publicKey.toBuffer(), NATIVE_MINT.toBuffer()], PUMP_AMM_PROGRAM_ID);
    if (!poolKey.equals(poolPda(0, user.publicKey, mint.publicKey, NATIVE_MINT))) return fail("pool address does not match the SDK's: pump-swap-sdk changed its seeds");
    const poolBase = getAssociatedTokenAddressSync(mint.publicKey, poolKey, true, TOKEN_2022_PROGRAM_ID);
    const poolQuote = getAssociatedTokenAddressSync(NATIVE_MINT, poolKey, true, TOKEN_PROGRAM_ID);
    const amm = new PumpAmmSdk();
    const poolIxs = await amm.createPoolInstructions(
      {
        index: 0,
        baseMint: mint.publicKey,
        quoteMint: NATIVE_MINT,
        creator: user.publicKey,
        globalConfig,
        poolKey,
        poolBaseTokenAccount: poolBase,
        poolQuoteTokenAccount: poolQuote,
        baseTokenProgram: TOKEN_2022_PROGRAM_ID,
        quoteTokenProgram: TOKEN_PROGRAM_ID,
        userBaseTokenAccount: userAta,
        userQuoteTokenAccount: getAssociatedTokenAddressSync(NATIVE_MINT, user.publicKey, true, TOKEN_PROGRAM_ID),
        userBaseAccountInfo: null,
        userQuoteAccountInfo: null,
        poolBaseAccountInfo: null,
        poolQuoteAccountInfo: null,
      },
      bn(baseIn),
      bn(quoteIn),
    );
    // The pool as create_pool leaves it: no coin creator, no creator fee, empty fee buckets.
    const pool = {
      poolBump,
      index: 0,
      creator: user.publicKey,
      baseMint: mint.publicKey,
      quoteMint: NATIVE_MINT,
      lpMint: lpMintPda(poolKey),
      poolBaseTokenAccount: poolBase,
      poolQuoteTokenAccount: poolQuote,
      lpSupply: new BN(0),
      coinCreator: PublicKey.default,
      isMayhemMode: false,
      isCashbackCoin: false,
      virtualQuoteReserves: new BN(0),
      creatorFeeBps: new BN(0),
      canEditCreatorFee: false,
      isHolderReward: false,
      protocolFees: new BN(0),
      creatorFees: new BN(0),
    };
    const baseMintAccount: RawMint = { mintAuthorityOption: 0, mintAuthority: PublicKey.default, supply: POOL_SUPPLY, decimals: POOL_DECIMALS, isInitialized: true, freezeAuthorityOption: 0, freezeAuthority: PublicKey.default };
    // Full-size stand-in for the pool account: the SDK only checks its length (no extend_account needed on a new pool).
    const poolAccountInfo = { data: Buffer.alloc(POOL_ACCOUNT_NEW_SIZE), executable: false, lamports: 0, owner: PUMP_AMM_PROGRAM_ID };
    // Each buy quoted with the SDK's own buyQuoteInput (its fees and rounding, no creator fee for an unset coin creator),
    // in bundle order: the next buy sees the tokens taken out and the SOL left in (the swapped part plus the LP fee, which
    // stays in the pool; the protocol fee leaves it).
    const est: { base: bigint; baseReserve: bigint; quoteReserve: bigint }[] = [];
    for (const [i, q] of buyerQuotes.entries()) {
      const before = i === 0 ? { baseReserve: baseIn, quoteReserve: quoteIn } : est[i - 1]!;
      const quoted = buyQuoteInput({ quote: bn(q), slippage: POOL_BUY_SLIPPAGE_PCT, baseReserve: bn(before.baseReserve), quoteReserve: bn(before.quoteReserve), virtualQuoteReserves: new BN(0), globalConfig, baseMintAccount, baseMint: mint.publicKey, coinCreator: PublicKey.default, creator: user.publicKey, feeConfig, quoteMint: NATIVE_MINT, isMayhemMode: false, creatorFeeBps: new BN(0) });
      const fees = computeFeesBps({ globalConfig, feeConfig, creator: user.publicKey, baseMintSupply: bn(POOL_SUPPLY), baseMint: mint.publicKey, baseReserve: bn(before.baseReserve), quoteReserve: bn(before.quoteReserve), quoteMint: NATIVE_MINT, isMayhemMode: false, creatorFeeBps: new BN(0) });
      const swapped = BigInt(quoted.internalQuoteWithoutFees.toString());
      const base = BigInt(quoted.base.toString());
      est.push({ base, baseReserve: before.baseReserve - base, quoteReserve: before.quoteReserve + swapped + (swapped * BigInt(fees.lpFeeBps.toString())) / 10_000n });
    }
    const buyerIxs = await Promise.all(
      buyers.map((b, i) => {
        const before = i === 0 ? { baseReserve: baseIn, quoteReserve: quoteIn } : est[i - 1]!;
        return amm.buyQuoteInput(
          {
            globalConfig,
            feeConfig,
            poolKey,
            poolAccountInfo,
            pool,
            poolBaseAmount: bn(before.baseReserve),
            poolQuoteAmount: bn(before.quoteReserve),
            baseTokenProgram: TOKEN_2022_PROGRAM_ID,
            quoteTokenProgram: TOKEN_PROGRAM_ID,
            baseMint: mint.publicKey,
            baseMintAccount,
            user: b.kp.publicKey,
            userBaseTokenAccount: getAssociatedTokenAddressSync(mint.publicKey, b.kp.publicKey, true, TOKEN_2022_PROGRAM_ID),
            userQuoteTokenAccount: getAssociatedTokenAddressSync(NATIVE_MINT, b.kp.publicKey, true, TOKEN_PROGRAM_ID),
            userBaseAccountInfo: null,
            userQuoteAccountInfo: null,
          },
          bn(buyerQuotes[i]!),
          POOL_BUY_SLIPPAGE_PCT,
          { v2: true },
        );
      }),
    );

    const plan: { payer: Keypair; body: TransactionInstruction[]; signers: Keypair[] }[] = [
      { payer: user, body: mintIxs, signers: [user, mint] },
      { payer: user, body: poolIxs, signers: [user] },
      ...buyers.map((b, i) => ({ payer: b.kp, body: buyerIxs[i]!, signers: [b.kp] })),
    ];
    const lastPayer = buyers.length ? buyers.at(-1)!.kp : user;
    plan.at(-1)!.body.push(jitoTipIx(lastPayer.publicKey, tip));
    const { blockhash } = await conn.getLatestBlockhash("confirmed");
    const txs = plan.map((t) => {
      const message = new TransactionMessage({ payerKey: t.payer.publicKey, recentBlockhash: blockhash, instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: POOL_TX_CU }), ...t.body] });
      const tx = new VersionedTransaction(message.compileToV0Message());
      tx.sign(t.signers);
      return tx;
    });
    const sizes = txs.map((tx) => tx.serialize().length);
    if (sizes.some((n) => n > TX_MAX_BYTES)) return fail(`transaction is ${Math.max(...sizes)} bytes, over ${TX_MAX_BYTES}`);

    const pct = (t: bigint) => Number((t * 1_000_000n) / POOL_SUPPLY) / 10_000;
    const holdings: LaunchHolding[] = buyers.map((b, i) => ({ wallet: keys[i + 1]!, sol: b.sol.trim(), tokens: est[i]!.base.toString(), supplyPct: pct(est[i]!.base) }));
    const quoted = {
      mint: mint.publicKey.toBase58(),
      pool: poolKey.toBase58(),
      poolSol: p.poolSol.trim(),
      keptPct: pct(POOL_SUPPLY - baseIn),
      holdings,
      bundlePct: pct(est.reduce((n, e) => n + e.base, 0n)),
      sizes,
    };
    if (!live) {
      const sim = await conn.simulateTransaction(txs[0]!, { sigVerify: false });
      if (sim.value.err) return fail(`mint simulation failed: ${JSON.stringify(sim.value.err)} ${sim.value.logs?.slice(-3).join(" | ") ?? ""}`);
      // The pool and buy txs need the mint on chain first, so only a live bundle checks them (Jito simulates it whole).
      return { ok: true, live, note: "quote only (PUMP_LIVE off): built, mint tx simulated; the pool and buy txs are only checked by a live bundle, nothing sent", ...quoted };
    }
    const result = await landBundle(conn, txs, { live, ...quoted }, LAUNCH_NOTES);
    await appendFile(LAUNCH_LOG, `${JSON.stringify({ at: Date.now(), wallet: keys[0], name: p.name, symbol: p.symbol, uri: p.uri, mode: "pool", poolPct: p.poolPct, ...result })}\n`).catch(() => undefined);
    return result;
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}

/** Burn every LP token of a direct-launch pool the signing wallet holds: its SOL and tokens are then locked in the pool for good. */
export async function burnLp(poolAddress: string): Promise<{ ok: boolean; error?: string; note?: string; signature?: string }> {
  if (!settings().live) return { ok: false, error: "quote only (PUMP_LIVE off): nothing burned" };
  try {
    const conn = rpcConnection();
    const user = keypair();
    const lpMint = lpMintPda(new PublicKey(poolAddress));
    const lpAta = lpMintAta(lpMint, user.publicKey);
    const amount = tokenAccountAmount((await conn.getAccountInfo(lpAta, "confirmed"))?.data);
    if (amount === 0n) return { ok: false, error: "this wallet holds no LP tokens of that pool" };
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
    const tx = new VersionedTransaction(new TransactionMessage({ payerKey: user.publicKey, recentBlockhash: blockhash, instructions: [createBurnInstruction(lpAta, lpMint, user.publicKey, amount, [], TOKEN_2022_PROGRAM_ID)] }).compileToV0Message());
    tx.sign([user]);
    const signature = await conn.sendRawTransaction(tx.serialize());
    const done = await conn.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
    if (done.value.err) return { ok: false, signature, error: `burn failed on chain: ${JSON.stringify(done.value.err)}` };
    return { ok: true, signature, note: "LP burned: the pool's liquidity is locked for good" };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
