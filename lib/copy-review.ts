import { readFile } from "node:fs/promises";
import { badPath, exitsFor, simExit, skipCategory, skipFor, type Exits, type PathRow, type SkipRow } from "./replay.ts";
// The live board's 24 h call lives in the copy book: the auto recheck runs it too, and the book stays free of fs.
import type { PaperTally, Suggestion, Tally } from "./copy-book.ts";
export { liveSuggest } from "./copy-book.ts";
export type { PaperTally, Suggestion, Tally };

/**
 * The Copy review (Wallets tab): each wallet's real copy results with a suggested mode, and the copies we skipped that
 * would have made money - why each was skipped and what would have bought it. The agent's daily review, by fixed rules,
 * no AI. Pure functions over the log rows; the route reads the files.
 */

export async function jsonl<T>(path: string): Promise<T[]> {
  const text = await readFile(path, "utf8").catch(() => "");
  const out: T[] = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      // a torn last line while the bot writes
    }
  }
  return out;
}

/** A row of data/auto.jsonl: buys (kind "buy") and exits (a reason with pnlSol). */
export type LogRow = { kind?: string; at: number; mint: string; symbol?: string; rule?: string; ok?: boolean; add?: boolean; copiedFrom?: string; note?: string; reason?: string; pnlSol?: number; pct?: number; gapAvgPct?: number };
export type Skip = SkipRow & { wallet?: string; symbol?: string };

/** Copy skips (data/copy-skips.jsonl) plus copy buys the bot refused (data/auto.jsonl rows), since `since`. */
export function skipRows(skips: Skip[], log: LogRow[], since: number): Skip[] {
  const refused = log.filter((r) => r.kind === "buy" && r.rule === "copy" && r.ok === false && r.at >= since).map((r) => ({ mint: r.mint, at: r.at, reason: r.note ?? "", wallet: r.copiedFrom, symbol: r.symbol }));
  return [...skips.filter((r) => r.at >= since), ...refused].sort((a, b) => a.at - b.at);
}

export type WalletResult = { wallet: string; d1: Tally; d3: Tally; d7: Tally };

/** Real copy results per copied wallet: each first-buy copy's exits (net SOL, a win if positive), by exit-time window. */
export function walletResults(log: LogRow[], now: number): Map<string, WalletResult> {
  const from = new Map<string, string>();
  for (const r of log) if (r.kind === "buy" && r.ok && r.rule === "copy" && !r.add && r.copiedFrom) from.set(r.mint, r.copiedFrom);
  const out = new Map<string, WalletResult>();
  const empty = (): Tally => ({ n: 0, wins: 0, netSol: 0 });
  for (const r of log) {
    if (!r.reason || typeof r.pnlSol !== "number" || !r.ok) continue;
    const W = from.get(r.mint);
    if (!W) continue;
    const res = out.get(W) ?? { wallet: W, d1: empty(), d3: empty(), d7: empty() };
    out.set(W, res);
    for (const [key, days] of [["d1", 1], ["d3", 3], ["d7", 7]] as const) {
      if (now - r.at > days * 86_400_000) continue;
      res[key].n++;
      res[key].netSol += r.pnlSol;
      if (r.pnlSol > 0) res[key].wins++;
    }
  }
  return out;
}

