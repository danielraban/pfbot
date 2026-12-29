/** Pure: the engine feeds rows in and asks whether a wallet is paused. */

export type CopyStats = {
  /** Full exits of copies of this wallet (trims are not counted, their P/L is). */
  closed: number;
  wins: number;
  netSol: number;
  /** The same for today (UTC) only. */
  todayNetSol: number;
  /** Losing exits in a row today. A win or the day roll resets it. */
  streak: number;
  /** Copy buys that did not go through (no route, rate limit...), and the last reason. */
  skipped: number;
  lastSkip: string | null;
  /** Average ms from the wallet's trade to our buy landing. */
  lagMs: number | null;
  /** Watch-only: what copying it would have earned, round trips priced from the curve at its buy and its sell. */
  paper: { closed: number; wins: number; sumPct: number };
  /** Our copy's price over the wallet's on the same buy, % (n buys, summed): what landing late costs. */
  gap: { n: number; sumPct: number };
  /** Today's P/L when the desk resumed a paused wallet: the loss limit counts from there. */
  todayBase: number;
};

export type CopyBook = {
  day: string;
  wallets: Map<string, CopyStats>;
  openSol: Map<string, number>;
  /** Mint -> the wallet its open copy came from: a copy whose last sell was booked partial closes on its "closed" row. */
  openFrom: Map<string, string>;
  lag: Map<string, { sum: number; n: number }>;
  /** The last 24 h per wallet since its last auto switch: whole copies (SOL) and paper round trips (%), for autoCopyCall. */
  recent: Map<string, { real: { at: number; sol: number }[]; paper: { at: number; pct: number }[] }>;
  /** Every wallet's paper round trips of the last 24 h, never reset by a switch: the Live feed's wallet form (paperDayAvg). */
  paperDay: Map<string, { at: number; pct: number }[]>;
  /** Copies closed by their "closed" row (the last LATE_KEEP): a sell still confirming then that lands amends that copy, never adds one. */
  closedLate: Map<string, { wallet: string; entry: { at: number; sol: number } | null; sol: number; day: string }>;
  /** Wallets with an autoCopy row since autoCopy was last turned off (an auto switch, a hand switch, or it being turned on). */
  switched: Set<string>;
};

export type BookRow = {
  kind?: string;
  day?: string;
  mint?: string;
  ok?: boolean;
  note?: string;
  rule?: string;
  /** Buys: the wallet copied. Exits: the caller fills it in from the engine's mint -> wallet map. */
  copiedFrom?: string;
  /** An add to a position already held. */
  add?: boolean;
  at?: number;
  /** copyResume, paperCopy and autoCopy rows: the wallet. */
  wallet?: string;
  /** autoCopy rows: autoCopy was turned off for the wallet. */
  off?: boolean;
  /** paperCopy rows: the round trip's P/L in %, fees taken off. */
  pct?: number;
  /** entryGap rows: how much more per token our copy paid than the wallet, %. */
  gapPct?: number;
  reason?: string;
  /** Part of a position sold (a partial desk sell, the first sell of a position an add landed on): not a closed trade. */
  partial?: boolean;
  pnlSol?: number | null;
  timing?: { seenMs: number | null; gateMs: number; prepMs: number | null; sendMs: number | null; landMs: number | null };
};

export function newBook(day: string): CopyBook {
  return { day, wallets: new Map(), openSol: new Map(), openFrom: new Map(), lag: new Map(), recent: new Map(), paperDay: new Map(), closedLate: new Map(), switched: new Set() };
}

function statsOf(book: CopyBook, wallet: string): CopyStats {
  let s = book.wallets.get(wallet);
  if (!s) {
    s = { closed: 0, wins: 0, netSol: 0, todayNetSol: 0, streak: 0, skipped: 0, lastSkip: null, lagMs: null, paper: { closed: 0, wins: 0, sumPct: 0 }, gap: { n: 0, sumPct: 0 }, todayBase: 0 };
    book.wallets.set(wallet, s);
  }
  return s;
}

