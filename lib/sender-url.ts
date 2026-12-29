/** Helius Sender tip accounts: one is paid on every send, always named in the tx itself (never loaded from a lookup table). */
export const TIP_ACCOUNTS = [
  "4ACfpUFoaSD9bfPdeu6DBt89gB6ENTeHBXCAi87NhDEE",
  "D2L6yPZ2FmmmTKPgzaMKdhu6EWZcTpLy1Vhx8uvZe7NZ",
  "9bnz4RShgq1hAnLnZbP8kbgBg1kEmcJBYQq3gQbmnSta",
  "5VY91ws6B2hMmBFRsXkoAAdsPHBJwRfBht4DXox3xkwn",
  "2nyhqdwKcJZR2vcqCyrYsaPVdAnFoJjiksCXJ7hfEYgD",
  "2q5pghRs6arqVjRvT5gfgWfWcHWmw1ZuCzphgd5KfWGJ",
  "wyvPkWjVZz1M8fHQnMMCDTQDbkManefNNhweYk5WkcF",
  "3KCKozbAaF75qEU33jtzozcJ29yJuaLJTy2jFdzUY8bT",
  "4vieeGHPYPG2MmyPRcYjdiDmmhN3ww7hsFNap8pVN3Ey",
  "4TQLFNWK8AovT1gFvda5jfw2oJeRMKEmw7aH6MGBJ3or",
];

const SENDER_MAX_TIP = 1_000_000;

/**
 * Helius Sender URL: attach the API key, and the cheap path when the tip is under 0.001 SOL.
 * The key goes on https only: a regional http endpoint (lon-sender...) would send it in plain text.
 * rebateAddress opts the send into Helius backrun rebates, paid there; Helius https hosts only.
 */
export function senderEndpoint(base: string, apiKey: string | undefined, tipLamports: number, rebateAddress?: string | null): string {
  const url = new URL(base);
  if (apiKey && url.protocol === "https:" && !url.searchParams.has("api-key")) url.searchParams.set("api-key", apiKey);
  if (tipLamports < SENDER_MAX_TIP) url.searchParams.set("swqos_only", "true");
  if (rebateAddress && url.protocol === "https:" && url.hostname.endsWith(".helius-rpc.com")) url.searchParams.set("rebate-address", rebateAddress);
  return url.toString();
}

/**
 * Sender endpoints the desk can pick, both https with HELIUS_API_KEY (senderEndpoint adds it). "gatekeeper"
 * is Helius's Gatekeeper edge (beta.helius-rpc.com), "mainnet" the standard host.
 */
export const GATEKEEPER_HOST = "beta.helius-rpc.com";
export const SENDER_REGIONS = ["gatekeeper", "mainnet"] as const;
export type SenderRegion = (typeof SENDER_REGIONS)[number];

export function isSenderRegion(x: unknown): x is SenderRegion {
  return typeof x === "string" && (SENDER_REGIONS as readonly string[]).includes(x);
}

/** A closed legacy Sender host: sender.helius-rpc.com or a regional lon-sender.helius-rpc.com. A bad URL is not one. */
export function isLegacySender(base: string): boolean {
  try {
    return /^([a-z]+-)?sender\.helius-rpc\.com$/.test(new URL(base).hostname);
  } catch {
    return false;
  }
}

/** Is this URL on the Gatekeeper host? A bad URL is not. */
export function isGatekeeper(url: string | null | undefined): boolean {
  if (!url || !URL.canParse(url)) return false;
  return new URL(url).hostname === GATEKEEPER_HOST;
}

/** A Helius RPC/websocket URL on Gatekeeper: only the mainnet.helius-rpc.com host moves (same path, key, credits). */
export function onGatekeeper(url: string): string {
  try {
    const u = new URL(url);
    if (u.hostname !== "mainnet.helius-rpc.com") return url;
    u.hostname = GATEKEEPER_HOST;
    return u.toString();
  } catch {
    return url;
  }
}

/** The Sender URL for a desk choice. */
export function regionSenderUrl(region: SenderRegion): string {
  return `https://${region === "gatekeeper" ? GATEKEEPER_HOST : "mainnet.helius-rpc.com"}/fast`;
}

/**
 * URL that keeps the Sender socket warm: the bare origin (401 or 404 without the key: no credits, no send). Gatekeeper
 * has no /ping and its docs say not to call the legacy one.
 */
export function senderPingUrl(base: string): string {
  const url = new URL(base);
  url.pathname = "/";
  url.search = "";
  return url.toString();
}

/** Reachable: any answer under 500 (Gatekeeper's bare origin says 401). */
export const senderUp = (r: Response) => r.status < 500;

/** Today's fixed priority fee, the most feeFor ever pays. */
export const MAX_CU_PRICE = 200_000;
const MIN_CU_PRICE = 10_000;
/** Priority fee, lamports, Helius recommends on Sender Max (its minimum is 5,000). */
const MAX_TIER_MIN_FEE = 10_000;
/** Sender's floor on the swqos_only path (0.000005 SOL). */
export const SENDER_MIN_TIP = 5_000;

/**
 * Tip and priority fee for one send, sized to the trade: tip plus priority fee near feePct of valueSol,
 * 90% of it as tip within [tipMin, tipMax]. Urgent sends (full auto exits) and feePct 0 pay tipMax and
 * MAX_CU_PRICE, as before. ponytail: a flat % of value, not the live fee market (Helius priority fee API).
 */
export function feeFor(valueSol: number, urgent: boolean, cuLimit: number, s: { feePct: number; tipMin: number; tipLamports: number }): { tipLamports: number; cuPrice: number } {
  if (urgent || s.feePct <= 0 || !(valueSol > 0)) return { tipLamports: s.tipLamports, cuPrice: MAX_CU_PRICE };
  const budget = (valueSol * 1e9 * s.feePct) / 100;
  const tipLamports = Math.round(Math.min(s.tipLamports, Math.max(s.tipMin, budget * 0.9)));
  // Sender Max (tip 0.001 SOL+) refuses a priority fee under 5,000 lamports; Helius recommends 10,000.
  const floor = tipLamports >= SENDER_MAX_TIP ? Math.ceil((MAX_TIER_MIN_FEE * 1e6) / cuLimit) : MIN_CU_PRICE;
  const cuPrice = Math.round(Math.min(MAX_CU_PRICE, Math.max(MIN_CU_PRICE, floor, ((budget * 0.1) / cuLimit) * 1e6)));
  return { tipLamports, cuPrice };
}