/** A wallet's suggested mode from its real copies (copying) or paper copies (watching). Thresholds are deliberately plain. */
export function suggest(mode: "copy" | "watch", real: WalletResult | undefined, paper: { closed: number; wins: number; avgPct: number } | null): Suggestion {
  const w = real?.d7;
  if (mode === "copy") {
    if (w && w.n >= 5 && w.netSol < -0.15) return { action: "watch", why: `${w.n} copies in 7 days lost ${w.netSol.toFixed(2)} SOL (${w.wins} wins)` };
    if (w && w.n >= 3 && w.wins === 0) return { action: "watch", why: `0 wins in ${w.n} copies this week` };
    if (w && w.n > 0) return { action: "keep", why: `${w.netSol >= 0 ? "+" : ""}${w.netSol.toFixed(2)} SOL over ${w.n} copies, ${w.wins} wins` };
    return { action: "none", why: "no copies this week" };
  }
  if (paper && paper.closed >= 20 && paper.avgPct > 3 && paper.wins / paper.closed >= 0.4) return { action: "copy", why: `paper +${paper.avgPct.toFixed(1)}% avg over ${paper.closed}, ${Math.round((paper.wins / paper.closed) * 100)}% wins (fees off, no stop: reads high)` };
  if (paper && paper.closed >= 10) return { action: "none", why: `paper ${paper.avgPct >= 0 ? "+" : ""}${paper.avgPct.toFixed(1)}% over ${paper.closed}` };
  return { action: "none", why: paper ? `only ${paper.closed} paper copies` : "no paper copies yet" };
}

/** The copy gates now, for the "how to get it" line. */
export type Gates = { maxGapPct: number; minCapUsd: number; maxCapUsd: number; minWalletSol: number; reentryMin: number; maxLateMs: number; recheckSec: number; buySol: number; maxAgeMin: number; nameWaveMax: number; nameWaveMin: number };