/** A new UTC day: today's numbers start again. */
export function rollDay(book: CopyBook, day: string): void {
  if (book.day === day) return;
  book.day = day;
  for (const s of book.wallets.values()) {
    s.todayNetSol = 0;
    s.todayBase = 0;
    s.streak = 0;
  }
}

/** Add one log row. Rows from other days count toward the totals only. */
export function bookCopy(book: CopyBook, row: BookRow, today: string): void {
  rollDay(book, today);
  const isToday = (row.day ?? today) === today;
  // A Resume logged today survives a restart.
  if (row.kind === "copyResume") {
    if (row.wallet && isToday) resumeCopy(book, row.wallet);
    return;
  }
  // An auto switch: the wallet's next call counts only what came after it, or old losses flip it straight back.
  if (row.kind === "autoCopy") {
    if (row.wallet) {
      book.recent.delete(row.wallet);
      if (row.off) book.switched.delete(row.wallet);
      else book.switched.add(row.wallet);
    }
    return;
  }
  if (row.kind === "entryGap") {
    if (!row.wallet || row.gapPct == null || !Number.isFinite(row.gapPct)) return;
    const g = statsOf(book, row.wallet).gap;
    g.n++;
    g.sumPct += row.gapPct;
    return;
  }
  if (row.kind === "paperCopy") {
    if (!row.wallet || row.pct == null || !Number.isFinite(row.pct)) return;
    const p = statsOf(book, row.wallet).paper;
    p.closed++;
    p.sumPct += row.pct;
    if (row.pct > 0) p.wins++;
    if (row.at) {
      recentOf(book, row.wallet, row.at).paper.push({ at: row.at, pct: row.pct });
      const day = (book.paperDay.get(row.wallet) ?? []).filter((x) => row.at! - x.at <= DAY_MS);
      // Clipped as the replay clips it: one 50x runner must not make a losing wallet look hot for a day.
      day.push({ at: row.at, pct: Math.max(-100, Math.min(300, row.pct)) });
      book.paperDay.set(row.wallet, day);
    }
    return;
  }
  if (!row.mint) return;
  if (row.kind === "buy") {
    // Our adds (COPY_ADD_PCT) are part of the copy already open: not a new copy, and its trims' P&L stays.
    if (row.rule !== "copy" || !row.copiedFrom || row.add) return;
    const s = statsOf(book, row.copiedFrom);
    if (!row.ok) {
      s.skipped++;
      s.lastSkip = row.note ?? null;
      return;
    }
    book.openSol.delete(row.mint);
    book.closedLate.delete(row.mint);
    book.openFrom.set(row.mint, row.copiedFrom);
    const t = row.timing;
    if (t) {
      const ms = (t.seenMs ?? 0) + t.gateMs + (t.prepMs ?? 0) + (t.sendMs ?? 0) + (t.landMs ?? 0);
      const l = book.lag.get(row.copiedFrom) ?? { sum: 0, n: 0 };
      l.sum += ms;
      l.n++;
      book.lag.set(row.copiedFrom, l);
      s.lagMs = l.sum / l.n;
    }
    return;
  }
  // Position gone: a copy still open in the book (trims or a partial last sell, the rest gone) is a whole copy now.
  // Nothing sold yet: left open, so its sell, landing later, books it.
  if (row.kind === "closed") {
    const from = book.openFrom.get(row.mint);
    const sofar = book.openSol.get(row.mint);
    if (!from || sofar == null) return;
    book.openFrom.delete(row.mint);
    book.openSol.delete(row.mint);
    book.closedLate.set(row.mint, { wallet: from, entry: wholeCopy(book, from, sofar, row.at, isToday), sol: sofar, day: row.day ?? today });
    // ponytail: the oldest go first; a sell landing after LATE_KEEP more copies closed would book a second copy.
    for (const m of book.closedLate.keys()) {
      if (book.closedLate.size <= LATE_KEEP) break;
      book.closedLate.delete(m);
    }
    return;
  }
  if (row.kind || !row.reason) return;
  const trim = row.reason === "copy trim" || row.partial;
  if (row.pnlSol == null) {
    // Sold with no known result: the copy is not counted (its trims alone would book a win it may not have had).
    if (row.ok && !trim && book.openFrom.has(row.mint)) forget(book, row.mint);
    return;
  }
  const wallet = row.copiedFrom;
  if (!wallet) return;
  const s = statsOf(book, wallet);
  s.netSol += row.pnlSol;
  if (isToday) s.todayNetSol += row.pnlSol;
  const late = book.closedLate.get(row.mint);
  if (late) {
    // A sell that landed after its "closed" row booked the copy: the same copy, its result amended.
    const won = late.sol > 0;
    late.sol += row.pnlSol;
    if (late.entry) late.entry.sol = late.sol;
    const ls = statsOf(book, late.wallet);
    if (won !== late.sol > 0) {
      ls.wins += won ? -1 : 1;
      // Today's streak only, and by this copy alone: losses booked since it stay counted.
      if (late.day === book.day) ls.streak = Math.max(0, ls.streak + (won ? 1 : -1));
    }
    if (!trim) book.closedLate.delete(row.mint);
    return;
  }
  const sofar = (book.openSol.get(row.mint) ?? 0) + row.pnlSol;
  if (trim) {
    book.openSol.set(row.mint, sofar);
    return;
  }
  forget(book, row.mint);
  wholeCopy(book, wallet, sofar, row.at, isToday);
}

