// Copied wallets' transactions pushed whole by Helius Enhanced WebSockets (transactionSubscribe,
// LaserStream): the signer, token balances and logs arrive with the tx, so an off-pump buy (LaunchLab,
// Meteora, a router) needs no getParsedTransaction read (~1 s, its first try waits 1 s for confirmed). One
// socket for every copied wallet; it reconnects by itself. No imports: tested directly.

/** The parsed tx as pushed: getParsedTransaction's shape, account keys as base58 strings. */
export type PushedTx = {
  signature: string;
  slot: number;
  transaction: {
    transaction: { message: { accountKeys: { pubkey: string; signer: boolean }[] } };
    meta: { err: unknown; logMessages?: string[] | null } & Record<string, unknown>;
    version?: number | "legacy";
  };
};

type Stream = {
  url: string | null;
  wallets: string[];
  ws: WebSocket | null;
  up: boolean;
  /** Helius's answer when it refused the subscribe (a plan without Enhanced WebSockets, a bad key): not retried. */
  refused: string | null;
  retryMs: number;
  onTx: ((tx: PushedTx) => void) | null;
  /** Last message of any kind on the current socket (a tx, the ack, the answer to a ping). */
  heardAt: number;
  /** When a socket died on its own (not replaced for a new wallet list), the last DROPS_MS. */
  drops: number[];
  retry?: ReturnType<typeof setTimeout>;
};

const RETRY_MIN_MS = 2_000;
const RETRY_MAX_MS = 30_000;
// Helius closes a socket idle for 10 min. The keep-alive is getHealth: Helius answers it ("ok", with its id).
export const KEEP_ALIVE = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "getHealth" });
const PING_MS = 30_000;
// Nothing heard for this long: the socket died without a close frame. Not up, and replaced. A dead one is
// caught within about 75 s.
const SILENT_MS = 65_000;
// The ack takes ~1 s.
const ACK_MS = 20_000;
// The watchdog's tick: shorter than PING_MS, so a missing ack is caught near ACK_MS.
const TICK_MS = 10_000;
const DROPS_MS = 10 * 60_000;

function stream(): Stream {
  const g = globalThis as typeof globalThis & { __pfbotTxStream?: Stream };
  return (g.__pfbotTxStream ??= { url: null, wallets: [], ws: null, up: false, refused: null, retryMs: RETRY_MIN_MS, onTx: null, heardAt: 0, drops: [] });
}

/** The transactionSubscribe request for these wallets: processed (as the log feed), version 1 txs, failed ones left out. */
export function subscribeRequest(wallets: string[]): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "transactionSubscribe",
    params: [
      { accountInclude: wallets, failed: false, vote: false },
      { commitment: "processed", encoding: "jsonParsed", transactionDetails: "full", maxSupportedTransactionVersion: 1 },
    ],
  });
}

/** One socket message: the subscribe ack or refusal, a pushed tx, or null (a pong, a tx Helius could not encode, junk). */
export function parseNote(data: string): { subId?: number; refused?: string; tx?: PushedTx } | null {
  let msg: { id?: number; result?: unknown; error?: { message?: string }; params?: { result?: { signature?: string; transaction?: unknown; error?: unknown } } };
  try {
    msg = JSON.parse(data);
  } catch {
    return null;
  }
  if (msg.id === 1 && typeof msg.result === "number") return { subId: msg.result };
  if (msg.id === 1 && msg.error) return { refused: msg.error.message || JSON.stringify(msg.error) };
  const r = msg.params?.result;
  if (!r?.signature || r.error || !r.transaction) return null;
  return { tx: r as PushedTx };
}

/** Which of these wallets signed the tx: a tx that only touches a wallet (an airdrop, a transfer in) is not its trade. */
export function signers(tx: PushedTx, wallets: Set<string>): string[] {
  return tx.transaction.transaction.message.accountKeys.filter((k) => k.signer && wallets.has(k.pubkey)).map((k) => k.pubkey);
}

