import { solToLamports } from "./money.ts";

/** Group buy rules and reserve maths (lib/group-buy.ts), no I/O. */

export const GROUP_MAX = 5;
export type Pick = { wallet: string; sol: string };

/** Why this list of wallets cannot trade as a group, or null. `allowed`: our active extra wallets. */
export function walletsProblem(wallets: string[], allowed: string[], min: number): string | null {
  if (wallets.length < min || wallets.length > GROUP_MAX) return `pick ${min} to ${GROUP_MAX} wallets`;
  if (new Set(wallets).size !== wallets.length) return "a wallet is picked twice";
  if (wallets.some((w) => !allowed.includes(w))) return "only active extra wallets can trade as a group";
  return null;
}

/** Each wallet's spend in lamports. Throws when one is not above 0 or the total passes MAX_BUY_SOL. */
export function groupLamports(sols: string[], maxBuySol: string): bigint[] {
  const out = sols.map((s) => solToLamports(s.trim()));
  if (out.some((l) => l <= 0n)) throw new Error("each wallet needs SOL above 0");
  if (out.reduce((a, b) => a + b, 0n) > solToLamports(maxBuySol)) throw new Error(`the group's total is above MAX_BUY_SOL (${maxBuySol})`);
  return out;
}

/** Whether the panel's amounts pass the cap, in whole lamports as groupLamports counts (0.1 + 0.2 is not above 0.3). */
export function overCap(sols: string[], maxBuySol: string): boolean {
  const lamports = (s: string) => Math.round((Number(s) || 0) * 1e9);
  return sols.reduce((n, s) => n + lamports(s), 0) > lamports(maxBuySol);
}

type SellRow = { ok: boolean; sent?: boolean; pending?: boolean };

/** One line for a group sell, from its rows: a pending sell is not a sale, and a quote sold nothing. */
export function sellSummary(live: boolean, rows: SellRow[]): string {
  if (!live) return rows.every((r) => r.ok) ? "Quote only, nothing sent" : "Quote only, nothing sent; some quotes failed";
  const pending = rows.filter((r) => r.ok && r.pending).length;
  const sold = rows.filter((r) => r.ok && r.sent && !r.pending).length;
  return `Sold from ${sold} of ${rows.length}${pending ? `; ${pending} may still land, check before selling again` : ""}`;
}

/** What a buy of `tokens` moves on a curve: it keeps virtual quote x virtual tokens (the SOL side rounds up, as the program does). */
export function curveQuoteIn(virtualTokens: bigint, virtualQuote: bigint, tokens: bigint): bigint {
  return (tokens * virtualQuote) / (virtualTokens - tokens) + 1n;
}

/** SOL a pool keeps from a buy: the swapped part plus the LP fee (protocol and creator fees leave it). */
export function poolQuoteKept(swapped: bigint, lpFeeBps: bigint): bigint {
  return swapped + (swapped * lpFeeBps) / 10_000n;
}
