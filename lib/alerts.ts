// What the desk must tell you: problems that stay on screen until they clear, and events that ring once. Pure: fed the
// state the desk already polls. No imports: tested directly.

export type AlertInput = {
  positions: { mint: string; symbol: string; selling: boolean; unpricedMs?: number }[];
  buys: { at: number; mint: string; symbol: string; ok: boolean; note: string }[];
  exits: { at: number; mint: string; symbol: string; reason: string; pct: number; ok: boolean; note: string }[];
  sellErrors?: { at: number; mint: string; error: string }[];
  lossToday: number;
  maxDailyLossSol: number;
  /** Null: the tx stream is not in use. */
  txStream?: boolean | null;
  /** Times the tx stream died on its own in the last 10 min (a resubscribe for a wallet change is not one). */
  txStreamDrops?: number;
};

export type Alert = { key: string; text: string };
export type DeskEvent = { kind: "bought" | "sold" | "stop"; text: string };

/** A sell failure stays up this long after its last try, and a sell going out this long counts as stuck. */
const FAILED_MS = 5 * 60_000;
const STUCK_MS = 30_000;
/** A position never priced this long: its stop loss and P/L are blind. Past slow (DexScreener) pricing's usual 8-12 s. */
const BLIND_MS = 20_000;

/** A stream down this long: past a resubscribe (a copied wallet added or dropped: up to 5 s to sync, ~1 s to ack). */
const STREAM_GRACE_MS = 20_000;
/** This many deaths in 10 min: a flapping socket, down for seconds each time, which the desk's 3 s polls rarely see. */
const STREAM_FLAP_DROPS = 3;
const STREAM_KEY = "stream";

/**
 * When each position started selling, and when the tx stream went down (key "stream"): kept by the desk between
 * polls, as the state has no time for either.
 */
export function sellingSince(prev: Map<string, number>, positions: AlertInput["positions"], now: number, streamDown = false): Map<string, number> {
  const out = new Map(positions.filter((p) => p.selling).map((p) => [p.mint, prev.get(p.mint) ?? now]));
  if (streamDown) out.set(STREAM_KEY, prev.get(STREAM_KEY) ?? now);
  return out;
}

export function activeAlerts(s: AlertInput, now: number, since: Map<string, number>): Alert[] {
  const out: Alert[] = [];
  if (s.maxDailyLossSol > 0 && s.lossToday >= s.maxDailyLossSol) out.push({ key: "loss", text: `Daily loss limit hit: ${s.lossToday.toFixed(3)} SOL lost. Buying has stopped.` });
  if (s.txStream === false && now - (since.get(STREAM_KEY) ?? now) >= STREAM_GRACE_MS) out.push({ key: "stream", text: "Copy tx stream is down: off-pump copies will run about a second late." });
  else if (s.txStream != null && (s.txStreamDrops ?? 0) >= STREAM_FLAP_DROPS) out.push({ key: "stream", text: `Copy tx stream keeps dropping (${s.txStreamDrops} times in 10 min): off-pump copies run about a second late while it reconnects.` });
  // Tries per coin. A sale that landed after them clears it.
  const fails = new Map<string, { n: number; at: number; error: string }>();
  const note = (mint: string, at: number, error: string) => {
    const f = fails.get(mint);
    fails.set(mint, { n: (f?.n ?? 0) + 1, at: Math.max(at, f?.at ?? 0), error: at >= (f?.at ?? 0) ? error : f!.error });
  };
  for (const e of s.sellErrors ?? []) if (now - e.at < FAILED_MS) note(e.mint, e.at, e.error);
  for (const x of s.exits) if (!x.ok && now - x.at < FAILED_MS) note(x.mint, x.at, x.note);
  for (const [mint, f] of fails) {
    if (s.exits.some((x) => x.ok && x.mint === mint && x.at > f.at)) continue;
    const symbol = s.positions.find((p) => p.mint === mint)?.symbol ?? s.exits.find((x) => x.mint === mint)?.symbol ?? mint.slice(0, 6);
    out.push({ key: `sell:${mint}`, text: `Sell failing on ${symbol}${f.n > 1 ? ` (${f.n} tries)` : ""}: ${f.error.slice(0, 90)}` });
  }
  for (const p of s.positions) {
    if ((p.unpricedMs ?? 0) >= BLIND_MS) out.push({ key: `blind:${p.mint}`, text: `No price for ${p.symbol}: its stop loss and P/L are blind. Sell by hand if unsure.` });
    const from = since.get(p.mint);
    if (from != null && now - from >= STUCK_MS) out.push({ key: `stuck:${p.mint}`, text: `${p.symbol} has been selling for ${Math.round((now - from) / 1000)} s.` });
  }
  return out;
}

/** What is new since the last poll. Nothing on the first one: the lists then are history. */
export function newEvents(prev: AlertInput | null, next: AlertInput): DeskEvent[] {
  if (!prev) return [];
  const lastBuy = Math.max(0, ...prev.buys.map((b) => b.at));
  const lastExit = Math.max(0, ...prev.exits.map((x) => x.at));
  const bought = next.buys.filter((b) => b.ok && b.at > lastBuy).map((b): DeskEvent => ({ kind: "bought", text: `Bought ${b.symbol}` }));
  const sold = next.exits
    .filter((x) => x.ok && x.at > lastExit)
    .map((x): DeskEvent => ({ kind: x.reason === "stop loss" ? "stop" : "sold", text: `${x.reason === "stop loss" ? "Stop hit" : "Sold"} ${x.symbol}: ${x.pct >= 0 ? "+" : ""}${x.pct.toFixed(1)}%` }));
  return [...bought, ...sold];
}
