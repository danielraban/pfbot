// Take profit and stop loss on an extra wallet's coins (Accounts wallets: no bot there). Each order is one coin in one
// wallet: sell all of it once the live cap is tpPct above or slPct below the entry it was set at. Kept in
// data/wallet-orders.json so a restart keeps them; priced by the tape's own ticks, page open or not.
import { appendFile, copyFile, readFile, rename, writeFile } from "node:fs/promises";
import { accountSigner } from "./accounts";
import { changePct, orderTriggered as triggered } from "./cost";
import { settings } from "./env";
import { orderMints, onCap } from "./tape";
import { bags, entries, sell, withSigner } from "./trade";

export const ORDERS_FILE = "data/wallet-orders.json";
const ORDERS_LOG = "data/wallet-orders.jsonl";
// A failed sell is tried again on a later tick, no sooner than this; after MAX_TRIES the order is dropped (logged).
// A pending sell: the wallet is read this long after; coin gone = done, still held = a failed try.
const RETRY_MS = 10_000;
const MAX_TRIES = 3;
// Each order's coin is priced every tick, page open or not: a ceiling on what that costs in Helius credits.
const MAX_ORDERS = 20;

/** entry: SOL per token at set time (fees in). tpPct / slPct: null = that side off. at: set time, the order's identity. */
export type WalletOrder = { wallet: string; mint: string; symbol: string; entry: number; tpPct: number | null; slPct: number | null; at: number };

/** started: the listener is on (once per process). loaded: the saved file was read, so a save cannot overwrite orders. */
type State = { orders: WalletOrder[]; firing: Set<string>; tries: Map<string, { n: number; at: number }>; started: boolean; loaded: boolean; saving: Promise<void> };
const g = globalThis as unknown as { __pfbotOrders?: State };
const state = (): State => (g.__pfbotOrders ??= { orders: [], firing: new Set(), tries: new Map(), started: false, loaded: false, saving: Promise.resolve() });
const key = (o: { wallet: string; mint: string }) => `${o.wallet}|${o.mint}`;

/** One write at a time (two orders firing on one tick both save): each writes the list as it is when its turn comes. */
function save(): Promise<void> {
  const s = state();
  orderMints(s.orders.map((o) => o.mint));
  s.saving = s.saving.then(async () => {
    const tmp = `${ORDERS_FILE}.tmp`;
    await writeFile(tmp, JSON.stringify(s.orders, null, 1));
    await rename(tmp, ORDERS_FILE);
  });
  // The chain goes on after a failed write; the caller still hears of it.
  const mine = s.saving;
  s.saving = mine.catch((err) => console.error(`${ORDERS_FILE} not saved:`, err instanceof Error ? err.message : err));
  return mine;
}

const log = (row: Record<string, unknown>) => appendFile(ORDERS_LOG, JSON.stringify({ at: Date.now(), ...row }) + "\n").catch(() => undefined);

export function listOrders(wallet?: string): WalletOrder[] {
  return state().orders.filter((o) => !wallet || o.wallet === wallet);
}

/** Sets (or replaces) the coin's order at the wallet's entry now. Refused with no entry: nothing to measure % from. */
export async function setOrder(wallet: string, mint: string, tpPct: number | null, slPct: number | null): Promise<WalletOrder> {
  const ok = (n: number | null) => n == null || (Number.isFinite(n) && n > 0);
  if (!ok(tpPct) || !ok(slPct)) throw new Error("take profit and stop loss must be % above 0");
  if (slPct != null && slPct >= 100) throw new Error("stop loss must be under 100%");
  if (tpPct == null && slPct == null) throw new Error("set a take profit, a stop loss or both");
  const s = state();
  if (!s.loaded) throw new Error("orders are not loaded (see the server log): not set, so the saved ones are not overwritten");
  const full = () => !s.orders.some((o) => key(o) === key({ wallet, mint })) && s.orders.length >= MAX_ORDERS;
  if (full()) throw new Error(`${MAX_ORDERS} orders already: clear one first`);
  const kp = await accountSigner(wallet);
  // bags() first: entries() reads the token accounts it stores for this wallet. 0 hops: an order measures from this
  // wallet's own buys only, never from the entry of a wallet that sent it the coin.
  const { bag, entry } = await withSigner(kp, async () => {
    const list = await bags();
    return { bag: list.find((b) => b.mint === mint), entry: (await entries(0))[mint]?.entry ?? null };
  });
  if (!bag) throw new Error("this wallet holds none of that coin");
  // The desk may still show a % for a coin sent in from another wallet (the sender's entry); orders measure own buys only.
  if (!entry) throw new Error("no buy of this coin by this wallet (a coin only sent in has no own entry): no entry to measure from");
  // Again after the reads: two Sets at once both passed the first check.
  if (full()) throw new Error(`${MAX_ORDERS} orders already: clear one first`);
  const order: WalletOrder = { wallet, mint, symbol: bag.symbol || mint.slice(0, 6), entry, tpPct, slPct, at: Date.now() };
  const was = s.orders;
  s.orders = [...s.orders.filter((o) => key(o) !== key(order)), order];
  s.tries.delete(key(order));
  try {
    await save();
  } catch (err) {
    // Not saved: not armed either, so what the desk is told is what runs.
    s.orders = was;
    orderMints(s.orders.map((o) => o.mint));
    throw err;
  }
  void log({ kind: "set", ...order });
  return order;
}