function connect(s: Stream): void {
  if (!s.url || s.wallets.length === 0 || s.ws) return;
  const ws = new WebSocket(s.url);
  s.ws = ws;
  const startedAt = Date.now();
  s.heardAt = startedAt;
  // A replaced socket's drop does nothing.
  const drop = () => {
    clearInterval(ping);
    if (s.ws !== ws) return; // replaced on purpose (wallet list changed), or already dropped
    s.ws = null;
    s.up = false;
    const now = Date.now();
    s.drops = [...(s.drops ?? []).filter((t) => now - t < DROPS_MS), now];
    s.retry = setTimeout(() => connect(s), s.retryMs);
    s.retryMs = Math.min(RETRY_MAX_MS, s.retryMs * 2);
  };
  // This socket's own watchdog, from the start (not from onopen): silent, or no subscribe ack in time, is dropped.
  let sentAt = startedAt;
  const ping = setInterval(() => {
    if (s.ws !== ws) return clearInterval(ping);
    const now = Date.now();
    if (now - s.heardAt > SILENT_MS || (!s.up && now - startedAt > ACK_MS)) {
      drop();
      return ws.close();
    }
    if (ws.readyState === WebSocket.OPEN && now - sentAt >= PING_MS - TICK_MS / 2) {
      ws.send(KEEP_ALIVE);
      sentAt = now;
    }
  }, TICK_MS);
  ws.onopen = () => {
    s.heardAt = Date.now();
    ws.send(subscribeRequest(s.wallets));
  };
  ws.onmessage = (m) => {
    if (s.ws !== ws) return;
    s.heardAt = Date.now();
    const note = parseNote(String(m.data));
    if (note?.subId != null) {
      s.up = true;
      s.refused = null;
      s.retryMs = RETRY_MIN_MS;
    }
    // Refused: shown on the Settings tab, and tried again only every RETRY_MAX_MS (a lasting refusal, such as a plan
    // without Enhanced WebSockets, costs one attempt a half minute; a passing one, a 429 or a busy server, heals).
    // The log feed copies alone meanwhile, as before the stream.
    if (note?.refused != null) {
      if (s.refused !== note.refused) console.error(`tx stream: Helius refused transactionSubscribe (${note.refused}); copies use the log feed and tx reads`);
      s.refused = note.refused;
      s.retryMs = RETRY_MAX_MS;
      ws.close();
    }
    if (note?.tx) s.onTx?.(note.tx);
  };
  ws.onclose = drop;
  ws.onerror = () => undefined; // onclose follows and retries
}

/**
 * Stream these wallets' txs to onTx (same list: nothing changes). A new list subscribes again on a fresh socket
 * (the log feed covers the second it takes). No URL or no wallets: closed.
 */
export function streamWallets(url: string | null, wallets: string[], onTx: (tx: PushedTx) => void): void {
  const s = stream();
  s.onTx = onTx;
  const list = [...new Set(wallets)].sort();
  if (url === s.url && list.join() === s.wallets.join()) return;
  s.url = url;
  s.wallets = list;
  if (s.retry) clearTimeout(s.retry);
  const old = s.ws;
  s.ws = null;
  s.up = false;
  s.refused = null;
  s.retryMs = RETRY_MIN_MS;
  old?.close();
  connect(s);
}

/** Subscribed and open: the log feed may wait for the stream instead of reading the tx itself. */
export function streamUp(): boolean {
  const s = stream();
  return s.up && Date.now() - s.heardAt <= SILENT_MS;
}

/** Times the stream died on its own in the last 10 min: a flapping socket is up most of the time, but drops copies. */
export function streamDrops(): number {
  const now = Date.now();
  return (stream().drops ?? []).filter((t) => now - t < DROPS_MS).length;
}

/** On the stream's current list: a wallet just set to copy is not, until the next sync. */
export function streamHas(wallet: string): boolean {
  return stream().wallets.includes(wallet);
}

/** For the Settings tab: on, connecting, refused (with Helius's reason), or off (no key or no copied wallet). */
export function streamStatus(): string {
  const s = stream();
  if (streamUp()) return "on";
  if (s.refused) return `refused by Helius: ${s.refused}`;
  return s.url && s.wallets.length > 0 ? "connecting" : "off";
}
