import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";

/**
 * pump.fun usernames for wallets, shown next to copied wallets. pump.fun blocks UK requests, so a
 * name is only fetched while a VPN is on; once seen it is saved to data/wallet-names.json and stays.
 */

const FILE = "data/wallet-names.json";
const USER = "https://frontend-api-v3.pump.fun/users/";
// A blocked or failed lookup is tried again at most this often per wallet.
const RETRY_MS = 60_000;

type Names = { names: Map<string, string>; tried: Map<string, number> };

function store(): Names {
  const g = globalThis as typeof globalThis & { __pfbotNames?: Names };
  if (!g.__pfbotNames) {
    let saved: Record<string, string> = {};
    try {
      saved = JSON.parse(readFileSync(FILE, "utf8")) as Record<string, string>;
    } catch {
      // no file yet
    }
    g.__pfbotNames = { names: new Map(Object.entries(saved)), tried: new Map() };
  }
  return g.__pfbotNames;
}

/** The saved pump.fun username, or undefined. Starts a lookup in the background when it has none. */
export function pumpName(wallet: string): string | undefined {
  const s = store();
  const hit = s.names.get(wallet);
  if (hit) return hit;
  if (Date.now() - (s.tried.get(wallet) ?? 0) >= RETRY_MS) {
    s.tried.set(wallet, Date.now());
    void lookup(wallet);
  }
  return undefined;
}

async function lookup(wallet: string): Promise<void> {
  try {
    const res = await fetch(USER + wallet, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8_000) });
    // Blocked (UK without VPN) answers with an HTML redirect page: not JSON, so this throws.
    const body = (await res.json()) as { username?: unknown };
    const name = typeof body.username === "string" ? body.username.trim() : "";
    if (!res.ok || !name) return;
    const s = store();
    s.names.set(wallet, name);
    await mkdir("data", { recursive: true });
    await writeFile(FILE, JSON.stringify(Object.fromEntries(s.names), null, 1) + "\n");
  } catch {
    // blocked or down: tried again after RETRY_MS
  }
}
