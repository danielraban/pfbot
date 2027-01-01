"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Flow } from "@/lib/intel";
import { parseUsdAmount, valueAtCap } from "@/lib/format";
import { holdOddsText, holdOddsTitle, type HoldOdds } from "@/lib/hold-odds";

/** Presentational pieces of the desk: the page rail, KPI cards and the Cards / Table switch. Data and handlers come from desk.tsx. */

const ICONS = {
  accounts: "M4 7h16v12H4zM4 7l2-3h12l2 3M15 13h2",
  launched: "M4 19V5M4 19h16M8 15l3-4 3 2 5-6",
  launch: "M12 3c3 2 5 5.5 5 9.5V16H7v-3.5C7 8.5 9 5 12 3Zm0 6h.01M7 14l-3 3v2h3M17 14l3 3v2h-3M10 19l2 2 2-2",
  wallet: "M4 7a2 2 0 0 1 2-2h11v4M4 7v10a2 2 0 0 0 2 2h13V9H6a2 2 0 0 1-2-2Zm12 6h.01",
  live: "M12 12h.01M8.5 8.5a5 5 0 0 0 0 7M15.5 8.5a5 5 0 0 1 0 7M5.5 5.5a9 9 0 0 0 0 13M18.5 5.5a9 9 0 0 1 0 13",
  agent: "M9 3h6M12 3v3M6 6h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Zm3 6h.01M15 9h.01M9 14h6",
  settings: "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Zm7.4 3a7.4 7.4 0 0 0-.1-1.2l2-1.6-2-3.4-2.4 1a7.5 7.5 0 0 0-2-1.2L14.5 3h-5l-.4 2.6a7.5 7.5 0 0 0-2 1.2l-2.4-1-2 3.4 2 1.6a7.4 7.4 0 0 0 0 2.4l-2 1.6 2 3.4 2.4-1a7.5 7.5 0 0 0 2 1.2l.4 2.6h5l.4-2.6a7.5 7.5 0 0 0 2-1.2l2.4 1 2-3.4-2-1.6c.1-.4.1-.8.1-1.2Z",
} as const;

export type IconName = keyof typeof ICONS;

