// The Live page: every copied wallet's trades and the bot's own, newest first, repeats folded into one row. Pure: fed
// the state the desk already polls.
import { tradeCopied } from "./chart-data.ts";

export type FeedKind = "copied" | "skipped" | "wallet sold" | "sold" | "problem" | "watched";
export type FeedRow = {
  id: string;
  at: number;
  kind: FeedKind;
  wallet?: string;
  who: string;
  mint: string;
  symbol: string;
  sol?: number;
  text: string;
  count: number;
  /** A wallet's trade: its side (the text can be a note, so it does not tell). */
  side?: "buy" | "sell";
  /** A wallet trade's run: the time of the sell that ended the coin's previous run (0 for the first). A run's buys and
   * the sells that close it share it, so buy, sell, buy is two buy rows and a sell in pieces is one "Sold ×N" row. */
  run?: number;
  tag?: string;
  capSol?: number;
  /** SOL over all the folded repeats (count > 1), when each one's SOL was known. */
  solSum?: number;
  /** A wallet's buy: the other watch-only wallets that bought this coin in the OTHERS_MS before it (names). */
  others?: string[];
};

/**
 * Other wallets' earlier buys of a coin count this far back. The feed keeps about this much history anyway.
 */
export const OTHERS_MS = 15 * 60_000;

export type Trade = { at: number; mint: string; symbol: string; side: "buy" | "sell"; sol?: number; note?: string; watch?: true; capSol?: number };

/**
 * Whether a wallet still holds the coin it bought at buyAt (a folded row's newest buy). Trades are newest
 * first in arrival order, so a sell and a buy in the same second (`at` is block time) keep their real order.
 * Counted from the run's first buy (`start`: no sell of the coin between it and the row's buy) to the
 * wallet's next sell of any size, or to now. The wider GMGN KOL log (n ~7k) shows no edge. Display only.
 */
export function holdOf(trades: Trade[] | undefined, mint: string, buyAt: number, now: number): ({ soldMs: number } | { heldMs: number }) & { start: number } {
  const list = trades ?? [];
  const row = list.findIndex((t) => t.mint === mint && t.side === "buy" && t.at === buyAt);
  let start = buyAt;
  for (let i = row + 1; row >= 0 && i < list.length; i++) {
    const t = list[i]!;
    if (t.mint !== mint) continue;
    if (t.side === "sell") break;
    start = t.at;
  }
  for (let i = row - 1; i >= 0; i--) {
    const t = list[i]!;
    if (t.mint === mint && t.side === "sell") return { soldMs: t.at - start, start };
  }
  return { heldMs: Math.max(0, now - start), start };
}
export type FeedInput = {
  wallets: { wallet: string; name: string; trades?: Trade[]; paperDay?: { n: number; avgPct: number | null } | null }[];
  buys: { at: number; mint: string; symbol: string; ok: boolean; note: string; rule?: string; copiedFrom?: string }[];
  exits: { at: number; mint: string; symbol: string; reason: string; pct: number; ok: boolean; note: string }[];
};

/** A note without its "skipped SYM: " opening (the coin is already on the row) or a trailing clock time (the row has its
 * age, and the time would keep repeats from folding). */
const plain = (note: string, symbol: string) =>
  chainText(
    note
      .replace(new RegExp(`^(skipped|rechecked) ${symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:? ?`), "")
      .replace(/^skipped: /, "")
      .replace(/ \d{1,2}:\d{2}:\d{2}(\s?[AP]M)?$/, ""),
  );

// pump.fun / PumpSwap program errors seen on our copies, in words. Unknown codes keep their number.
const CHAIN_CODES: Record<number, string> = {
  1: "short of funds",
  6001: "pool quoted zero tokens",
  6002: "price moved past slippage",
  6003: "price moved past slippage",
  6004: "price moved past slippage",
  6005: "curve finished and moved to its pool",
  6042: "price moved past slippage",
};