/** How a skipped copy could have been bought, in plain words, from its rule and note. */
export function fixFor(category: string, note: string, g: Gates): string {
  const num = (re: RegExp) => {
    const m = re.exec(note);
    return m ? Number(m[1]!.replace(/,/g, "")) : null;
  };
  switch (category) {
    case "price ran past the wallet (gap)": {
      const m = /cap ([\d.e+-]+) SOL\/token, now ([\d.e+-]+)/.exec(note);
      const over = m ? (Number(m[2]) / Number(m[1])) * 100 - 100 : null;
      // The gap that would have passed, assuming the cap used today's setting: (1 + gap) * now / cap.
      const need = over != null ? Math.ceil((1 + g.maxGapPct / 100) * (1 + over / 100) * 100 - 100) : null;
      return over != null
        ? `Our price was ${over.toFixed(0)}% above the cap then. A gap limit of about ${need}% would have bought it (now ${g.maxGapPct}%; a wallet's own limit is on its drawer), but past 20% gaps lose on average. Most gap skips go within 0.5 s of the wallet, so landing faster rarely helps.`
        : `Over COPY_MAX_GAP_PCT ${g.maxGapPct}: a wider gap for this wallet.`;
    }
    case "over the max cap": {
      if (/SOL price has not loaded/.test(note)) return "The SOL price had not loaded yet (just after a restart), so the cap could not be checked against COPY_MAX_CAP_USD and the copy was skipped to be safe.";
      const cap = num(/cap \$([\d,]+)/);
      const max = num(/coins under \$([\d,]+)/);
      return `Cap $${cap?.toLocaleString() ?? "?"} at the wallet's price, over COPY_MAX_CAP_USD $${(max ?? g.maxCapUsd).toLocaleString()} then. A higher max cap (or 0, off) buys it.`;
    }
    case "under the min cap": {
      const cap = num(/cap \$([\d,]+)/);
      return `Cap $${cap?.toLocaleString() ?? "?"} at the wallet's price, under COPY_MIN_CAP_USD $${g.minCapUsd.toLocaleString()}${g.recheckSec > 0 ? ` (the ${g.recheckSec} s recheck did not buy it)` : ""}. A lower min cap, or a per-wallet one for low-cap buyers like wallet A.`;
    }
    case "probe under the min wallet buy": {
      const sol = num(/paid ([\d.]+) SOL/);
      return `The wallet paid ${sol ?? "?"} SOL, under COPY_MIN_WALLET_SOL ${g.minWalletSol}. A lower minimum catches it, and more bait buys.`;
    }
    case "wallet already held / later buy":
      return "Not the wallet's first buy of the coin (we copy first buys only). Copying adds would catch it, but adds are not copied.";
    case "re-entry within the window": {
      const min = num(/(\d+) min ago/);
      // COPY_FIRST_BUY_ONLY prints the window as Infinity, a huge COPY_REENTRY_MIN as 1e+36.
      const window = g.reentryMin >= 1e30 ? "COPY_REENTRY_MIN with no time limit: first buys only" : `COPY_REENTRY_MIN ${g.reentryMin}`;
      return `The wallet traded it ${min ?? "?"} min before (${window}). A finite COPY_REENTRY_MIN under ${min ?? "?"} min would have bought it.`;
    }
    case "too old": {
      const age = num(/(\d+) min old/);
      if (age == null) return "Launch time unknown, so the age limit skipped it. Only \"any age\" (0) buys these.";
      // The limit the skip used, from the note; the panel may have moved since.
      const limit = num(/copies only under (\d+) min/) ?? g.maxAgeMin;
      const shown = age < 120 ? `${age} min` : age < 1440 ? `${(age / 60).toFixed(1)} h` : `${(age / 1440).toFixed(1)} days`;
      // The note rounds the age, and the gate skips over the limit: one more minute, to the next 30.
      const need = Math.ceil((age + 1) / 30) * 30;
      const now = g.maxAgeMin === 0 || g.maxAgeMin >= need ? ` Today's limit (${g.maxAgeMin === 0 ? "any age" : `${g.maxAgeMin} min`}) already buys it.` : "";
      return `${shown} old, over the ${limit} min age limit then. A limit of ${need <= 1440 ? `${need} min` : "0 (any age)"} on the Copy wallets panel buys it.${now}`;
    }
    case "too young": {
      const m = /(\d+) s old \(copies only coins (\d+)s\+ old\)/.exec(note);
      return m ? `The coin was ${m[1]} s old, under the ${m[2]} s minimum (COPY_MIN_AGE_SEC, or the wallet's own on its drawer). A lower minimum buys it, and more launch dumps.` : "Too young: under COPY_MIN_AGE_SEC.";
    }
    case "same-name wave": {
      // The numbers the skip used, from the note: settings may have moved since.
      const m = /(\d+) other .* coins in ([\d.]+) min \(COPY_NAME_WAVE_MAX (\d+)\)$/.exec(note);
      if (!m) return "A clone wave of its name. A higher COPY_NAME_WAVE_MAX buys more of these, and more clones.";
      const need = Number(m[1]) + 1;
      const now = g.nameWaveMax === 0 || g.nameWaveMax >= need ? ` Today's COPY_NAME_WAVE_MAX ${g.nameWaveMax} already buys it.` : "";
      return `${m[1]} other coins with this name in ${m[2]} min (COPY_NAME_WAVE_MAX ${m[3]} then). COPY_NAME_WAVE_MAX ${need} buys it, along with more clones.${now}`;
    }
    case "too late":
      return `Our buy would have gone out more than COPY_MAX_LATE_MS ${g.maxLateMs} ms after the wallet's trade. Faster detection, or a looser limit.`;
    case "Jupiter price impact":
      return "Jupiter's route moved the price over 5%. Only a smaller buy fits under that cap.";
    case "no route":
      return /bridge via|multi-hop|No tradable curve/.test(note)
        ? "The coin trades against another token, not SOL, and no curve or main pool for it against that token was found; Jupiter had no route either. Nothing was sent."
        : "No route to buy it then: Jupiter had none and it was not on a pump curve or pool we trade.";
    case "rate limit":
      return "The RPC refused the read (429). Fewer background reads, or a bigger Helius plan.";
    case "slippage":
      return "The price moved past the slippage before it landed. A higher SLIPPAGE_BPS.";
    case "recheck":
      return "The one recheck found it outside the cap band or not buyable.";
    case "traded by hand":
      return "You traded this coin by hand from the main wallet in the last day, so the bot leaves it to you.";
    case "bought":
      return "It was bought (this row is the buy).";
    case "Jupiter route too long":
      return "Jupiter's only route went through too many pools, so the buy was refused. Long routes fill badly and fail often.";
    case "already being bought":
      return "Another wallet's copy of this coin was already going out (or bought): the bot holds one position per coin, so this signal added nothing.";
    case "not enough SOL":
      return "The trading wallet did not have enough SOL for the buy plus fees. Top it up, or a smaller AUTO_BUY_SOL.";
    case "another buy going out":
      return "Only one buy goes out at a time, and another was being prepared at that moment. This one was dropped, not queued.";
    case "max open positions":
      return "MAX_OPEN positions were already open. A higher MAX_OPEN, or fewer coins held at once.";
    case "daily loss limit":
      return "Auto buying stops for the UTC day once losses reach MAX_DAILY_LOSS_SOL. It resumes tomorrow.";
    case "wallet paused":
      return "This wallet's copies were paused for the day (COPY_PAUSE_LOSS_SOL or COPY_PAUSE_STREAK). Resume it on the Wallets tab.";
    case "blocked coin":
      return "The coin is on the block list (BLOCK_MINTS or BLOCKED_MINTS), so it is never bought.";
    case "bundlers hold it":
      return "Too many bundler wallets held it (BUY_MAX_BUNDLERS). A higher limit buys these, and more rugs.";
    case "Jev said wait":
      return "Jev's call was \"wait\" (or its daily cap was reached), and this rule only buys on its go.";
    case "auto buying off":
      return "Auto buying was off (AUTO_BUY=0), the wallet was no longer copied, or AUTO_BUY_SOL was invalid. Nothing could be bought.";
    case "graduated / not on its curve": {
      if (/mayhem/.test(note)) return "A mayhem-mode coin: its curve works differently and this bot does not trade it.";
      if (/not a SOL coin|no SOL-priced/.test(note)) return "The coin is priced in another token, not SOL, and has no SOL pool we trade.";
      if (/not visible|account not found/.test(note)) return "The RPC had not shown the coin's curve or mint yet (too new by a moment). Nothing was sent.";
      return "The coin had already left its bonding curve, and this path buys curve coins only.";
    }
    case "recheck: no price":
      return "The min-cap recheck could not price it: it had left its curve (graduated, mayhem or not on pump), or the read failed. A recheck never buys a coin it cannot price.";
    case "recheck: still under the min cap": {
      return `Skipped for its low cap, then rechecked after the wait: still under COPY_MIN_CAP_USD $${g.minCapUsd.toLocaleString()}. A lower min cap buys it, and more low-cap rugs.`;
    }
    case "recheck: ran past the band":
      return /over the max/.test(note) ? "Skipped for its low cap, then rechecked: by then it was over COPY_MAX_CAP_USD." : "Skipped for its low cap, then rechecked: by then it was over 3x the min cap, too far past the wallet's price to chase.";
    case "wallet sold out":
      return "The wallet sold out of the coin before the recheck, so there was nothing left to follow.";
    case "previous trade pending":
      return "Our last trade of this coin had not confirmed yet, so a new one was held back to avoid a double buy.";
    case "failed on chain": {
      const code = Number(/Custom\D{0,4}(\d+)/.exec(note)?.[1]);
      const what =
        code === 6004 ? "the pool's price moved past our slippage (PumpSwap 6004)"
        : code === 6005 ? "the curve completed and moved to its pool while ours was in flight (6005)"
        : code === 6001 ? "the pool quoted zero tokens for our SOL (6001)"
        : code === 1 ? "an account was short of funds (code 1): usually SOL for the buy plus fees and rent"
        : `the program refused it${code ? ` (code ${code})` : ""}`;
      return `It landed but failed: ${what}. Only the network fee was paid; nothing was bought.`;
    }
    case "send refused":
      return "The transaction was refused before it went out (too large, Sender refused it, or the route simulated badly). Nothing was sent.";
    case "timeout":
      return "A read or route request timed out, so nothing was sent.";
    case "Jupiter busy":
      return "Jupiter could not build the route at that moment. Nothing was sent.";
    case "add not sent":
      return "An add to a coin we already held was due but not sent (another buy going out, a limit, or SOL too low).";
    default:
      return "No explanation for this note yet: the note itself says what stopped it.";
  }
}