function forget(book: CopyBook, mint: string): void {
  book.openSol.delete(mint);
  book.openFrom.delete(mint);
  book.closedLate.delete(mint);
}

/** Its recent entry, if any. */
function wholeCopy(book: CopyBook, wallet: string, sol: number, at: number | undefined, isToday: boolean): { at: number; sol: number } | null {
  const s = statsOf(book, wallet);
  s.closed++;
  const entry = at ? { at, sol } : null;
  if (entry) recentOf(book, wallet, entry.at).real.push(entry);
  if (sol > 0) {
    s.wins++;
    if (isToday) s.streak = 0;
  } else if (isToday) {
    s.streak++;
  }
  return entry;
}

/** Why new copies of this wallet are paused today, or null. 0 turns a limit off. Exits are never paused. */
export function copyPaused(book: CopyBook, wallet: string, limits: { lossSol: number; streak: number }, today: string): string | null {
  // Roll here too: a paused wallet logs nothing, so nothing else may roll the day for it.
  rollDay(book, today);
  const s = book.wallets.get(wallet);
  if (!s) return null;
  const lost = s.todayBase - s.todayNetSol;
  if (limits.lossSol > 0 && lost >= limits.lossSol) return `lost ${lost.toFixed(3)} SOL on its copies today (limit ${limits.lossSol})`;
  if (limits.streak > 0 && s.streak >= limits.streak) return `${s.streak} losing copies in a row today (limit ${limits.streak})`;
  return null;
}

/** The desk's Resume: today's limits count again from now. */
export function resumeCopy(book: CopyBook, wallet: string): void {
  const s = book.wallets.get(wallet);
  if (!s) return;
  s.todayBase = s.todayNetSol;
  s.streak = 0;
}

export function paperPct(entryCap: number, exitCap: number, feePct: number): number | null {
  if (!(entryCap > 0) || !(exitCap > 0)) return null;
  return (exitCap / entryCap - 1) * 100 - feePct;
}

export type Tally = { n: number; wins: number; netSol: number };
export type PaperTally = { n: number; wins: number; sumPct: number };
export type Suggestion = { action: "watch" | "copy" | "keep" | "none"; why: string };