/** A raw on-chain error ({"InstructionError":[n,{"Custom":6004}]}, ComputationalBudgetExceeded) in plain words. */
export function chainText(note: string): string {
  return note
    .replace(/failed on chain: (?:failed on chain: )?\{"InstructionError":\[\d+,\{"Custom":(\d+)\}\]\}/g, (_, code: string) => `failed on chain: ${CHAIN_CODES[Number(code)] ?? "program error"} (${code})`)
    .replace(/failed on chain: (?:failed on chain: )?\{"InstructionError":\[\d+,"ComputationalBudgetExceeded"\]\}/g, "failed on chain: ran out of compute (ComputationalBudgetExceeded)")
    .replace(/failed on chain: (?:failed on chain: )?\{"InstructionError":\[\d+,"?([A-Za-z]+)"?\]\}/g, "failed on chain: $1");
}

/**
 * The common skip reasons as a short tag; the full text stays in the row's tooltip. head: the text before the reason
 * ("buy SYM: not copied:"), for lines that name the coin themselves. undefined: show the text.
 * The gap tag is how far the price ran past the cap (the wallet's price plus COPY_MAX_GAP_PCT), not past the wallet.
 */
export function feedTag(text: string): { head: string; tag: string } | undefined {
  const at = (m: RegExpMatchArray, tag: string) => ({ head: text.slice(0, m.index).trim(), tag });
  const gap = text.match(/price ran too far past the copied wallet's \(cap ([\d.e+-]+) SOL\/token, now ([\d.e+-]+)\)/);
  if (gap) {
    // Both prices are printed rounded to 3 digits, which can move the ratio by about 1%: under that, no number.
    const pct = (Number(gap[2]) / Number(gap[1]) - 1) * 100;
    return at(gap, Number.isFinite(pct) && pct >= 1 ? `past cap +${pct.toFixed(pct < 10 ? 1 : 0)}%` : "past cap");
  }
  const small = text.match(/(?:it )?paid ([\d.]+) SOL \(copies only buys of ([\d.]+)\+ SOL\)/);
  if (small) return at(small, `small buy ${small[1]} < ${small[2]}`);
  const cap = text.match(/still (\$[\d.]+[kKmM]?) \(min (\$[\d.]+[kKmM]?)\)/);
  if (cap) return at(cap, `cap ${cap[1]} < ${cap[2]}`);
  const add = text.match(/it already (?:holds|held) it.*\(an add, not its first buy\)/);
  if (add) return at(add, "add, not first buy");
  const hand = text.match(/you traded it by hand in the last day/);
  if (hand) return at(hand, "hand-traded");
  return undefined;
}

function tradeRow(t: Trade, w: { wallet: string; name: string }): Omit<FeedRow, "id" | "count"> {
  const row = { at: t.at, wallet: w.wallet, who: w.name, mint: t.mint, symbol: t.symbol, sol: t.sol, capSol: t.capSol, side: t.side };
  // A watch-only wallet's trade: a call to check by hand. A note of something the bot did (sold its old copy on the
  // add, already held) stays on the row.
  if (t.watch) return { ...row, kind: "watched", text: t.note ? plain(t.note, t.symbol) : t.side === "buy" ? "Bought" : "Sold" };
  if (t.side === "buy" && tradeCopied(t.note)) return { ...row, kind: "copied", text: "Copied" };
  if (t.side === "sell") return { ...row, kind: "wallet sold", text: t.note?.startsWith("selling") ? "Wallet sold, we are selling too" : "Wallet sold" };
  return { ...row, kind: "skipped", text: t.note ? plain(t.note, t.symbol) : "Seen, no action" };
}

/** Watch-only buys by coin (the replay counted watch-only wallets' paper copies), built once per feed. */
function watchBuysByMint(s: FeedInput): Map<string, { wallet: string; name: string; at: number }[]> {
  const out = new Map<string, { wallet: string; name: string; at: number }[]>();
  for (const w of s.wallets)
    for (const t of w.trades ?? []) {
      if (t.side !== "buy" || !t.watch) continue;
      const list = out.get(t.mint) ?? [];
      list.push({ wallet: w.wallet, name: w.name, at: t.at });
      out.set(t.mint, list);
    }
  return out;
}

/** The other watch-only wallets' names with a buy of t's coin in the OTHERS_MS before t. */
function othersBefore(buys: ReturnType<typeof watchBuysByMint>, wallet: string, t: Trade): string[] {
  const names = new Set<string>();
  for (const x of buys.get(t.mint) ?? []) if (x.wallet !== wallet && x.at < t.at && t.at - x.at <= OTHERS_MS) names.add(x.name);
  return [...names];
}

/** Per trade (newest first), its run (see FeedRow.run): a buy after a sell of the coin opens a new one. Keyed by a
 * sell's time, not a count, so it stays put when older trades are dropped. */
function runsOf(trades: Trade[]): number[] {
  const open = new Map<string, number>();
  const lastSell = new Map<string, number | null>();
  const out: number[] = [];
  for (let i = trades.length - 1; i >= 0; i--) {
    const t = trades[i]!;
    const sold = lastSell.get(t.mint);
    if (t.side === "buy" && sold != null) open.set(t.mint, sold);
    out[i] = open.get(t.mint) ?? 0;
    lastSell.set(t.mint, t.side === "sell" ? t.at : null);
  }
  return out;
}

/** The bot's own exits (kind "sold") stay on every tab. */
export function sellRows(rows: FeedRow[]): Set<string> {
  return new Set(rows.filter((r) => r.side === "sell").map((r) => r.id));
}

export function liveFeed(s: FeedInput, max = 200): FeedRow[] {
  const name = (wallet?: string) => s.wallets.find((w) => w.wallet === wallet)?.name ?? "bot";
  const watchBuys = watchBuysByMint(s);
  const rows: Omit<FeedRow, "id" | "count">[] = [
    ...s.wallets.flatMap((w) => {
      const runs = runsOf(w.trades ?? []);
      return (w.trades ?? []).map((t, i) => ({ ...tradeRow(t, w), run: runs[i], ...(t.side === "buy" ? { others: othersBefore(watchBuys, w.wallet, t) } : {}) }));
    }),
    ...s.exits.map((x) => ({ at: x.at, who: "bot", mint: x.mint, symbol: x.symbol, kind: (x.ok ? "sold" : "problem") as FeedKind, text: x.ok ? `Sold: ${x.reason}, ${x.pct >= 0 ? "+" : ""}${x.pct.toFixed(1)}%` : `Sell failed: ${chainText(x.note)}` })),
    // A buy that landed is already the wallet's "Copied" row. A skip the buy step made is a skip, not a problem.
    ...s.buys.filter((b) => !b.ok).map((b) => ({ at: b.at, wallet: b.copiedFrom, who: name(b.copiedFrom), mint: b.mint, symbol: b.symbol, kind: (b.note.startsWith("skipped") ? "skipped" : "problem") as FeedKind, text: plain(b.note, b.symbol) })),
  ];
  const seen = new Map<string, FeedRow>();
  for (const r of rows.sort((a, b) => b.at - a.at)) {
    // By address: two wallets with one name are two rows.
    const id = `${r.wallet ?? r.who}|${r.mint}|${r.kind}|${r.text}${r.run ? `|${r.run}` : ""}`;
    const row = seen.get(id);
    if (row) {
      row.count++;
      if (r.sol != null) row.solSum = (row.solSum ?? row.sol ?? 0) + r.sol;
    }
    else seen.set(id, { ...r, id, count: 1, tag: feedTag(r.text)?.tag });
  }
  return [...seen.values()].slice(0, max);
}

/** A coin on the movers strip: up MOVER_IN_PCT+ since the first watched buy, kept until it gives half its peak back. */
export const MOVER_IN_PCT = 50;
const MOVER_OUT_PCT = 20;
const MOVER_WINDOW_MS = 30 * 60_000;
const MOVER_MIN_CAP_USD = 10_000;
export const MOVERS_SHOWN = 4;

export type MoverCoin = { mint: string; symbol: string; firstAt: number; entryCapSol: number; capSolNow: number | null; wallets: string[]; /** SOL the watched wallets put in. */ solIn?: number };
/** out: dropped off the strip; back only on a new peak. */
export type MoverTrack = { peakPct: number; pinned: boolean; out?: boolean };
export type Mover = { mint: string; symbol: string; firstAt: number; pct: number; peakPct: number; fading: boolean; capUsd: number; wallets: string[]; solIn: number };

/** Change since the first buy, and its look: 50%+ up, 100%+ hot, 300%+ runner. */
export function moverTier(pct: number | null | undefined): "" | "up" | "hot" | "run" {
  return pct == null ? "" : pct >= 300 ? "run" : pct >= 100 ? "hot" : pct >= MOVER_IN_PCT ? "up" : "";
}

/**
 * The movers strip, from each coin's first watched buy in the last 30 min and its cap now. `track` carries
 * each coin's peak and pin between calls. Display only.
 */
export function movers(track: Map<string, MoverTrack>, coins: MoverCoin[], now: number, solPrice: number): { track: Map<string, MoverTrack>; list: Mover[] } {
  const next = new Map<string, MoverTrack>();
  const list: Mover[] = [];
  for (const c of coins) {
    if (now - c.firstAt > MOVER_WINDOW_MS || !c.capSolNow || !(c.entryCapSol > 0) || !(solPrice > 0)) continue;
    const pct = (c.capSolNow / c.entryCapSol - 1) * 100;
    const capUsd = c.capSolNow * solPrice;
    const was = track.get(c.mint);
    const newPeak = pct > (was?.peakPct ?? -Infinity);
    const peakPct = Math.max(was?.peakPct ?? pct, pct);
    const holds = pct >= MOVER_OUT_PCT && pct >= peakPct / 2;
    const enters = pct >= MOVER_IN_PCT && (!was?.out || newPeak);
    const pinned = capUsd >= MOVER_MIN_CAP_USD && (was?.pinned ? holds : enters);
    next.set(c.mint, { peakPct, pinned, out: (Boolean(was?.pinned) && !pinned) || (Boolean(was?.out) && !pinned) });
    if (pinned) list.push({ mint: c.mint, symbol: c.symbol, firstAt: c.firstAt, pct, peakPct, fading: pct < peakPct * 0.75, capUsd, wallets: c.wallets, solIn: c.solIn ?? 0 });
  }
  return { track: next, list: list.sort((a, b) => b.pct - a.pct) };
}

/** Voice lines for single wallet buys of minSol+ made after `since`; each trade once (`seen`, pruned to trades still kept). */
export function bigBuyCalls(input: FeedInput, seen: Set<string>, minSol: number, since: number): string[] {
  const out: string[] = [];
  const kept = new Set<string>();
  for (const w of input.wallets)
    for (const t of w.trades ?? []) {
      const key = `${w.wallet}|${t.mint}|${t.at}|${t.sol}`;
      kept.add(key);
      if (t.side !== "buy" || t.at <= since || (t.sol ?? 0) < minSol || seen.has(key)) continue;
      seen.add(key);
      out.push(`${w.name} big buy ${Math.round(t.sol!)} SOL`);
    }
  if (seen.size > 2_000) for (const k of seen) if (!kept.has(k)) seen.delete(k);
  return out;
}

const TIER_RANK = { "": 0, up: 1, hot: 2, run: 3 } as const;
/** A page's first minute: a coin on the strip then whose first watched buy came before the page opened was already
 * running at open, so it is recorded at its tier, not spoken (the facts that put coins on the strip take a read or two). */
export const TREND_SEED_MS = 60_000;
/** Voice lines for movers stepping up a tier (up, hot, runner): each tier once per coin (`said` keeps the highest). */
export function trendCalls(list: Mover[], said: Map<string, { rank: number; firstAt: number }>, now: number, opened: number): string[] {
  const out: string[] = [];
  for (const m of list) {
    const rank = TIER_RANK[moverTier(m.pct)];
    const was = said.get(m.mint);
    if (rank <= (was?.rank ?? 0)) continue;
    said.set(m.mint, { rank, firstAt: m.firstAt });
    if (!was && m.firstAt <= opened && now < opened + TREND_SEED_MS) continue;
    out.push(`signal: ${m.symbol} is trending ${Math.round(m.pct)}%`);
  }
  // Past the movers window a coin cannot be on the strip again.
  for (const [k, v] of said) if (now - v.firstAt > MOVER_WINDOW_MS) said.delete(k);
  return out;
}