export type Missed = { at: number; mint: string; symbol?: string; wallet?: string; rule: string; note: string; why: string; pct: number; sol: number; fix: string };

/** A skip note without its "skipped SYMBOL:" or "rechecked SYMBOL after N s:" lead, so numbers in a symbol never parse. */
export function noteBody(note: string, symbol: string | undefined): string {
  if (!symbol) return note;
  for (const lead of [`skipped ${symbol}: `, `rechecked ${symbol} after `]) {
    if (!note.startsWith(lead)) continue;
    const rest = note.slice(lead.length);
    return lead.startsWith("rechecked") ? rest.replace(/^\d+ s(?: \(gap\))?: /, "") : rest;
  }
  return note;
}
export type RuleTotal = { rule: string; winners: number; losers: number; netSol: number; verdict: string };

export function missedCopies(paths: PathRow[], skips: Skip[], exits: Exits, g: Gates): { winners: Missed[]; rules: RuleTotal[]; badPaths: number } {
  const byMint = new Map<string, Skip[]>();
  for (const s of skips) byMint.set(s.mint, [...(byMint.get(s.mint) ?? []), s]);
  const all: Missed[] = [];
  let badPaths = 0;
  for (const p of paths) {
    if (p.rule !== "copy" || p.bought) continue;
    const skip = skipFor(p, byMint.get(p.mint));
    if (!skip) continue;
    if (badPath(p.points)) badPaths++;
    const pct = simExit(p.points, p.solUsd, exitsFor(exits, p.wallet));
    if (pct == null) continue;
    const rule = skipCategory(skip.reason);
    const why = noteBody(skip.reason, skip.symbol);
    all.push({ at: skip.at, mint: p.mint, symbol: skip.symbol, wallet: skip.wallet, rule, note: skip.reason.slice(0, 200), why: why.slice(0, 200), pct: Math.round(pct * 10) / 10, sol: Math.round((pct / 100) * g.buySol * 1000) / 1000, fix: fixFor(rule, why, g) });
  }
  const totals = new Map<string, RuleTotal>();
  for (const m of all) {
    const t = totals.get(m.rule) ?? { rule: m.rule, winners: 0, losers: 0, netSol: 0, verdict: "" };
    totals.set(m.rule, t);
    if (m.pct > 0) t.winners++;
    else t.losers++;
    t.netSol = Math.round((t.netSol + m.sol) * 1000) / 1000;
  }
  for (const t of totals.values()) {
    const best = Math.max(...all.filter((m) => m.rule === t.rule).map((m) => m.sol));
    t.verdict =
      t.netSol <= 0
        ? "keep it: it saved more than it missed"
        : t.winners < t.losers
          ? `mostly losers (${t.losers} of ${t.winners + t.losers}): the net rests on a few big winners, risky to loosen`
          : t.netSol - best <= 0
            ? "the net is one coin: without it these lost, risky to loosen"
            : "loosening it would have made money on these";
  }
  return { winners: all.filter((m) => m.pct > 0).sort((a, b) => b.sol - a.sol), rules: [...totals.values()].sort((a, b) => b.winners + b.losers - (a.winners + a.losers)), badPaths };
}

