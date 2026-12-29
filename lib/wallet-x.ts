import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { gmgn, gmgnBackoff } from "./gmgn";
import { parseWalletX, type WalletX } from "./wallet-score";

/**
 * A wallet's GMGN profile (X handle, X name, followers), shown in the Wallets table. Saved to
 * data/wallet-x.json; a wallet with none is asked again after a day (one may be linked later).
 */

const FILE = "data/wallet-x.json";
// No X link yet: asked again daily. Linked: weekly, for a renamed handle or new follower count.
const RECHECK_MS = 24 * 60 * 60_000;
const RECHECK_LINKED_MS = 7 * RECHECK_MS;
const RETRY_MS = 5 * 60_000;
// After a 429, a missing key or no CLI: no lookups for this long.
const PAUSE_MS = 30 * 60_000;

// busy: one lookup at a time, which also keeps the file writes one at a time.
type Store = { saved: Map<string, WalletX>; tried: Map<string, number>; busy: boolean; pausedUntil: number };

function store(): Store {
  const g = globalThis as typeof globalThis & { __pfbotWalletX?: Store };
  if (!g.__pfbotWalletX) {
    let saved: Record<string, WalletX> = {};
    try {
      saved = JSON.parse(readFileSync(FILE, "utf8")) as Record<string, WalletX>;
    } catch {
      // no file yet
    }
    g.__pfbotWalletX = { saved: new Map(Object.entries(saved)), tried: new Map(), busy: false, pausedUntil: 0 };
  }
  return g.__pfbotWalletX;
}

/** The saved profile, or null. Starts one background lookup at a time when it is missing or stale. */
export function walletX(wallet: string): WalletX | null {
  const s = store();
  const hit = s.saved.get(wallet) ?? null;
  const stale = !hit || Date.now() - hit.at >= (hit.handle ? RECHECK_LINKED_MS : RECHECK_MS);
  const can = Boolean(process.env.GMGN_API_KEY?.trim()) && !s.busy && Date.now() >= s.pausedUntil;
  if (stale && can && Date.now() - (s.tried.get(wallet) ?? 0) >= RETRY_MS) {
    s.tried.set(wallet, Date.now());
    s.busy = true;
    void lookup(wallet).finally(() => {
      s.busy = false;
    });
  }
  return hit;
}

async function lookup(wallet: string): Promise<void> {
  try {
    const raw = await gmgn(["portfolio", "stats", "--chain", "sol", "--wallet", wallet, "--period", "7d"], "display");
    const s = store();
    s.saved.set(wallet, parseWalletX(raw, Date.now()));
    await mkdir("data", { recursive: true });
    await writeFile(`${FILE}.tmp`, JSON.stringify(Object.fromEntries(s.saved), null, 1) + "\n");
    await rename(`${FILE}.tmp`, FILE);
  } catch (err) {
    // Down: this wallet is tried again after RETRY_MS. Rate limited, no key or no CLI: all wait PAUSE_MS.
    const how = gmgnBackoff(err);
    if (how) store().pausedUntil = Date.now() + (how === "budget" ? 60_000 : PAUSE_MS);
  }
}
