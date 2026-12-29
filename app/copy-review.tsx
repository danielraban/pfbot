"use client";

import { useEffect, useState } from "react";
import { coinUrl } from "@/lib/format";

/** Copy review (Wallets tab, lib/copy-review.ts): wallets by real results with a suggested mode, and the skipped copies that would have made money, with why and how to get them. */

type Tally = { n: number; wins: number; netSol: number } | null;
type WalletRow = { wallet: string; name: string | null; mode: "copy" | "watch"; d1: Tally; d3: Tally; d7: Tally; paper: { closed: number; wins: number; avgPct: number } | null; suggestion: { action: "watch" | "copy" | "keep" | "none"; why: string } };
type Winner = { at: number; mint: string; symbol?: string; wallet?: string; walletName: string | null; rule: string; note: string; why: string; pct: number; sol: number; fix: string };
type Rule = { rule: string; winners: number; losers: number; netSol: number; verdict: string };
type Paper = { n: number; wins: number; sumPct: number } | null;
type LiveRow = { wallet: string; name: string | null; mode: "copy" | "watch"; lastMinAgo: number; trades1h: number; real: Tally; paper: Paper; score: number; suggestion: WalletRow["suggestion"] };
type Review = { at: number; live: LiveRow[]; wallets: WalletRow[]; winners: Winner[]; rules: Rule[]; badPaths?: number };

