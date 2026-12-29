import { AddressLookupTableAccount, PublicKey, TransactionInstruction, type VersionedTransaction } from "@solana/web3.js";
import { SOL_MINT } from "./launches.ts";

/**
 * Jupiter Swap API v2 Router path (GET /build): a quote plus raw instructions, no Jupiter fee.
 * Only for coins the desk cannot trade directly (no curve, foreign quote, no SOL pool). We build
 * the tx ourselves, so it carries our compute budget and Sender tip and lands through send().
 * Keyless works at 0.5 RPS; JUPITER_API_KEY (free from the Jupiter portal) raises that.
 */

const BUILD = "https://api.jup.ag/swap/v2/build";
export { SOL_MINT };

/**
 * What a copied wallet paid with or swapped into that is not a coin to copy: SOL, stablecoins,
 * staked SOL and majors. Copy detection follows any Jupiter or AMM swap, so these must be excluded.
 */
export const NOT_COINS = new Set([
  SOL_MINT,
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
  "USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA", // USDS
  "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo", // PYUSD
  "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn", // JitoSOL
  "mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So", // mSOL
  "bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1", // bSOL
  "jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v", // JupSOL
  "5oVNBeEEQvYi1cX3ir8Dx5n1P7pdxydbGF2X4TxVusJm", // INF
  "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", // JUP
]);
const BUILD_TIMEOUT_MS = 5_000;

export const TX_MAX_BYTES = 1232;

/** Serialized size; a message past the packet limit throws inside web3.js ("encoding overruns"), read as too large. */
export function txSize(tx: VersionedTransaction): number {
  try {
    return tx.serialize().length;
  } catch {
    return Infinity;
  }
}

type Ix = { programId: string; accounts: { pubkey: string; isSigner: boolean; isWritable: boolean }[]; data: string };

export type BuildResponse = {
  inAmount: string;
  outAmount: string;
  otherAmountThreshold: string;
  priceImpactPct?: string;
  routePlan?: { percent: number; swapInfo: { label?: string; inputMint: string; outputMint: string } }[];
  setupInstructions?: Ix[];
  swapInstruction: Ix;
  cleanupInstruction?: Ix | null;
  otherInstructions?: Ix[];
  addressesByLookupTableAddress?: Record<string, string[]> | null;
  error?: string;
};

export type JupRoute = {
  outAmount: bigint;
  minOut: bigint;
  impactPct: number;
  /** False when Jupiter sent no priceImpactPct: impactPct is then 0 and passes every impact cap. */
  impactKnown: boolean;
  /** Swap steps one after another (SOL -> PUMP -> coin is 2), not split legs of one step. */
  hops: number;
  labels: string[];
  ixs: TransactionInstruction[];
  alts: AddressLookupTableAccount[];
};

function ix(raw: Ix): TransactionInstruction {
  return new TransactionInstruction({
    programId: new PublicKey(raw.programId),
    keys: raw.accounts.map((a) => ({ pubkey: new PublicKey(a.pubkey), isSigner: a.isSigner, isWritable: a.isWritable })),
    data: Buffer.from(raw.data, "base64"),
  });
}

/** The /build reply as instructions and lookup tables. Its compute budget is dropped: send() sets ours. */
export function toRoute(body: BuildResponse): JupRoute {
  const plan = body.routePlan ?? [];
  // Legs that share an input mint are splits of one step; each distinct input mint is one hop.
  const hops = new Set(plan.map((leg) => leg.swapInfo.inputMint)).size;
  return {
    outAmount: BigInt(body.outAmount),
    minOut: BigInt(body.otherAmountThreshold),
    impactPct: Number(body.priceImpactPct ?? 0) * 100,
    impactKnown: body.priceImpactPct != null,
    hops,
    labels: [...new Set(plan.map((leg) => leg.swapInfo.label ?? "?"))],
    ixs: [
      ...(body.setupInstructions ?? []),
      ...(body.otherInstructions ?? []),
      body.swapInstruction,
      ...(body.cleanupInstruction ? [body.cleanupInstruction] : []),
    ].map(ix),
    // The reply carries every table's addresses, so no RPC lookup is needed.
    alts: Object.entries(body.addressesByLookupTableAddress ?? {}).map(
      ([key, addresses]) =>
        new AddressLookupTableAccount({
          key: new PublicKey(key),
          state: {
            deactivationSlot: BigInt("18446744073709551615"),
            lastExtendedSlot: 0,
            lastExtendedSlotStartIndex: 0,
            addresses: addresses.map((a) => new PublicKey(a)),
          },
        }),
    ),
  };
}

/** Quote and instructions for selling `amount` raw units of inputMint for outputMint. Throws with a readable reason. */
/** maxAccounts: lower it when the route shares a tx with other instructions (the bridge sell). */
export async function jupBuild(inputMint: string, outputMint: string, amount: bigint, taker: string, slippageBps: number, maxAccounts = 48): Promise<JupRoute> {
  const params = new URLSearchParams({
    inputMint,
    outputMint,
    amount: amount.toString(),
    taker,
    slippageBps: String(slippageBps),
    mode: "fast",
    // Room for our compute budget and tip transfer under the 1232-byte tx limit.
    maxAccounts: String(maxAccounts),
  });
  const key = process.env.JUPITER_API_KEY?.trim();
  const res = await fetch(`${BUILD}?${params}`, {
    headers: key ? { "x-api-key": key } : {},
    signal: AbortSignal.timeout(BUILD_TIMEOUT_MS),
  });
  if (res.status === 429) throw new Error("Jupiter busy: rate limit (429), nothing sent. Set JUPITER_API_KEY for more");
  // A 5xx or a non-JSON page is Jupiter having trouble, not proof there is no route: callers retry it.
  if (res.status >= 500) throw new Error(`Jupiter busy: HTTP ${res.status}, nothing sent`);
  const text = await res.text();
  let body: BuildResponse;
  try {
    body = JSON.parse(text) as BuildResponse;
  } catch {
    throw new Error(`Jupiter busy: unreadable reply (HTTP ${res.status}), nothing sent`);
  }
  // "no Jupiter route" only when Jupiter says so (400 "No routes found").
  if (res.status === 400 && /route/i.test(body.error ?? "")) throw new Error(`no Jupiter route: ${body.error}`);
  if (res.status === 401 || res.status === 403) throw new Error(`Jupiter busy: key refused (HTTP ${res.status}); check JUPITER_API_KEY`);
  if (!res.ok || body.error || !body.swapInstruction) throw new Error(`Jupiter busy: ${body.error ?? `HTTP ${res.status}`}, nothing sent`);
  return toRoute(body);
}
