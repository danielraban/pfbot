// The watched wallets' trades on one EVM chain (BNB Chain, Base) as they land: one WebSocket to a node, token Transfers
// to and from the wallets, each tx's receipt read once (tradesOf). No part of the Solana trade path.
import { BSC, topicOf, tradesOf, TRANSFER, type BnbTrade, type EvmChain, type Log, type Receipt } from "./bnb-pure.ts";

const GET_RESERVES = "0x0902f1ac";
const PRICE_MS = 60_000;
const CALL_MS = 8_000;
/** BNB makes a block about twice a second, Base every 2 s: this long with no message is a dead socket. */
const QUIET_MS = 20_000;
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 60_000;
/** A log can arrive just before its receipt is served. */
const RECEIPT_TRIES = 5;
const RECEIPT_WAIT_MS = 400;
const SEEN_MAX = 5_000;
const MISSED_MS = 10 * 60_000;

export type StreamStatus = { up: boolean; since: number; error: string | null; nativeUsd: number; wallets: number; /** Transactions whose receipt could not be read, last 10 min, and the node's last reason. */
  missed: number; missedWhy: string | null };
export type BnbStream = { status: () => StreamStatus; setWallets: (list: string[]) => void; balanceOf: (token: string, owner: string) => Promise<bigint>; stop: () => void };
/** ERC-20 balanceOf(address). */
const BALANCE_OF = "0x70a08231";

type Answer = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };
type PushedLog = Log & { transactionHash: string; blockNumber: string; blockTimestamp?: string; logIndex?: string; removed?: boolean };

