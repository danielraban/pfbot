/** The first whole base58 run of mint length in pasted text (a longer run, a tx signature, is not one). */
export const mintIn = (text: string) => /(?<![1-9A-HJ-NP-Za-km-z])[1-9A-HJ-NP-Za-km-z]{32,44}(?![1-9A-HJ-NP-Za-km-z])/.exec(text)?.[0];

/** The mint in a pump.fun coin link, with or without https:// (a profile link carries a wallet: not one). */
export const pumpCoinIn = (text: string) => /pump\.fun\/(?:advanced\/)?(?:coin\/)?([1-9A-HJ-NP-Za-km-z]{32,44})(?![1-9A-HJ-NP-Za-km-z])/.exec(text)?.[1];

/**
 * A coin's page: pump.fun (the user trades there by hand; GMGN and Axiom cost fees and lag). A coin known to be
 * from another launchpad, which pump.fun has no page for, opens on Dexscreener.
 */
export const coinUrl = (mint: string, onPump = true) => (onPump ? `https://pump.fun/coin/${mint}` : `https://dexscreener.com/solana/${mint}`);

/** A wallet's trades on pump.fun. */
export const walletUrl = (wallet: string) => `https://pump.fun/profile/${wallet}?tab=activity`;

/** A length of time: "3 min", "3 h", "12 d". */
export const span = (ms: number) => (ms < 3_600_000 ? `${Math.max(1, Math.round(ms / 60_000))} min` : ms < 172_800_000 ? `${Math.round(ms / 3_600_000)} h` : `${Math.round(ms / 86_400_000)} d`);

/** Dollar text for the desk's tables: short, rounded over $10k. */
export function formatUsd(n: number): string {
  if (n >= 999_500) return `$${(n / 1_000_000).toFixed(1)}m`;
  if (n >= 10_000) return `$${Math.round(n / 1_000)}k`;
  if (n >= 1_000) return `$${(n / 1_000).toFixed(1)}k`;
  return `$${Math.round(n)}`;
}

const UNITS: Record<string, number> = { k: 1e3, m: 1e6, b: 1e9 };

/** A dollar amount as typed: "100k", "$1.5m", "250,000". Null for anything else and for zero. Commas only group thousands, never with k/m/b: "1,5m" and "1,250m" are refused, not read as 15m and 1.25b. */
export function parseUsdAmount(text: string): number | null {
  const m = /^\$?(?:([1-9]\d{0,2}(?:,\d{3})+(?:\.\d*)?)|(\d+(?:\.\d*)?|\.\d+)([kmb])?)$/i.exec(text.replace(/\s/g, ""));
  const n = m ? Number((m[1] ?? m[2]!).replaceAll(",", "")) * (UNITS[(m[3] ?? "").toLowerCase()] ?? 1) : 0;
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * The supply a coin's market cap counts. pump.fun counts 1B for its coins and ignores burns, except a mayhem coin
 * (its real supply). A coin with no pump curve counts its real supply too.
 */
export const capSupply = (real: number, curve: { mayhem: boolean } | null): number => (curve && !curve.mayhem ? 1e9 : real);

/** What held coins are worth in USD at a market cap, before sell fees; P/L needs a cost. */
export function valueAtCap(tokens: number, capUsd: number, costUsd: number | null, supply: number): { usd: number; pnl: number | null; multiple: number | null } {
  const usd = (tokens * capUsd) / supply;
  return costUsd != null && costUsd > 0 ? { usd, pnl: usd - costUsd, multiple: usd / costUsd } : { usd, pnl: null, multiple: null };
}

/** A market cap limit: kept to one decimal, so $15.5k reads as the rule uses it. */
export function capLimit(n: number): string {
  if (n >= 999_950) return `$${+(n / 1_000_000).toFixed(1)}m`;
  return n >= 1_000 ? `$${+(n / 1_000).toFixed(1)}k` : `$${Math.round(n)}`;
}
