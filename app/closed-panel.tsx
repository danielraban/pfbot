"use client";

// Closed positions with their P/L, newest first.
import type { ClosedPosition } from "@/lib/auto-log";
import { useView, ViewToggle } from "./cards";
import { holdFor, openTab, shortMint } from "./desk-format";
import { coinUrl } from "@/lib/format";

/** The last 10 closed positions, any rule. The sidebar, under the compact Auto panel. */
export function ClosedPanel({ closed }: { closed: ClosedPosition[] | null }) {
  const [view, setView] = useView("closed");
  if (!closed || closed.length === 0) return null;
  const sol = (n: number) => `${n >= 0 ? "+" : "−"}${Math.abs(n).toFixed(3)} SOL`;
  return (
    <div className="panel adv-card">
      <header className="adv-head">
        <h2 className="adv-title">
          Last {closed.length} closed positions
          <ViewToggle view={view} onView={setView} />
        </h2>
        <p>
          {closed.filter((p) => p.pnlSol > 0).length} of {closed.length} won · net {sol(closed.reduce((sum, p) => sum + p.pnlSol, 0))}. P/L is against what was paid, fees and tip in. Click to open the coin.
        </p>
      </header>
      {view === "cards" ? (
        <div className="closed-list">
          {closed.map((p, i) => {
            const at = (pct: number) => `${Math.max(0, Math.min(100, ((pct + 50) / 150) * 100))}%`;
            return (
              <button key={`${p.mint}${p.closedAt}`} type="button" className={`card2 closed-card ${p.pnlSol >= 0 ? "won" : "lost"}`} style={{ "--i": i } as React.CSSProperties} onClick={() => openTab(coinUrl(p.mint))}>
                <span className="cc-top">
                  <strong>{p.symbol || shortMint(p.mint)}</strong>
                  <span className={`cc-pnl ${p.pnlSol >= 0 ? "up" : "down"}`}>{sol(p.pnlSol)}</span>
                </span>
                <span className="cc-sub">
                  <span>
                    {new Date(p.closedAt).toLocaleTimeString()} · {p.rule ?? "manual"}
                    {p.openedAt != null ? ` · ${holdFor(p.closedAt - p.openedAt)}` : ""}
                  </span>
                  <span>{p.pct != null ? `${p.pct >= 0 ? "+" : ""}${p.pct.toFixed(1)}%` : ""}</span>
                </span>
                {p.peakPct != null && p.pct != null ? (
                  <span className="cc-bar" title={`Peak ${p.peakPct >= 0 ? "+" : ""}${p.peakPct.toFixed(0)}%, sold at ${p.pct >= 0 ? "+" : ""}${p.pct.toFixed(1)}% (${p.reason})`}>
                    <span className="cc-zero" style={{ left: at(0) }} />
                    <span className="cc-peak" style={{ left: at(p.peakPct) }} />
                    <span className={`cc-exit ${p.pct >= 0 ? "up" : "down"}`} style={{ left: at(p.pct) }} />
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : (
      <table className="adv-table">
        <thead>
          <tr>
            <th>Closed</th>
            <th>Coin</th>
            <th className="r">Spent</th>
            <th className="r">P/L</th>
            <th className="r">Peak</th>
            <th>Held</th>
            <th>Exit</th>
          </tr>
        </thead>
        <tbody>
          {closed.map((p) => (
            <tr key={`${p.mint}${p.closedAt}`} className="clickable" onClick={() => openTab(coinUrl(p.mint))}>
              <td className="dim">{new Date(p.closedAt).toLocaleTimeString()}</td>
              <td>
                {p.symbol || shortMint(p.mint)}
                {p.rule ? <span className="adv-sub">{p.rule}</span> : null}
              </td>
              <td className="r dim">{p.spentSol > 0 ? p.spentSol.toFixed(3) : "—"}</td>
              <td className={`r ${p.pnlSol >= 0 ? "up" : "down"}`}>
                {sol(p.pnlSol)}
                {p.pct != null ? <span className="adv-sub">{`${p.pct >= 0 ? "+" : ""}${p.pct.toFixed(1)}%`}</span> : null}
              </td>
              <td className="r dim">{p.peakPct != null ? `${p.peakPct >= 0 ? "+" : ""}${p.peakPct.toFixed(0)}%` : "—"}</td>
              <td className="dim">{p.openedAt != null ? holdFor(p.closedAt - p.openedAt) : "—"}</td>
              <td>{p.reason}</td>
            </tr>
          ))}
        </tbody>
      </table>
      )}
    </div>
  );
}