/** at: clear only that order, not one set again since (an Update while its sell was out). */
export async function clearOrder(wallet: string, mint: string, why = "cleared", at?: number): Promise<void> {
  const s = state();
  const k = key({ wallet, mint });
  if (!s.orders.some((o) => key(o) === k && (at == null || o.at === at))) return;
  s.orders = s.orders.filter((o) => key(o) !== k);
  s.tries.delete(k);
  await save();
  void log({ kind: "clear", wallet, mint, why });
}

/**
 * After a pending sell (from an order or a hand Sell all): reads the wallet RETRY_MS later. Coin gone: the order is
 * done, whatever the price does next (a rebuy must not meet it). Still held: one failed try (at most MAX_TRIES sends).
 */
export function settleAfterPending(wallet: string, mint: string, at?: number): void {
  setTimeout(() => {
    // A hand Sell all on a coin with no order: nothing to settle, no wallet read.
    if (!state().orders.some((x) => x.wallet === wallet && x.mint === mint)) return;
    void (async () => {
      const held = await withSigner(await accountSigner(wallet), () => bags()).then((list) => list.some((b) => b.mint === mint));
      const o = state().orders.find((x) => x.wallet === wallet && x.mint === mint && (at == null || x.at === at));
      if (!o) return;
      if (!held) await clearOrder(wallet, mint, "pending sell landed", o.at);
      else await later(o, "sell pending, not landed");
    })().catch((err) => console.error("wallet orders: pending sell check failed:", err instanceof Error ? err.message : err));
  }, RETRY_MS);
}

/** Waits RETRY_MS; a failure also counts toward MAX_TRIES, after which the order is dropped. */
async function later(o: WalletOrder, failed: string | null): Promise<void> {
  const s = state();
  // Set again while this one's sell was out: the new order starts its own count.
  if (!s.orders.some((x) => key(x) === key(o) && x.at === o.at)) return;
  const t = s.tries.get(key(o)) ?? { n: 0, at: 0 };
  t.at = Date.now();
  if (failed != null) t.n += 1;
  s.tries.set(key(o), t);
  if (t.n >= MAX_TRIES) await clearOrder(o.wallet, o.mint, `dropped after ${MAX_TRIES} failed sells: ${failed}`, o.at);
}

async function fire(o: WalletOrder, side: "tp" | "sl", capSol: number): Promise<void> {
  const s = state();
  const k = key(o);
  s.firing.add(k);
  try {
    const kp = await accountSigner(o.wallet);
    // As the bot's full exits: exit slippage, full tip and priority fee ("loss" for a stop).
    const r = await withSigner(kp, () => sell(o.mint, settings().exitSlippageBps, 1, undefined, false, side === "sl" ? "loss" : true));
    void log({ kind: "fire", side, wallet: o.wallet, mint: o.mint, symbol: o.symbol, pct: changePct(o.entry, capSol), ok: r.ok, sent: r.sent, pending: r.pending, signature: r.signature, error: r.error });
    // Landed: done. Pending: no new send until the wallet read says whether it landed (settleAfterPending).
    if (r.ok && r.sent && !r.pending) await clearOrder(o.wallet, o.mint, side === "tp" ? "take profit sold" : "stop loss sold", o.at);
    else if (r.ok && r.sent) {
      s.tries.set(k, { n: s.tries.get(k)?.n ?? 0, at: Date.now() + RETRY_MS });
      settleAfterPending(o.wallet, o.mint, o.at);
    } else await later(o, r.error ?? "not sent");
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    void log({ kind: "fire", side, wallet: o.wallet, mint: o.mint, ok: false, error });
    await later(o, error).catch(() => undefined);
  } finally {
    s.firing.delete(k);
  }
}

/** Loads the saved orders and watches the tape's ticks. Once per process. */
export async function startWalletOrders(): Promise<void> {
  const s = state();
  if (s.started) return;
  s.started = true;
  try {
    const raw: unknown = JSON.parse(await readFile(ORDERS_FILE, "utf8"));
    if (!Array.isArray(raw)) throw new Error("not a list");
    s.orders = raw as WalletOrder[];
    s.loaded = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") s.loaded = true;
    else {
      // Set stays refused (loaded false) until the file is fixed and the server restarted: it is never overwritten.
      const aside = `${ORDERS_FILE}.bad-${Date.now()}`;
      await copyFile(ORDERS_FILE, aside).catch(() => undefined);
      console.error(`${ORDERS_FILE} cannot be read (copy tried at ${aside}), no orders loaded, Set refused:`, err instanceof Error ? err.message : err);
    }
  }
  orderMints(s.orders.map((o) => o.mint));
  onCap((tick) => {
    // Inside the tape's publish loop: a throw here would cut off the listeners after it.
    try {
      // Mayhem and non-SOL curves get no SOL price (the tape sends them as mayhem): an order there could never fire.
      if (tick.mayhem) {
        for (const o of s.orders) if (o.mint === tick.mint) void clearOrder(o.wallet, o.mint, "mayhem or non-SOL curve: no SOL price to watch", o.at);
        return;
      }
      // Quote mode sends nothing, so a hit order would quote again on every tick: it waits armed instead.
      if (!(tick.marketCapSol > 0) || !settings().live) return;
      for (const o of s.orders) {
        if (o.mint !== tick.mint || s.firing.has(key(o))) continue;
        const t = s.tries.get(key(o));
        if (t && Date.now() - t.at < RETRY_MS) continue;
        const side = triggered(o, tick.marketCapSol);
        if (side) void fire(o, side, tick.marketCapSol);
      }
    } catch (err) {
      console.error("wallet orders tick:", err instanceof Error ? err.message : err);
    }
  });
}