/** A data/auto.jsonl paperCopy row: a watch-only wallet's would-be copy closed when it sold (fees off, no stop). */
export type PaperRow = { kind?: string; at: number; wallet?: string; pct?: number };

/** Paper copies per wallet over the last 24 h (a rolling window, as walletResults' d1). */
export function paperResults(log: PaperRow[], now: number): Map<string, PaperTally> {
  const out = new Map<string, PaperTally>();
  for (const r of log) {
    if (r.kind !== "paperCopy" || !r.wallet || typeof r.pct !== "number" || now - r.at > 86_400_000) continue;
    const t = out.get(r.wallet) ?? { n: 0, wins: 0, sumPct: 0 };
    out.set(r.wallet, t);
    t.n++;
    t.sumPct += r.pct;
    if (r.pct > 0) t.wins++;
  }
  return out;
}

/**
 * Live rank of an active wallet: the last 24 h of real copies in SOL, plus paper copies at our size counted at half
 * (paper pays fees but has no stop and exits at the wallet's own sell, so it reads high).
 */
export function liveScore(real: Tally | null | undefined, paper: PaperTally | null | undefined, buySol: number): number {
  return (real?.netSol ?? 0) + ((paper?.sumPct ?? 0) / 100) * buySol * 0.5;
}


/** One line of a coin's story: a skip, a refused or landed buy, a paper copy (watched wallet) or a sell. */
export type StoryEvent = { at: number; kind: "skipped" | "refused" | "bought" | "paper" | "sold"; wallet?: string; rule?: string; why: string; fix?: string; pct?: number; pnlSol?: number };
export type CoinStory = { mint: string; symbol?: string; headline: string; events: StoryEvent[]; after: { pct: number; wallet?: string } | null };