export function Icon({ name }: { name: IconName }) {
  return (
    <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d={ICONS[name]} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export type RailItem<K extends string> = { key: K; label: string; icon: IconName; count?: number; bottom?: boolean };

/** The page rail: icon, label and count per page. A bottom bar on narrow screens (CSS). */
export function Rail<K extends string>({ items, page, onPage }: { items: RailItem<K>[]; page: K; onPage: (k: K) => void }) {
  return (
    <nav className="rail" aria-label="View">
      <span className="rail-mark" aria-hidden="true">
        P
      </span>
      {items.map((it, i) => (
        <button key={it.key} type="button" title={`${it.label} (${i + 1})`} className={[page === it.key ? "on" : "", it.bottom ? "bottom" : ""].join(" ").trim()} aria-current={page === it.key ? "page" : undefined} onClick={() => onPage(it.key)}>
          <Icon name={it.icon} />
          <span className="rail-label">{it.label}</span>
          {it.count ? <span className="rail-count">{it.count > 99 ? "99+" : it.count}</span> : null}
        </button>
      ))}
    </nav>
  );
}

/** "tick-up" / "tick-down" for a moment after a shown number moves, so the change catches the eye. Pass the number as shown (rounded). */
export function useFlash(value: number | null | undefined): string {
  const last = useRef(value);
  const [flash, setFlash] = useState("");
  useEffect(() => {
    const from = last.current;
    last.current = value;
    if (from == null || value == null || from === value) return;
    setFlash(value > from ? "tick-up" : "tick-down");
    const t = setTimeout(() => setFlash(""), 700);
    // A flash cut short (the value moved again or went away) is cleared, never left on.
    return () => {
      clearTimeout(t);
      setFlash("");
    };
  }, [value]);
  return flash;
}

/** One headline number. tone colours it. */
export function Kpi({ label, value, sub, tone = "none", title, className = "", children }: { label: string; value?: ReactNode; sub?: ReactNode; tone?: "up" | "down" | "warn" | "none"; title?: string; className?: string; children?: ReactNode }) {
  return (
    <div className={`kpi tone-${tone} ${className}`.trim()} title={title}>
      <span className="kpi-label">{label}</span>
      {value != null ? <strong className="kpi-value">{value}</strong> : null}
      {children}
      {sub != null ? <span className="kpi-sub">{sub}</span> : null}
    </div>
  );
}

export type PositionCardProps = {
  mint: string;
  symbol: string;
  name: string;
  logo?: string | null;
  /** Managed by the bot's exits; null while the bot's state has not loaded. */
  auto: boolean | null;
  /** Worth now in SOL at the live cap, before sell fees; null = no price yet. */
  valueSol: number | null;
  solPrice: number;
  /** Change from our entry, %; null = no cost found (airdrop) or no price. */
  pct: number | null;
  /** What the coins held cost and the market cap paid, in SOL; null = no cost found. */
  costSol?: number | null;
  entryCapSol?: number | null;
  /** Coins held, and the "if cap hits" target in USD (useCapTarget): the line with their worth at that cap. */
  tokens?: number;
  targetUsd?: number | null;
  /** The supply its cap counts (capSupply); unset (not read yet) = no line, never a guess. */
  supply?: number;
  /** DexScreener trade counts, 5 m volume and 5 m price change; none until its first 5 s poll. */
  flow?: Flow;
  /** Past copies' odds from here (lib/hold-odds.ts): bot copies in their first 10 min only. */
  odds?: HoldOdds | null;
  note: string;
  spark: ReactNode;
  /** Extra wallets trading this coin (accounts-view WalletTrade); unset = none exist. */
  wallets?: ReactNode;
  live: boolean;
  disabled: boolean;
  /** A desk trade on this coin is in flight: the button that sent it shows a sweep. */
  busy?: boolean;
  adds: { label: string; sol: number | null; title: string }[];
  onOpen: () => void;
  /** The trade's promise: the pressed button sweeps until it settles. */
  onAdd: (sol: number) => Promise<unknown>;
  onSell: (fraction?: number) => Promise<unknown>;
  /** A coin you bought by hand: hand it to the bot with only a stop loss at this % down. Unset: no Stop button. */
  stopPct?: number;
  onStop?: () => Promise<unknown>;
  /** Warnings on the coin: "j7tracker" (launched through j7tracker.io), "vamp of X $1.2M". */
  tags?: string[];
};

export const compactUsd = (v: number) => (v >= 1e9 ? `${(v / 1e9).toFixed(2)}B` : v >= 1e6 ? `${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `${(v / 1e3).toFixed(1)}K` : v.toFixed(0));

/** Cents under $100, whole dollars above: three numbers fit on one card line. */
const shortUsd = (v: number) => v.toFixed(v < 100 ? 2 : 0);

/**
 * Who manages a held coin: the bot (its exits run: stop, trail, free trim) or you (no automatic exit: a hand buy, or a
 * coin the bot no longer manages). bot null: the bot's state has not loaded, so nothing is claimed.
 */
export function BuyChip({ bot, live }: { bot: boolean | null; live: boolean }) {
  if (bot == null) return null;
  return bot ? (
    <span className="auto-chip" title="Managed by the bot: its exits run on their own (stop, trail, free trim)">
      bot
    </span>
  ) : (
    <span className="auto-chip hand" title={`No automatic exits: bought by hand, or the bot no longer manages it. ${live ? "Sell 50% or Sell all from here" : "Quote mode: nothing sends"}`}>
      manual
    </span>
  );
}

/** A coin logo; a dead link shows the coin's first letter instead of an empty box. */
export function CoinLogo({ src, label, className }: { src?: string | null; label: string; className: string }) {
  // The failed URL, not a flag: a new logo URL for the same coin gets its own try.
  const [deadSrc, setDeadSrc] = useState<string | null>(null);
  if (!src || deadSrc === src) return <span className={`${className} blank`}>{(Array.from(label)[0] ?? "").toUpperCase()}</span>;
  // eslint-disable-next-line @next/next/no-img-element
  return <img className={className} alt="" src={src} onError={() => setDeadSrc(src)} />;
}

/** One held coin: P/L big, its chart, Sell 50% and Sell all, and the adds quiet underneath. */
export function PositionCard(p: PositionCardProps) {
  // The number as shown: tenths under 10%, whole percent above.
  const flash = useFlash(p.pct == null ? null : Math.abs(p.pct) < 10 ? Math.round(p.pct * 10) / 10 : Math.round(p.pct));
  // The button pressed carries the sweep until its own trade settles; a later trade on the coin from elsewhere
  // (trade panel, feed) never sweeps it.
  const [pressed, setPressed] = useState("");
  const sweep = (key: string) => (p.busy && pressed === key ? " busy" : "");
  const run = (key: string, trade: Promise<unknown>) => {
    setPressed(key);
    void trade.finally(() => setPressed((k) => (k === key ? "" : k)));
  };
  const sell = (key: string, fraction?: number) => run(key, p.onSell(fraction));
  const add = (key: string, sol: number) => run(key, p.onAdd(sol));
  const big = p.pct != null && Math.abs(p.pct) >= 20;
  const tone = p.pct == null ? "" : p.pct >= 0 ? "up" : "down";
  const pct = p.pct == null ? <span className="dim">{p.note.startsWith("No buy") ? "not bought" : "no price"}</span> : `${p.pct >= 0 ? "+" : ""}${Math.abs(p.pct) < 10 ? p.pct.toFixed(1) : Math.round(p.pct)}%`;
  const value = p.valueSol == null ? "—" : `${p.valueSol < 0.01 ? p.valueSol.toPrecision(2) : p.valueSol.toFixed(3)} SOL`;
  const at = p.targetUsd != null && p.tokens != null && p.supply != null ? valueAtCap(p.tokens, p.targetUsd, p.costSol != null && p.solPrice > 0 ? p.costSol * p.solPrice : null, p.supply) : null;
  return (
    <div className={`card2 pos-card${big ? ` glow-${tone}` : ""}`}>
      <button type="button" className="pos-head" onClick={p.onOpen} title="Open the coin">
        <CoinLogo className="pos-logo" src={p.logo} label={p.symbol || p.name || "?"} />
        <span className="pos-names">
          <strong>{p.symbol || p.name || "token"}</strong>
          <span className="pos-addr">
            <BuyChip bot={p.auto} live={p.live} />
            {p.tags?.map((t) => (
              <span key={t} className="auto-chip bad" title={t.startsWith("vamp") ? "An older coin under this ticker already ran: this one copies its name" : "Launched through j7tracker.io: the bot sells it all at J7_TAKE_PROFIT_PCT"}>
                {t.startsWith("vamp") ? t : "j7"}
              </span>
            ))}{" "}
            {`${p.mint.slice(0, 4)}…${p.mint.slice(-4)}`}
          </span>
        </span>
        <span className={`pos-pct ${tone} ${flash}`} title={p.note}>
          {pct}
        </span>
      </button>
      <div className="pos-spark">{p.spark}</div>
      <div className="pos-value">
        <span>{value}</span>
        <span className="dim">{p.valueSol != null && p.solPrice > 0 ? `$${(p.valueSol * p.solPrice).toFixed(2)}` : ""}</span>
      </div>
      {p.costSol != null && p.solPrice > 0 ? (
        <div className="pos-cost dim">
          <span title="What the coins you hold cost, fees in">Cost ${(p.costSol * p.solPrice).toFixed(2)}</span>
          {p.entryCapSol ? <span title="Average market cap you bought at">Entry ${compactUsd(p.entryCapSol * p.solPrice)} MC</span> : null}
          {p.valueSol != null ? (
            <span className={p.valueSol >= p.costSol ? "up" : "down"}>
              {p.valueSol >= p.costSol ? "+" : "−"}${Math.abs((p.valueSol - p.costSol) * p.solPrice).toFixed(2)}
            </span>
          ) : null}
        </div>
      ) : null}
      {at && p.targetUsd != null ? (
        <div className="pos-cost dim" title={`${p.solPrice > 0 ? `${(at.usd / p.solPrice).toFixed(3)} SOL at today's SOL price. ` : ""}What you hold at a $${compactUsd(p.targetUsd)} market cap, before sell fees and price impact`}>
          <span>At ${compactUsd(p.targetUsd)}</span>
          <span>${shortUsd(at.usd)}</span>
          {at.pnl != null && at.multiple != null ? (
            <span className={at.pnl >= 0 ? "up" : "down"}>
              {at.pnl >= 0 ? "+" : "−"}${shortUsd(Math.abs(at.pnl))} ({at.multiple.toFixed(1)}x)
            </span>
          ) : null}
        </div>
      ) : null}
      {p.flow ? (
        <div className="pos-cost dim" title={`DexScreener, last 5 min (1 h: ${p.flow.buys1h} buys / ${p.flow.sells1h} sells)`}>
          <span className={p.flow.buys5m >= p.flow.sells5m ? "up" : "down"}>
            B/S {p.flow.buys5m}/{p.flow.sells5m}
          </span>
          <span>Vol ${compactUsd(p.flow.vol5m)}</span>
          {p.flow.chg5m != null ? <span className={p.flow.chg5m >= 0 ? "up" : "down"}>5m {p.flow.chg5m >= 0 ? "+" : ""}{Math.round(p.flow.chg5m)}%</span> : null}
        </div>
      ) : null}
      {p.odds ? (
        <div className="pos-cost dim" title={`${holdOddsTitle(p.odds)} Banded by the bot's own % (no fees), so it can differ from the P/L above near a band edge.`}>
          <span className={`odds${p.odds.endMed >= 0 ? " up" : " down"}`}>Past copies: {holdOddsText(p.odds)} at 10 min</span>
        </div>
      ) : null}
      <div className="pos-sells">
        <button type="button" className={`sell-half${sweep("half")}`} disabled={p.disabled} title={p.live ? `Sell half now.${p.auto ? " The bot keeps its exits on the rest" : p.auto === false ? " No automatic exit sells the rest" : ""}` : "Quote a sale of half: nothing is sent"} onClick={() => sell("half", 0.5)}>
          {p.live ? "Sell 50%" : "Quote 50%"}
        </button>
        <button type="button" className={`sell pos-sell${sweep("all")}`} disabled={p.disabled} onClick={() => sell("all")}>
          {p.live ? "Sell all" : "Quote all"}
        </button>
      </div>
      <div className="pos-actions" aria-label="Buy more">
        <button type="button" className={sweep("$1").trim()} disabled={p.disabled || !(p.solPrice > 0)} title={p.solPrice > 0 ? `Buy $1 more (${(1 / p.solPrice).toFixed(4)} SOL). The tip and fees come on top` : "No SOL price yet"} onClick={() => p.solPrice > 0 && add("$1", 1 / p.solPrice)}>
          +$1
        </button>
        {p.adds.map((a) => (
          <button key={a.label} type="button" className={sweep(a.label).trim()} disabled={p.disabled || a.sol == null || a.sol < 0.001} title={a.title} onClick={() => a.sol != null && add(a.label, a.sol)}>
            {a.label}
          </button>
        ))}
        {p.auto === false && p.onStop && p.stopPct != null ? (
          <button type="button" className={sweep("stop").trim()} disabled={p.disabled} title={`Bot sells all of this coin at −${p.stopPct}% from your entry, nothing else`} onClick={() => run("stop", p.onStop!())}>
            Stop −{p.stopPct}%
          </button>
        ) : null}
      </div>
      {p.wallets}
    </div>
  );
}

