"use client";

import { useEffect, useState } from "react";
import type { TechCoin } from "@/lib/tech";
import type { FeedCoin } from "@/lib/tape";
import { CoinLogo, compactUsd } from "./cards";
import { age } from "./desk-format";
import type { FeedBuy } from "./live-feed";

type View = { on: boolean; hasKey: boolean; minCapUsd: number; coins: TechCoin[]; spend: { calls: number; usd: number }; waiting: number };

const POLL_MS = 15_000;
const CAPS_MS = 30_000;
/** Caps are read for the newest coins only (the /api/coins limit). */
const CAP_MINTS = 30;
const capTier = (usd: number | null) => (usd == null ? "" : usd < 10_000 ? " t-low" : usd >= 100_000 ? " t-big" : "");

/** Tech tab: new pump.fun coins whose dev ships a product (lib/tech.ts). Display only; Buy is the desk's hand buy. */
export function TechFeed({ now, solPrice, buy, onPick }: { now: number; solPrice: number; buy: FeedBuy; onPick: (mint: string) => void }) {
  const [view, setView] = useState<View | null>(null);
  const [caps, setCaps] = useState<Record<string, FeedCoin>>({});
  useEffect(() => {
    const read = () =>
      void fetch("/api/tech")
        .then((r) => (r.ok ? r.json() : null))
        .then((v: View | null) => v && setView(v))
        .catch(() => undefined);
    read();
    const timer = setInterval(() => !document.hidden && read(), POLL_MS);
    return () => clearInterval(timer);
  }, []);
  const [pick, setPick] = useState<"real" | "product" | null>(null);
  const tab = pick ?? (view?.hasKey ? "product" : "real");
  const coins = (view?.coins ?? []).filter((c) => (tab === "real" ? c.real : c.product === true));
  const mintKey = coins.slice(0, CAP_MINTS).map((c) => c.mint).join();
  useEffect(() => {
    if (!mintKey) return;
    const read = () =>
      void fetch("/api/coins", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mints: mintKey.split(",") }) })
        .then((r) => (r.ok ? r.json() : null))
        .then((got: Record<string, FeedCoin> | null) => got && setCaps((old) => ({ ...old, ...got })))
        .catch(() => undefined);
    read();
    const timer = setInterval(() => !document.hidden && read(), CAPS_MS);
    return () => clearInterval(timer);
  }, [mintKey]);

  if (!view) return <p className="empty">Loading the Tech tab…</p>;
  if (!view.on) return <p className="empty">The Tech tab is off (TECH_ON=0 in .env).</p>;
  return (
    <section className="tech-feed">
      <p className="empty" title="A new pump.fun coin is read once its cap first passes the line: its own site and X account, then Claude Haiku reads the site. Unproven, display only: nothing trades on it.">
        {tab === "real" ? "New coins with a .com .io .ai .org .net .dev .app .co site" : "Coins whose dev ships a product"}, read at ${compactUsd(view.minCapUsd)}+ · today {view.spend.calls} reads, $
        {view.spend.usd.toFixed(2)}
        {view.waiting ? ` · ${view.waiting} waiting` : ""}
        {view.hasKey ? "" : " · no ANTHROPIC_API_KEY: product check off"}
      </p>
      <p className="empty">
        <button type="button" aria-pressed={tab === "real"} onClick={() => setPick("real")}>
          Real site
        </button>{" "}
        <button type="button" aria-pressed={tab === "product"} onClick={() => setPick("product")}>
          Product
        </button>
      </p>
      {coins.length === 0 ? <p className="empty">None yet: coins show here as they pass ${compactUsd(view.minCapUsd)}.</p> : null}
      <ul className="live-rows">
        {coins.map((c) => {
          const k = caps[c.mint];
          const capUsd = k?.capSol != null && solPrice > 0 ? k.capSol * solPrice : null;
          return (
            <li key={c.mint} className="live-item">
              <button type="button" className="live-row" onClick={() => onPick(c.mint)}>
                <CoinLogo src={k?.logo} label={c.symbol} className="live-logo" />
                <span className="l1">
                  <span className="sym">{c.symbol}</span>
                  <span className="cname">{c.name}</span>
                  <span className="fill" />
                  <span className={`cap${capTier(capUsd)}`} title={`Market cap now · $${compactUsd(c.capUsd)} when read`}>
                    ${compactUsd(capUsd ?? c.capUsd)}
                  </span>
                </span>
                <span className="l2">
                  {c.product ? <i className="hold-chip long">product</i> : null}
                  <span title={c.product == null ? "Not classified" : `Classifier's read, confidence ${Math.round(c.confidence * 100)}%`}>{c.what}</span>
                  <span className="fill" />
                  <time dateTime={new Date(c.at).toISOString()}>{age(c.at, now)}</time>
                </span>
              </button>
              <span className="live-links">
                <a href={c.site} target="_blank" rel="noopener noreferrer" title="The coin's own site">
                  {c.host}
                </a>
                {c.handle ? (
                  <a href={`https://x.com/${c.handle}`} target="_blank" rel="noopener noreferrer" title="The coin's X account">
                    @{c.handle}
                  </a>
                ) : null}
                <button type="button" disabled={buy.busy(c.mint)} title={`${buy.live ? "Buy" : "Quote"} ${buy.sol} SOL from ${buy.from}`} onClick={() => buy.onBuy(c.mint, c.symbol)}>
                  Buy
                </button>
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
