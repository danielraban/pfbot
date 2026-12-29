/** One line of the Settings tab log, from data/auto.jsonl. */
export type LogRow = {
  at: number;
  /** filtered: a coin a GMGN rule (snipe, graduate, revival) looked at and turned away, with the reason. */
  kind: "buy" | "add" | "skip" | "sell" | "filtered";
  /** Which rule bought the coin (sells take it from the coin's buy). */
  rule: string | null;
  /** For snipes: the GMGN list the coin came from (sells take it from the coin's buy). */
  source: string | null;
  /** For snipes priced in another coin: that coin's symbol (sells take it from the coin's buy). */
  quote: string | null;
  symbol: string;
  mint: string;
  ok: boolean;
  detail: string;
  pnl: number | null;
  pct: number | null;
};

/** Buys (with skips and adds) and sells logged on `day` (UTC, YYYY-MM-DD), newest first, at most `limit`. */
export function parseAutoLog(text: string, day: string, limit = 500): LogRow[] {
  const out: LogRow[] = [];
  const ruleOf = new Map<string, string>();
  const sourceOf = new Map<string, string>();
  const quoteOf = new Map<string, string>();
  for (const line of text.split("\n")) {
    const onDay = line.includes(`"day":"${day}"`);
    // Earlier days' buys are read for their rule, source and quote only: a coin bought before midnight
    // (UTC) and sold after it still shows which rule bought it. ponytail: buys before the read tail are not seen.
    if (!onDay && !line.includes(`"rule":`)) continue;
    let r: Record<string, unknown>;
    try {
      r = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue; // torn line
    }
    const mint = typeof r.mint === "string" ? r.mint : "";
    const at = Number(r.at);
    if (!mint || !Number.isFinite(at)) continue;
    const note = typeof r.note === "string" ? r.note : "";
    const symbol = typeof r.symbol === "string" ? r.symbol : "";
    // "paper": a buy made with PUMP_LIVE off (a quote only), shown as a buy marked paper.
    if (r.kind === "buy" || r.kind === "paper") {
      const rule = typeof r.rule === "string" ? r.rule : null;
      if (rule) ruleOf.set(mint, rule);
      const source = typeof r.source === "string" ? r.source : null;
      if (source) sourceOf.set(mint, source);
      const quote = typeof r.quote === "string" ? r.quote : null;
      if (quote) quoteOf.set(mint, quote);
      if (!onDay) continue;
      const from = (source ? `[${source}] ` : "") + (quote ? `[paired ${quote}] ` : "");
      const detail = (r.kind === "paper" ? `paper (PUMP_LIVE off): ` : "") + from + note;
      out.push({ at, kind: note.startsWith("skipped") ? "skip" : r.add ? "add" : "buy", rule, source, quote, symbol, mint, ok: r.ok === true, detail, pnl: null, pct: null });
    } else if (onDay && typeof r.reason === "string" && r.kind == null) {
      out.push({
        at,
        kind: "sell",
        rule: ruleOf.get(mint) ?? null,
        source: sourceOf.get(mint) ?? null,
        quote: quoteOf.get(mint) ?? null,
        symbol,
        mint,
        ok: r.ok === true,
        detail: `${r.reason}: ${note}`,
        pnl: typeof r.pnlSol === "number" ? r.pnlSol : null,
        pct: typeof r.pct === "number" ? r.pct : null,
      });
    }
  }
  return out.slice(-limit).reverse();
}

/**
 * Coins turned away before a buy went out on `day` (UTC), newest first, at most `limit`: one row per reason.
 * The rule comes from the reason's prefix ("copy: copycat of …"); rows with none are from the removed snipe
 * rule. From the engine's in-memory skip book, so the log reads no file for them (a restart empties it).
 */
export function skipRows(skips: Iterable<[string, { symbol: string; reasons: { at: number; why: string }[] }]>, day: string, limit = 500): LogRow[] {
  const out: LogRow[] = [];
  for (const [mint, v] of skips) {
    for (const x of v.reasons) {
      if (new Date(x.at).toISOString().slice(0, 10) !== day) continue;
      const m = /^(graduate|revival|trend|copy|scale): /.exec(x.why);
      const rule = m ? (m[1] === "graduate" ? "grad" : m[1]) : "snipe";
      out.push({ at: x.at, kind: "filtered", rule, source: null, quote: null, symbol: v.symbol, mint, ok: false, detail: m ? x.why.slice(m[0].length) : x.why, pnl: null, pct: null });
    }
  }
  return out.sort((a, b) => b.at - a.at).slice(0, limit);
}