const CAP_KEY = "pfbot-cap-target";

/** The "if cap hits" target as typed, remembered in this browser, and its dollars (null = empty or not an amount). */
export function useCapTarget(): { text: string; usd: number | null; set: (v: string) => void } {
  const [text, setText] = useState("100k");
  useEffect(() => {
    try {
      const saved = localStorage.getItem(CAP_KEY);
      if (saved != null) setText(saved);
    } catch {
      // private window or blocked storage: 100k
    }
  }, []);
  const set = (v: string) => {
    setText(v);
    try {
      localStorage.setItem(CAP_KEY, v);
    } catch {
      // not saved: the target holds until reload
    }
  };
  return { text, usd: parseUsdAmount(text), set };
}

/** One market cap target for every held card. */
export function CapTarget({ target }: { target: ReturnType<typeof useCapTarget> }) {
  return (
    <label className="cap-target" title="Each coin below shows what it would be worth at this market cap. Type 100k, 1.5m or 250000">
      If cap hits $
      <input value={target.text} placeholder="100k" spellCheck={false} autoComplete="off" aria-invalid={target.text.trim() !== "" && target.usd == null} onChange={(ev) => target.set(ev.target.value)} />
    </label>
  );
}

/** Cards or Table for one view, remembered in this browser (storage can throw or be empty: then cards). */
export function useView(key: string): ["cards" | "table", (v: "cards" | "table") => void] {
  const [view, setView] = useState<"cards" | "table">("cards");
  useEffect(() => {
    try {
      if (localStorage.getItem(`pfbot-view-${key}`) === "table") setView("table");
    } catch {
      // private window or blocked storage: cards
    }
  }, [key]);
  const set = (v: "cards" | "table") => {
    setView(v);
    try {
      localStorage.setItem(`pfbot-view-${key}`, v);
    } catch {
      // not saved: the choice holds until reload
    }
  };
  return [view, set];
}

export function ViewToggle({ view, onView }: { view: "cards" | "table"; onView: (v: "cards" | "table") => void }) {
  return (
    <span className="view-toggle" role="group" aria-label="Show as">
      {(["cards", "table"] as const).map((v) => (
        <button key={v} type="button" className={view === v ? "on" : ""} aria-pressed={view === v} onClick={() => onView(v)}>
          {v === "cards" ? "Cards" : "Table"}
        </button>
      ))}
    </span>
  );
}