/**
 * Everything the logs say about one coin, oldest first, each skip or refusal with its rule, the note in plain words and
 * what would have bought it (fixFor); and, when it was not bought, what our exits would have made from the signal.
 */
export function coinStory(mint: string, log: (LogRow & { wallet?: string })[], skips: Skip[], paths: PathRow[], exits: Exits, g: Gates): CoinStory {
  const events: StoryEvent[] = [];
  let symbol: string | undefined;
  const explain = (at: number, kind: "skipped" | "refused", note: string, wallet: string | undefined, sym: string | undefined) => {
    const rule = skipCategory(note);
    const why = noteBody(note, sym);
    if (rule === "bought") events.push({ at, kind: "bought", wallet, rule, why });
    else events.push({ at, kind, wallet, rule, why, fix: fixFor(rule, why, g) });
  };
  for (const r of log) {
    if (r.mint !== mint) continue;
    symbol ??= r.symbol;
    if (r.kind === "buy" && r.ok === false) explain(r.at, "refused", r.note ?? "", r.copiedFrom, r.symbol);
    else if (r.kind === "buy" && r.ok) events.push({ at: r.at, kind: "bought", wallet: r.copiedFrom, rule: r.rule, why: r.note ?? "bought" });
    else if (r.kind === "paperCopy") events.push({ at: r.at, kind: "paper", wallet: r.wallet, why: "paper copy: the wallet is watched, not copied, so nothing real was bought", pct: r.pct });
    else if (r.pnlSol != null) events.push({ at: r.at, kind: "sold", why: r.reason ?? "sold", pnlSol: r.pnlSol });
  }
  for (const s of skips) {
    if (s.mint !== mint) continue;
    symbol ??= s.symbol;
    explain(s.at, "skipped", s.reason, s.wallet, s.symbol);
  }
  events.sort((a, b) => a.at - b.at);
  const bought = events.some((e) => e.kind === "bought");
  const first = events.find((e) => e.kind === "refused" || e.kind === "skipped");
  const path = bought ? undefined : paths.find((p) => p.mint === mint && p.rule === "copy" && !p.bought);
  const pct = path ? simExit(path.points, path.solUsd, exitsFor(exits, path.wallet)) : null;
  const headline = bought
    ? "Bought."
    : first
      ? `Not bought: ${first.rule} (first at ${new Date(first.at).toISOString().slice(11, 19)} UTC).`
      : events.length
        ? "Not bought: only watched wallets traded it (paper copies)."
        : "No copied or watched wallet's trade of it is in the logs: the bot never saw a signal for it.";
  return { mint, symbol, headline, events, after: pct == null ? null : { pct: Math.round(pct * 10) / 10, wallet: path?.wallet } };
}