async function post<T>(body: unknown): Promise<T | null> {
  const r = await fetch("/api/trade", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
  return r?.ok ? ((await r.json()) as T) : null;
}

const sol = (v: number) => `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(3)}`;
const tally = (t: Tally) => (t && t.n > 0 ? `${sol(t.netSol)} · ${t.wins}/${t.n}` : "—");
const short = (w: string) => `${w.slice(0, 4)}…${w.slice(-4)}`;
/** Missed winners by skip rule, the rule that cost the most first. */
function missedGroups(winners: Winner[]): { rule: string; sol: number; rows: Winner[] }[] {
  const by = new Map<string, Winner[]>();
  for (const m of winners) {
    const rows = by.get(m.rule) ?? [];
    by.set(m.rule, rows);
    rows.push(m);
  }
  return [...by].map(([rule, rows]) => ({ rule, rows, sol: rows.reduce((t, m) => t + m.sol, 0) })).sort((a, b) => b.sol - a.sol);
}
const signedPct = (v: number) => `${v >= 0 ? "+" : ""}${v.toFixed(1)}%`;

/** A suggestion's one-click button (Switch to watch / Try copying) and its reason. */
function SuggestionCell({ s, onApply }: { s: WalletRow["suggestion"]; onApply: (copy: boolean) => void }) {
  return (
    <>
      {s.action === "watch" ? (
        <button type="button" className="sell sm" title={s.why} onClick={() => onApply(false)}>
          Switch to watch
        </button>
      ) : s.action === "copy" ? (
        <button type="button" className="buy sm" title={s.why} onClick={() => onApply(true)}>
          Try copying
        </button>
      ) : null}{" "}
      <span className="dim">{s.why}</span>
    </>
  );
}

export function CopyReview({ onChanged }: { onChanged: () => void }) {
  const [data, setData] = useState<Review | null>(null);
  const [note, setNote] = useState<string | null>(null);
  // Mounted only while the Wallets page's Review tab is open.
  useEffect(() => {
    const load = () => void post<Review>({ action: "copyReview" }).then((r) => r && setData(r));
    load();
    // 30 s: the live board's pace (the server rebuilds at most every 20 s).
    const id = setInterval(load, 30_000);
    return () => clearInterval(id);
  }, []);

  async function apply(w: { wallet: string; name: string | null }, copy: boolean) {
    const label = w.name ?? short(w.wallet);
    if (copy && !window.confirm(`Copy ${label} live? Every first buy it makes buys for you.`)) return;
    const r = await post<{ ok: boolean; error?: string }>({ action: "walletSet", wallet: w.wallet, copy });
    setNote(r?.ok ? `${label} is now ${copy ? "copied" : "watch-only"}.` : `Not changed: ${r?.error ?? "request failed"}`);
    onChanged();
    void post<Review>({ action: "copyReview" }).then((x) => x && setData(x));
  }

  const actionable = data?.wallets.filter((w) => w.suggestion.action === "watch" || w.suggestion.action === "copy") ?? [];
  return (
    <div className="panel board watchlist copy-review">
      <h2>
        Copy review{" "}
        {data ? (
          <span className="count">
            {data.live.length} active · {actionable.length} to act on · {data.winners.length} missed winners
          </span>
        ) : null}
      </h2>
      {!data ? (
        <p className="empty">Reading the logs…</p>
      ) : (
        <>
          <p className="meta">Real copies (after fees) per wallet, and copies we skipped in the last 3 days priced as if bought at the signal with today&apos;s exits. Suggestions follow plain rules; nothing changes until you click.</p>
          <h3>Live: active in the last hour</h3>
          {data.live.length === 0 ? (
            <p className="empty">No watched wallet traded in the last hour.</p>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>#</th>
                  <th>Wallet</th>
                  <th className="r" title="Its trades in the last hour · minutes since the last">Activity</th>
                  <th className="r" title="Our real copies, last 24 h: net SOL · wins/copies">Real 24h</th>
                  <th className="r" title="Paper copies, last 24 h (watch-only wallets): average % · count. After fees, but no stop and sold at the wallet's own sell: reads high">Paper 24h</th>
                  <th className="r" title="Real SOL (24 h) + paper at our size counted at half">Score</th>
                  <th>Copy?</th>
                </tr>
              </thead>
              <tbody>
                {data.live.map((w, i) => (
                  <tr key={w.wallet}>
                    <td className="dim">{i + 1}</td>
                    <td>
                      <strong>{w.name ?? short(w.wallet)}</strong> <span className="dim">{w.mode}</span>
                    </td>
                    <td className="r dim">
                      {w.trades1h} · {w.lastMinAgo}m ago
                    </td>
                    <td className={`r ${(w.real?.netSol ?? 0) >= 0 ? "up" : "down"}`}>{tally(w.real)}</td>
                    <td className="r dim">{w.paper && w.paper.n > 0 ? `${signedPct(w.paper.sumPct / w.paper.n)} · ${w.paper.n}` : "—"}</td>
                    <td className={`r ${w.score >= 0 ? "up" : "down"}`}>{sol(w.score)}</td>
                    <td>
                      <SuggestionCell s={w.suggestion} onApply={(copy) => void apply(w, copy)} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <h3>Wallets, last 7 days</h3>
          <table>
            <thead>
              <tr>
                <th>Wallet</th>
                <th className="r" title="Our real copies: net SOL · wins/copies">
                  24h
                </th>
                <th className="r">3d</th>
                <th className="r">7d</th>
                <th className="r" title="If copied: paper copies at our size, after fees, but no stop and sold at the wallet's own sell (reads high)">
                  Paper
                </th>
                <th>Suggestion</th>
              </tr>
            </thead>
            <tbody>
              {data.wallets
                .filter((w) => w.mode === "copy" || w.suggestion.action === "copy" || (w.d7?.n ?? 0) > 0)
                .map((w) => (
                  <tr key={w.wallet}>
                    <td>
                      <strong>{w.name ?? short(w.wallet)}</strong> <span className="dim">{w.mode}</span>
                    </td>
                    <td className={`r ${(w.d1?.netSol ?? 0) >= 0 ? "up" : "down"}`}>{tally(w.d1)}</td>
                    <td className={`r ${(w.d3?.netSol ?? 0) >= 0 ? "up" : "down"}`}>{tally(w.d3)}</td>
                    <td className={`r ${(w.d7?.netSol ?? 0) >= 0 ? "up" : "down"}`}>{tally(w.d7)}</td>
                    <td className="r dim">{w.paper ? `${w.paper.avgPct >= 0 ? "+" : ""}${w.paper.avgPct.toFixed(1)}% · ${w.paper.closed}` : "—"}</td>
                    <td>
                      <SuggestionCell s={w.suggestion} onApply={(copy) => void apply(w, copy)} />
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
          <h3>Skip rules, last 3 days</h3>
          <table>
            <thead>
              <tr>
                <th>Rule</th>
                <th className="r" title="Skipped copies that would have made money / lost">
                  Blocked winners · losers
                </th>
                <th className="r" title="What buying every copy this rule skipped would have netted, at our buy size">
                  Net if off
                </th>
                <th>Verdict</th>
              </tr>
            </thead>
            <tbody>
              {data.rules.map((r) => (
                <tr key={r.rule}>
                  <td>{r.rule}</td>
                  <td className="r">
                    {r.winners} · {r.losers}
                  </td>
                  <td className={`r ${r.netSol >= 0 ? "up" : "down"}`}>{sol(r.netSol)} SOL</td>
                  <td className="dim">{r.verdict}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {data.badPaths ? <p className="empty">{data.badPaths} skipped {data.badPaths === 1 ? "copy" : "copies"} left out: a bad price on the path.</p> : null}
          <h3>Copies we should have taken</h3>
          {data.winners.length === 0 ? <p className="empty">No skipped copy in the last 3 days would have made money with today&apos;s exits.</p> : null}
          <div className="review-missed">
            {missedGroups(data.winners).map((g) => (
              <div key={g.rule} className="review-row">
                <div>
                  <strong>{g.rule}</strong>{" "}
                  <span className="up">
                    {g.rows.length} {g.rows.length === 1 ? "coin" : "coins"}, {sol(g.sol)} SOL
                  </span>
                </div>
                <div>
                  Fix for the top coin, {g.rows[0]!.symbol || short(g.rows[0]!.mint)}: {g.rows[0]!.fix}
                </div>
                {g.rows.length > 1 ? <div className="dim">Hover a coin for its own fix.</div> : null}
                <table>
                  <tbody>
                    {g.rows.map((m) => (
                      <tr key={`${m.mint}-${m.at}`} title={m.fix}>
                        <td>
                          <a className="ca-link" href={coinUrl(m.mint)} target="_blank" rel="noreferrer">
                            {m.symbol || short(m.mint)}
                          </a>
                        </td>
                        <td className="r up">+{m.pct.toFixed(0)}%</td>
                        <td className="r up">{sol(m.sol)}</td>
                        <td className="dim">{m.walletName ?? (m.wallet ? short(m.wallet) : "?")}</td>
                        <td className="dim">{new Date(m.at).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}</td>
                        <td className="dim">{m.why}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ))}
          </div>
          {note ? <p className="meta">{note}</p> : null}
          <p className="meta dim">Updated {new Date(data.at).toLocaleTimeString()}. Gains are simulated from recorded prices and lean optimistic (real fills land 1-2 s late).</p>
        </>
      )}
    </div>
  );
}