export function bnbStream(url: string, onTrades: (trades: BnbTrade[]) => void, chain: EvmChain = BSC): BnbStream {
  let ws: WebSocket | null = null;
  let stopped = false;
  let up = false;
  let since = Date.now();
  let error: string | null = null;
  let nativeUsd = 0;
  let missedAt: number[] = [];
  let missedWhy: string | null = null;
  let wallets = new Set<string>();
  let subs: string[] = [];
  let backoff = RECONNECT_MIN_MS;
  let heardAt = 0;
  let nextId = 1;
  const waiting = new Map<number, Answer>();
  const seen = new Set<string>();
  const blockAt = new Map<string, number>();

  const mark = (on: boolean) => {
    if (on !== up) since = Date.now();
    up = on;
  };

  const call = (method: string, params: unknown[]): Promise<unknown> =>
    new Promise((resolve, reject) => {
      if (ws?.readyState !== WebSocket.OPEN) return reject(new Error("socket closed"));
      const id = nextId++;
      const timer = setTimeout(() => {
        waiting.delete(id);
        reject(new Error(`${method} timed out`));
      }, CALL_MS);
      waiting.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });

  async function readPrice(): Promise<void> {
    const { address, nativeFirst, usdDecimals } = chain.pricePair;
    const hex = String(await call("eth_call", [{ to: address, data: GET_RESERVES }, "latest"]));
    const r0 = Number(BigInt(`0x${hex.slice(2, 66)}`));
    const r1 = Number(BigInt(`0x${hex.slice(66, 130)}`));
    const [native, usd] = nativeFirst ? [r0 / 1e18, r1 / 10 ** usdDecimals] : [r1 / 1e18, r0 / 10 ** usdDecimals];
    if (usd > 0 && native > 0) nativeUsd = usd / native;
  }

  /** New filters first, then the old ones off: no gap, and a trade seen by both is dropped by `seen`. */
  let subscribing: Promise<void> = Promise.resolve();
  const subscribe = () =>
    (subscribing = subscribing
      .catch(() => undefined)
      .then(async () => {
        const old = subs;
        const topics = [...wallets].map(topicOf);
        subs = topics.length
          ? ((await Promise.all([
              call("eth_subscribe", ["logs", { topics: [TRANSFER, null, topics] }]),
              call("eth_subscribe", ["logs", { topics: [TRANSFER, topics] }]),
            ])) as string[])
          : [];
        for (const id of old) void call("eth_unsubscribe", [id]).catch(() => undefined);
      }));

  async function onLog(l: PushedLog): Promise<void> {
    const tx = l.transactionHash;
    if (l.removed || seen.has(tx)) return;
    seen.add(tx);
    if (seen.size > SEEN_MAX) seen.delete(seen.values().next().value!);
    const seenAt = Date.now();
    let receipt: Receipt | null = null;
    let why = "the node had no receipt";
    for (let i = 0; i < RECEIPT_TRIES && !receipt; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, RECEIPT_WAIT_MS));
      // The tx too, for the native coin sent with it: a curve buy logs only its fee.
      const [got, sent] = await Promise.all([call("eth_getTransactionReceipt", [tx]), call("eth_getTransactionByHash", [tx])]).catch((err: Error) => {
        why = err.message;
        return [null, null];
      });
      if (got && sent) receipt = { ...(got as Receipt), value: (sent as { value?: string }).value };
    }
    if (!receipt) {
      missedAt = [...missedAt.filter((at) => Date.now() - at < MISSED_MS), Date.now()];
      missedWhy = why;
      seen.delete(tx);
      return;
    }
    const at = (l.blockTimestamp ? Number(l.blockTimestamp) * 1000 : 0) || blockAt.get(l.blockNumber) || seenAt;
    const trades = tradesOf(receipt, wallets, nativeUsd, at, chain).map((t) => ({ ...t, seenAt, pos: Number(l.blockNumber) * 1e5 + Number(l.logIndex ?? 0) }));
    if (trades.length > 0) onTrades(trades);
  }

  function connect(): void {
    if (stopped) return;
    const mine = new WebSocket(url);
    ws = mine;
    heardAt = Date.now();
    mine.onopen = () => {
      subs = [];
      void (async () => {
        // The price first: trades are sized with it. Without it they still show, unsized, and relayed ones wait for GMGN.
        await readPrice().catch(() => undefined);
        await call("eth_subscribe", ["newHeads"]);
        await subscribe();
        mark(true);
        error = null;
        backoff = RECONNECT_MIN_MS;
      })().catch((err: Error) => {
        error = err.message;
        if (!up) mine.close();
      });
    };
    mine.onmessage = (m) => {
      heardAt = Date.now();
      let d: { id?: number; result?: unknown; error?: { message?: string }; params?: { result?: unknown } };
      try {
        d = JSON.parse(String(m.data));
      } catch {
        return;
      }
      if (d.id != null) {
        const a = waiting.get(d.id);
        if (!a) return;
        waiting.delete(d.id);
        clearTimeout(a.timer);
        if (d.error) a.reject(new Error(d.error.message ?? "node error"));
        else a.resolve(d.result);
        return;
      }
      const r = d.params?.result as (PushedLog & { number?: string; timestamp?: string }) | undefined;
      if (r?.topics) void onLog(r);
      else if (r?.number && r.timestamp) {
        blockAt.set(r.number, Number(r.timestamp) * 1000);
        if (blockAt.size > 200) blockAt.delete(blockAt.keys().next().value!);
      }
    };
    mine.onerror = () => {
      error ??= "connection failed";
    };
    mine.onclose = () => {
      if (ws !== mine) return;
      ws = null;
      mark(false);
      for (const a of waiting.values()) {
        clearTimeout(a.timer);
        a.reject(new Error("socket closed"));
      }
      waiting.clear();
      if (stopped) return;
      setTimeout(connect, backoff);
      backoff = Math.min(backoff * 2, RECONNECT_MAX_MS);
    };
  }

  // Before the timers: a URL WebSocket refuses throws here, and must leave none running.
  connect();
  const watchdog = setInterval(() => {
    if (!ws || Date.now() - heardAt < QUIET_MS) return;
    error = "no blocks from the node";
    const dead = ws;
    dead.close();
    // close() on a dead link can wait long for the other side: drop it now.
    dead.onclose?.call(dead, {} as CloseEvent);
  }, 5_000);
  const price = setInterval(() => void readPrice().catch(() => undefined), PRICE_MS);

  return {
    status: () => ({ up, since, error, nativeUsd, wallets: wallets.size, missed: missedAt.filter((at) => Date.now() - at < MISSED_MS).length, missedWhy }),
    setWallets: (list) => {
      const next = new Set(list.map((w) => w.toLowerCase()));
      if (next.size === wallets.size && [...next].every((w) => wallets.has(w))) return;
      wallets = next;
      // Whenever the socket is open, not only once up: a change during the first subscribe waits its turn behind it.
      if (ws?.readyState === WebSocket.OPEN) void subscribe().catch((err: Error) => {
        // Old filters may still run, for the old list: start clean.
        error = err.message;
        ws?.close();
      });
    },
    balanceOf: async (token, owner) => BigInt(String(await call("eth_call", [{ to: token, data: `${BALANCE_OF}${owner.slice(2).toLowerCase().padStart(64, "0")}` }, "latest"])) || "0x0"),
    stop: () => {
      stopped = true;
      clearInterval(watchdog);
      clearInterval(price);
      ws?.close();
    },
  };
}