/** One bot position from its buy to the wallet holding none of it (data/auto.jsonl "closed" row). */
export type ClosedPosition = {
  mint: string;
  symbol: string;
  rule: string | null;
  /** The first buy's source: the GMGN list, or "kol: A + B" for an old KOL snipe. */
  source?: string | null;
  /** First buy, or null when the buy is older than the log tail read. */
  openedAt: number | null;
  closedAt: number;
  /** Buy plus adds, fees and tip in (0 when the buy is not in the tail). */
  spentSol: number;
  /** Every sell booked on it (trims included). */
  pnlSol: number;
  /** pnlSol over spentSol, or the last sell's % when the spend is unknown. */
  pct: number | null;
  /** The last sell's reason (stop loss, trail, manual sell, ...). */
  reason: string;
  peakPct: number | null;
};

/** The last `limit` closed positions in a log tail, newest first. Positions with no sell booked (a failed buy) are left out. */
export function closedPositions(text: string, limit = 10): ClosedPosition[] {
  // closedAt: a "closed" row seen before the sell row (both written in the same ms, either order: GODSPEED).
  type Open = Omit<ClosedPosition, "closedAt" | "pct"> & { lastPct: number | null; sold: boolean; closedAt?: number };
  const open = new Map<string, Open>();
  const out: ClosedPosition[] = [];
  // Mint -> its last finished position: a sell row logged after the "closed" row (the leftover after a desk
  // Sell all, a bot sell settled late) belongs to it, not to a new entry a later rebuy would inherit.
  const done = new Map<string, ClosedPosition>();
  const finish = (p: Open, closedAt: number) => {
    open.delete(p.mint);
    const { lastPct, sold, closedAt: _early, ...rest } = p;
    void sold;
    void _early;
    const row = { ...rest, closedAt, pct: p.spentSol > 0 ? (p.pnlSol / p.spentSol) * 100 : lastPct };
    out.push(row);
    done.set(p.mint, row);
  };
  const blank = (mint: string, symbol: string): Open => ({ mint, symbol, rule: null, source: null, openedAt: null, spentSol: 0, pnlSol: 0, reason: "", peakPct: null, lastPct: null, sold: false });
  for (const line of text.split("\n")) {
    let r: Record<string, unknown>;
    try {
      r = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue; // torn or empty line
    }
    const mint = typeof r.mint === "string" ? r.mint : "";
    const at = Number(r.at);
    if (!mint || !Number.isFinite(at)) continue;
    const symbol = typeof r.symbol === "string" ? r.symbol : "";
    if (r.kind === "buy" && r.ok === true && !String(r.note ?? "").startsWith("skipped")) {
      const prev = open.get(mint);
      // A buy after a close that never got its sell row (a failed buy, say): a new position.
      const p = prev && prev.closedAt == null ? prev : { ...blank(mint, symbol), openedAt: at, rule: typeof r.rule === "string" ? r.rule : null, source: typeof r.source === "string" ? r.source : null };
      p.spentSol += typeof r.spentSol === "number" ? r.spentSol : 0;
      open.set(mint, p);
    } else if (r.kind == null && typeof r.reason === "string") {
      const late = open.has(mint) ? undefined : done.get(mint);
      if (late) {
        if (typeof r.pnlSol === "number") late.pnlSol += r.pnlSol;
        if (late.spentSol > 0) late.pct = (late.pnlSol / late.spentSol) * 100;
        continue;
      }
      const p = open.get(mint) ?? blank(mint, symbol);
      if (typeof r.pnlSol === "number") p.pnlSol += r.pnlSol;
      p.reason = r.reason;
      p.sold = true;
      if (typeof r.pct === "number") p.lastPct = r.pct;
      if (typeof r.peakPct === "number") p.peakPct = Math.max(p.peakPct ?? -Infinity, r.peakPct);
      if (!p.symbol) p.symbol = symbol;
      open.set(mint, p);
      if (p.closedAt != null) finish(p, p.closedAt);
    } else if (r.kind === "closed") {
      const p = open.get(mint);
      if (!p) continue;
      if (p.sold) finish(p, at);
      else p.closedAt = at;
    }
  }
  return out.slice(-limit).reverse();
}
