/** Launch tab: coin metadata rules and JSON (ported from the coin repo, packages/chain templates.ts and apps/signer metadata.ts). */

export const MAX_COIN_IMAGE_BYTES = 1_000_000;
/** Rent for the mint, curve and accounts (coin repo D5: ~0.016) plus fees and the buyer's first-trade accounts. */
export const LAUNCH_RENT_SOL = 0.03;
/** Rent for a buyer's token account and its tx fee. */
export const BUYER_RENT_SOL = 0.005;
export const IMAGE_TYPES: Record<string, string> = { "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp" };

/** Throws on what create_v2 or pump.fun would refuse: name up to 32 bytes, symbol up to 10, uri up to 200. */
export function validateMetadata(name: string, symbol: string, uri: string): void {
  const bytes = (s: string) => new TextEncoder().encode(s).length;
  if (!name.trim() || bytes(name) > 32) throw new Error("name must be 1 to 32 characters");
  if (!symbol.trim() || bytes(symbol) > 10) throw new Error("ticker must be 1 to 10 characters");
  if (!/^https?:\/\//.test(uri) || bytes(uri) > 200) throw new Error("metadata uri must be an http(s) link of at most 200 characters");
}

export type CoinFields = { name: string; symbol: string; description: string; twitter?: string; telegram?: string; website?: string };

/** The JSON pump.fun reads from a coin's uri. */
export function coinMetadata(p: CoinFields & { image: string }) {
  return {
    name: p.name,
    symbol: p.symbol,
    description: p.description,
    image: p.image,
    showName: true,
    createdOn: "https://pump.fun",
    ...(p.twitter ? { twitter: p.twitter } : {}),
    ...(p.telegram ? { telegram: p.telegram } : {}),
    ...(p.website ? { website: p.website } : {}),
  };
}

/**
 * Tokens each buy in a bundle gets, in order, on one curve: each takes what its running SOL total buys minus what the
 * buys before it took (a curve buy's price depends only on what was bought before it).
 */
export function cumulativeShares(sols: bigint[], quote: (lamports: bigint) => bigint): bigint[] {
  let sum = 0n;
  let before = 0n;
  return sols.map((sol) => {
    sum += sol;
    const through = sum > 0n ? quote(sum) : 0n;
    const mine = through - before;
    before = through;
    return mine;
  });
}

/** pump.fun's fee sharing limit (TooManyShareholdersError). */
export const MAX_SHAREHOLDERS = 10;

/** Throws unless the split is 1 to 10 distinct addresses, each above 0 bps, summing to 10,000 (100%). */
export function validateShares(shares: { address: string; bps: number }[]): void {
  if (!shares.length || shares.length > MAX_SHAREHOLDERS) throw new Error(`a fee split takes 1 to ${MAX_SHAREHOLDERS} wallets`);
  if (new Set(shares.map((s) => s.address)).size !== shares.length) throw new Error("a wallet is in the fee split twice");
  if (shares.some((s) => !Number.isInteger(s.bps) || s.bps <= 0)) throw new Error("each fee share must be above 0%, in steps of 0.01%");
  const total = shares.reduce((n, s) => n + s.bps, 0);
  if (total !== 10_000) throw new Error(`fee shares add up to ${total / 100}%, not 100%`);
}

/** A token account's raw amount: the u64 at byte 64 (after mint and owner), same layout in Token and Token-2022. */
export function tokenAccountAmount(data: Uint8Array | null | undefined): bigint {
  if (!data || data.length < 72) return 0n;
  return new DataView(data.buffer, data.byteOffset + 64, 8).getBigUint64(0, true);
}

/** data/launches.jsonl rows that put a coin on chain (landed or maybe landed), newest first; bad lines are skipped. */
export function parseLaunchLog<T extends { mint?: string; ok?: boolean; pending?: boolean; at?: number }>(text: string): T[] {
  const rows: T[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as T;
      if (row.mint && (row.ok || row.pending)) rows.push(row);
    } catch {
      // A line cut short by a crash mid-write: the rest of the log still reads.
    }
  }
  return rows.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
}
