"use client";

import { useCallback, useEffect, useState } from "react";

/** Check wallet trades (Wallets tab, lib/copy-check.ts): each watched wallet's latest first buys, and whether a copy would buy them now. */

type Row = { wallet: string; kol?: string; copy: boolean; mint: string; symbol: string; at: number; sol: number | null; capUsd: number | null; capNowUsd: number | null; bornAt: number | null; why: string[] };
type Check = { startedAt: number; doneAt: number | null; total: number; read: number; rows: Row[]; errors: string[]; note: string | null };
type Answer = { ok: boolean; check?: Check | null; note?: string; error?: string };

async function post(body: unknown): Promise<Answer | null> {
  const r = await fetch("/api/trade", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
  return r?.ok ? ((await r.json()) as Answer) : null;
}

const k = (v: number | null) => (v == null ? "—" : v >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : `$${(v / 1e3).toFixed(1)}k`);
const ago = (ms: number) => (ms < 3_600_000 ? `${Math.max(1, Math.round(ms / 60_000))}m` : ms < 86_400_000 ? `${(ms / 3_600_000).toFixed(1)}h` : `${Math.round(ms / 86_400_000)}d`);

export function WalletCheck({ live, onPick }: { live: boolean; onPick: (mint: string) => void }) {
  const [check, setCheck] = useState<Check | null>(null);
  const [error, setError] = useState("");
  const [passingOnly, setPassingOnly] = useState(false);
  const [busy, setBusy] = useState("");
  const [notes, setNotes] = useState<Record<string, { text: string; bad: boolean }>>({});
  const load = useCallback(async (start = false) => {
    const r = await post({ action: "checkWallets", start });
    if (!r?.ok) setError(r?.error ?? "request failed");
    else {
      setError("");
      setCheck(r.check ?? null);
    }
  }, []);
  useEffect(() => void load(), [load]);
  // Poll while a run is going; it reads one wallet every few seconds.
  const running = check != null && check.doneAt == null;
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => void load(), 3_000);
    return () => clearInterval(t);
  }, [running, load]);
  async function buy(r: Row) {
    const key = `${r.wallet}:${r.mint}`;
    if (!window.confirm(`Buy ${r.symbol} now as a copy of ${r.kol ?? r.wallet.slice(0, 6)}? Copy size and copy exits, price capped at its cap now + the gap limit.`)) return;
    setBusy(key);
    try {
      const a = await post({ action: "checkBuy", wallet: r.wallet, mint: r.mint });
      setNotes((n) => ({ ...n, [key]: { text: a?.ok ? (a.note ?? "bought") : (a?.error ?? "request failed"), bad: !a?.ok } }));
      void load();
    } finally {
      setBusy("");
    }
  }
  const now = Date.now();
  const rows = (check?.rows ?? []).filter((r) => !passingOnly || r.why.length === 0);
  const passing = check?.rows.filter((r) => r.why.length === 0).length ?? 0;
  const wallets = [...new Set(rows.map((r) => r.wallet))];
  return (
    <div className="panel board watchlist wallet-check">
      <h2>
        Check wallet trades{" "}
        {check ? (
          <span className="count">
            {running ? `reading ${check.read}/${check.total} wallets` : `${check.total} wallets · ${check.rows.length} coins · ${passing} would buy`}
          </span>
        ) : null}
      </h2>
      <p className="meta">
        Each watched wallet&apos;s 5 latest first buys (GMGN), judged by the copy rules as they stand now. Age and the move since its buy are shown, not judged. One wallet every few seconds (GMGN rate limit), so a full check takes a few minutes.
      </p>
      <div className="view-bar">
        <button type="button" className="buy sm" disabled={running} onClick={() => void load(true)}>
          {running ? "Checking…" : check ? "Check again" : "Check now"}
        </button>
        <button type="button" className={`ghost sm${passingOnly ? " on" : ""}`} aria-pressed={passingOnly} onClick={() => setPassingOnly((v) => !v)}>
          Would buy only ({passing})
        </button>
        {check?.doneAt ? <span className="dim">checked {ago(now - check.doneAt)} ago</span> : null}
      </div>
      {error ? <p className="note bad">{error}</p> : null}
      {check?.note ? <p className="note">{check.note}</p> : null}
      {check?.errors.length ? <p className="note bad" title={check.errors.join("\n")}>{check.errors.length} wallet{check.errors.length > 1 ? "s" : ""} not read: {check.errors[0]}</p> : null}
      {!check ? (
        <p className="empty">No check yet.</p>
      ) : rows.length === 0 ? (
        <p className="empty">{running ? "Reading…" : passingOnly ? "Nothing would be bought now." : "No first buys found."}</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Coin</th>
              <th className="r" title="When it bought · SOL it paid">Its buy</th>
              <th className="r" title="Cap at its price → cap now (DexScreener) · change">Cap</th>
              <th className="r" title="Coin age now">Age</th>
              <th>Verdict</th>
            </tr>
          </thead>
          {wallets.map((w) => {
            const mine = rows.filter((r) => r.wallet === w);
            return (
              <tbody key={w}>
                <tr className="group">
                  <th colSpan={5}>
                    {mine[0]!.kol ?? `${w.slice(0, 4)}…${w.slice(-4)}`} <span className="dim">{mine[0]!.copy ? "copy" : "watch"}</span>
                  </th>
                </tr>
                {mine.map((r) => {
                  const key = `${r.wallet}:${r.mint}`;
                  const move = r.capUsd && r.capNowUsd ? (r.capNowUsd / r.capUsd - 1) * 100 : null;
                  const note = notes[key];
                  return (
                    <tr key={key}>
                      <td>
                        <button type="button" className="link" title={r.mint} onClick={() => onPick(r.mint)}>
                          <strong>{r.symbol}</strong>
                        </button>
                      </td>
                      <td className="r dim">
                        {ago(now - r.at)} ago · {r.sol != null ? `${r.sol.toFixed(2)} SOL` : "other coin"}
                      </td>
                      <td className="r">
                        <span className="dim">{k(r.capUsd)} →</span> {k(r.capNowUsd)}{" "}
                        {move != null ? <span className={move >= 0 ? "up" : "down"}>{`${move >= 0 ? "+" : ""}${Math.round(move)}%`}</span> : null}
                      </td>
                      <td className="r dim">{r.bornAt ? ago(now - r.bornAt) : "—"}</td>
                      <td>
                        {r.why.length === 0 ? (
                          <button type="button" className="buy sm" disabled={!live || busy !== ""} title={live ? "Buy as a copy of this wallet" : "PUMP_LIVE is off"} onClick={() => void buy(r)}>
                            {busy === key ? "Buying…" : live ? "Buy" : "Live only"}
                          </button>
                        ) : (
                          <span className="dim" title={r.why.join("\n")}>
                            {r.why[0]}
                            {r.why.length > 1 ? ` +${r.why.length - 1}` : ""}
                          </span>
                        )}
                        {note ? <span className={note.bad ? "bad" : "up"}> {note.text}</span> : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            );
          })}
        </table>
      )}
    </div>
  );
}
