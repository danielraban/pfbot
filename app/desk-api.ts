// The desk's calls to its own API routes.
import type { Bag, TradeResult } from "@/lib/trade";
import type { AutoState } from "./desk-format";

export async function trade(body: { action: "prefetch" | "buy" | "sell"; mint: string; sol?: string; fraction?: number; symbol?: string; stop?: boolean }): Promise<TradeResult> {
  return (await postTrade<TradeResult>(body)) ?? { ok: false, live: false, sent: false, error: "trade request failed" };
}

// The last answer: an unchanged one comes back as the same object, so the desk does not re-render on it.
let lastAuto: { text: string; state: AutoState } | null = null;

export async function fetchAuto(): Promise<AutoState | null> {
  try {
    const res = await fetch("/api/trade", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "auto" }) });
    const text = await res.text();
    if (lastAuto?.text !== text) lastAuto = { text, state: JSON.parse(text) as AutoState };
    return lastAuto.state;
  } catch {
    return null;
  }
}

export async function postTrade<T>(body: Record<string, unknown>): Promise<T | null> {
  try {
    const res = await fetch("/api/trade", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

/** The bot wallet's SOL and the chain slot it was read at; null when the read failed. */
export async function fetchBalance(): Promise<{ sol: number; slot: number } | null> {
  const r = await postTrade<{ sol: number | null; slot: number | null }>({ action: "balance" });
  return r?.sol != null && r.slot != null ? { sol: r.sol, slot: r.slot } : null;
}

export async function listEntries(): Promise<Record<string, { entry: number | null; firstSol: number | null }>> {
  return (await postTrade<Record<string, { entry: number | null; firstSol: number | null }>>({ action: "entries" })) ?? {};
}

export async function listBags(): Promise<Bag[] | null> {
  return postTrade<Bag[]>({ action: "bags" });
}