// liveSuggest's thresholds, also shown on the desk's auto-copy confirm and titles (one source).
const LIVE_COPY_MIN_N = 6;
const LIVE_COPY_MIN_AVG_PCT = 5;
const LIVE_COPY_MIN_WINS = 0.4;
const LIVE_WATCH_MIN_N = 4;
const LIVE_WATCH_LOSS_SOL = 0.1;
/** liveSuggest's rule in words, for the desk. */
export const LIVE_COPY_RULE = `${LIVE_COPY_MIN_N}+ trades, over +${LIVE_COPY_MIN_AVG_PCT}% average and ${LIVE_COPY_MIN_WINS * 100}%+ wins`;
export const LIVE_WATCH_RULE = `${LIVE_WATCH_MIN_N}+ copies lose over ${LIVE_WATCH_LOSS_SOL} SOL`;

/** Copy or watch from the last 24 h alone (the live board); the 7-day suggest() stays the steadier call. */
export function liveSuggest(mode: "copy" | "watch", real: Tally | null | undefined, paper: PaperTally | null | undefined): Suggestion {
  if (mode === "copy") {
    if (real && real.n >= LIVE_WATCH_MIN_N && real.netSol < -LIVE_WATCH_LOSS_SOL) return { action: "watch", why: `24h: ${real.n} copies lost ${real.netSol.toFixed(2)} SOL (${real.wins} wins)` };
    return real && real.n > 0 ? { action: "keep", why: `24h: ${real.netSol >= 0 ? "+" : ""}${real.netSol.toFixed(2)} SOL over ${real.n} copies` } : { action: "none", why: "no copies in 24h" };
  }
  if (paper && paper.n >= LIVE_COPY_MIN_N && paper.sumPct / paper.n > LIVE_COPY_MIN_AVG_PCT && paper.wins / paper.n >= LIVE_COPY_MIN_WINS)
    return { action: "copy", why: `24h paper +${(paper.sumPct / paper.n).toFixed(1)}% avg over ${paper.n}, ${Math.round((paper.wins / paper.n) * 100)}% wins` };
  return { action: "none", why: paper && paper.n > 0 ? `24h paper ${paper.sumPct / paper.n >= 0 ? "+" : ""}${(paper.sumPct / paper.n).toFixed(1)}% over ${paper.n}` : "no paper copies in 24h" };
}

const DAY_MS = 86_400_000;
/** Closed copies a late sell can still amend: a sell confirms in seconds to minutes, while only a few copies close. */
const LATE_KEEP = 200;

/** A wallet's recent results for adding to, anything older than 24 h before `now` dropped. */
function recentOf(book: CopyBook, wallet: string, now: number) {
  let r = book.recent.get(wallet);
  if (!r) book.recent.set(wallet, (r = { real: [], paper: [] }));
  r.real = r.real.filter((x) => now - x.at <= DAY_MS);
  r.paper = r.paper.filter((x) => now - x.at <= DAY_MS);
  return r;
}

export function paperDayAvg(book: CopyBook, wallet: string, now: number): { n: number; avgPct: number | null } {
  const xs = (book.paperDay?.get(wallet) ?? []).filter((x) => x.at <= now && now - x.at <= DAY_MS);
  return { n: xs.length, avgPct: xs.length ? xs.reduce((a, x) => a + x.pct, 0) / xs.length : null };
}

/** The auto recheck of an autoCopy wallet: switch it, or null to leave it. */
export function autoCopyCall(book: CopyBook, wallet: string, copying: boolean, now: number): { copy: boolean; why: string } | null {
  const got = book.recent.get(wallet);
  const r = { real: (got?.real ?? []).filter((x) => now - x.at <= DAY_MS), paper: (got?.paper ?? []).filter((x) => now - x.at <= DAY_MS) };
  const real = { n: r.real.length, wins: r.real.filter((x) => x.sol > 0).length, netSol: r.real.reduce((a, x) => a + x.sol, 0) };
  const paper = { n: r.paper.length, wins: r.paper.filter((x) => x.pct > 0).length, sumPct: r.paper.reduce((a, x) => a + x.pct, 0) };
  const call = liveSuggest(copying ? "copy" : "watch", real, paper);
  if (copying && call.action === "watch") return { copy: false, why: call.why };
  if (!copying && call.action === "copy") return { copy: true, why: call.why };
  return null;
}
