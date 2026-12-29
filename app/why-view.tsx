"use client";

import { useState } from "react";
import { coinUrl } from "@/lib/format";

/** "Why not bought?" (trade panel): every log row about the open coin explained (route coinWhy). Only on a click: it reads the log files. */

type Event = { at: number; kind: "skipped" | "refused" | "bought" | "paper" | "sold"; walletName?: string; rule?: string; why: string; fix?: string; pct?: number; pnlSol?: number };
type Story = { ok: true; mint: string; symbol?: string; headline: string; events: Event[]; after: { pct: number } | null; afterWallet?: string } | { ok: false; error: string };

const KIND: Record<Event["kind"], string> = { skipped: "Skipped", refused: "Not sent", bought: "Bought", paper: "Paper", sold: "Sold" };
const time = (at: number) => new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
const signed = (n: number, digits = 1) => `${n >= 0 ? "+" : ""}${n.toFixed(digits)}`;

export function WhyView({ mint }: { mint: string }) {
  const [busy, setBusy] = useState(false);
  const [story, setStory] = useState<Story | null>(null);
  async function look() {
    if (busy) return;
    setBusy(true);
    try {
      const r = await fetch("/api/trade", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "coinWhy", mint }) }).catch(() => null);
      setStory(r?.ok ? ((await r.json()) as Story) : { ok: false, error: "request failed" });
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="why">
      <div className="why-bar">
        {story ? (
          <button type="button" className="ghost sm" onClick={() => setStory(null)}>
            Hide why
          </button>
        ) : (
          <button type="button" className="ghost sm" disabled={busy} onClick={() => void look()} title="What the bot did with this coin, and why">
            {busy ? "Reading…" : "Why not bought?"}
          </button>
        )}
      </div>
      {story && !story.ok ? <p className="note bad">{story.error}</p> : null}
      {story?.ok ? (
        <div className="why-story">
          <p className="why-head">
            <a className="ca-link" href={coinUrl(story.mint)} target="_blank" rel="noreferrer">
              {story.symbol ?? `${story.mint.slice(0, 6)}…`}
            </a>
            <strong>{story.headline}</strong>
            {story.after ? (
              <span className={story.after.pct >= 0 ? "up" : "down"}>
                If bought at the signal{story.afterWallet ? ` (${story.afterWallet})` : ""}: {signed(story.after.pct)}%
              </span>
            ) : null}
          </p>
          {story.events.length ? (
            <ol className="why-list">
              {story.events.map((e, i) => (
                <li key={i} className={`why-ev ${e.kind}`}>
                  <div className="why-meta">
                    <span className="why-kind">{KIND[e.kind]}</span>
                    {e.walletName ? <span>{e.walletName}</span> : null}
                    <time>{time(e.at)}</time>
                    {e.pct != null ? <span className={e.pct >= 0 ? "up" : "down"}>{signed(e.pct)}%</span> : null}
                    {e.pnlSol != null ? <span className={e.pnlSol >= 0 ? "up" : "down"}>{signed(e.pnlSol, 3)} SOL</span> : null}
                  </div>
                  <p className="why-text">
                    {e.rule && e.kind !== "bought" ? <strong>{e.rule}: </strong> : null}
                    {e.why}
                  </p>
                  {e.fix ? <p className="why-fix">{e.fix}</p> : null}
                </li>
              ))}
            </ol>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
