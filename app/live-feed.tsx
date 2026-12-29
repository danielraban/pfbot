"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { coinUrl } from "@/lib/format";
import { PAPER_DAY_MIN_N, rowSignal, SCORE_REPLAY, SCORE_REPLAY_FAST, type RowReason } from "@/lib/gmgn-facts";
import { bigBuyCalls, holdOf, sellRows, trendCalls, liveFeed, moverTier, movers, MOVERS_SHOWN, type FeedInput, type FeedKind, type FeedRow, type Mover, type MoverTrack } from "@/lib/live-feed";
import type { FeedCoin } from "@/lib/tape";
import { CoinLogo, compactUsd, useView, ViewToggle } from "./cards";
import { liveCap } from "./coin-panel";
import { NameChip } from "./same-name";
import { holdOdds, holdOddsText, holdOddsTitle } from "@/lib/hold-odds";

/** The Alerts bell's mute (app/alerts.tsx) silences voice too. */
function voiceMuted(): boolean {
  try {
    return localStorage.getItem("pfbot-alerts-muted") === "1";
  } catch {
    return false;
  }
}

const FILTERS: { key: string; label: string; kinds?: FeedKind[] }[] = [
  { key: "all", label: "All" },
  { key: "copied", label: "Copied", kinds: ["copied"] },
  { key: "watched", label: "Watching", kinds: ["watched"] },
  { key: "skipped", label: "Skipped", kinds: ["skipped"] },
  { key: "sold", label: "Sold", kinds: ["sold", "wallet sold"] },
  { key: "problem", label: "Problems", kinds: ["problem"] },
  { key: "signal", label: "Signal ≥ +1" },
  { key: "held", label: "Held 60s+" },
  { key: "site", label: "Real site" },
];

/** A wallet that traded this recently pulses. */
const HOT_MS = 60_000;
/** Coins whose facts are read: the newest rows' (the server caps it the same). */
const FACT_MINTS = 30;
const FACTS_MS = 30_000;
/** GMGN facts are shown dimmed, with their age, past GMGN_STALE_MS, and kept (as the server does) up to GMGN_KEEP_MS. */
const GMGN_KEEP_MS = 60 * 60_000;
const GMGN_STALE_MS = 15 * 60_000;

/** The active wallet's Buy: its size, its name for the tooltip, and the per-coin lock. */
export type FeedBuy = { live: boolean; sol: number; from: string; busy: (mint: string) => boolean; onBuy: (mint: string, symbol: string) => void };

/** Cap tier for the cap's color: dust, normal, big. */
const capTier = (usd: number | null) => (usd == null ? "" : usd < 10_000 ? " t-low" : usd >= 100_000 ? " t-big" : "");
/** The wallet's side from the row text, for the action's color. */
const side = (text: string) => (/^bought/i.test(text) ? " act-buy" : /^sold/i.test(text) ? " act-sell" : "");

/** A GMGN share, or a dash when GMGN has not answered (never 0). */
const share = (v: number | null | undefined) => (v == null ? "—" : `${v < 10 ? v.toFixed(1) : Math.round(v)}%`);

/** A row's signal as scored, with the wallet form it used, and how late (min) it was scored; 0 = on time. Pending: scored
 * without GMGN's facts while they are awaited (SCORE_REPLAY_FAST), rescored and kept once they land. */
type Scored = ReturnType<typeof rowSignal> & { form: { n: number; avgPct: number | null } | null; lateMin: number; pending?: boolean };
/** A buy is scored once its coin's facts are in; past this its score is marked late. */
const SCORE_LATE_MS = 2 * 60_000;
/** Table view's "Did" column: a short whole word per row kind; the full note is the cell's tooltip. */
const didText = (r: FeedRow) =>
  r.kind === "watched" ? (/^bought/i.test(r.text) ? "Bought" : /^sold/i.test(r.text) ? "Sold" : "Noted") : r.kind === "copied" ? "Copied" : r.kind === "sold" ? "Bot sold" : r.kind === "wallet sold" ? "Sold" : r.kind === "problem" ? "Problem" : (r.tag ?? "Skipped");
const didClass = (r: FeedRow) => {
  const t = didText(r);
  return t === "Bought" || t === "Copied" ? "buy" : t === "Sold" || t === "Bot sold" ? "sell" : t === "Problem" ? "bad" : "skip";
};
/** Reasons read from GMGN: dimmed with the shares when GMGN's read is old. */
const GM_KEYS = new Set(["smart", "snipers", "age"]);
/** Coin age as "45s", "12m", "3h", "2d". */
const ago = (ms: number) => (ms < 60_000 ? `${Math.max(0, Math.round(ms / 1000))}s` : ms < 3_600_000 ? `${Math.round(ms / 60_000)}m` : ms < 86_400_000 ? `${Math.round(ms / 3_600_000)}h` : `${Math.round(ms / 86_400_000)}d`);
/** The badge's tooltip: what this score did in the replay, and the earlier buyers by name. */
const scoreTitle = (score: number, others: string[], pending?: boolean) => {
  const r = (pending ? SCORE_REPLAY_FAST : SCORE_REPLAY)[score];
  const was = r ? `Score ${score > 0 ? "+" : ""}${score}: paper copies at this score made ${r.mean > 0 ? "+" : ""}${r.mean}% on average, ${r.won}% won (n ${r.n}, replay 2026-12-14, later half). The median loses at every score: a few runners carry the average.` : "";
  const wait = pending ? " Early score: GMGN's snipers, smart wallets and age not in yet; it updates when they land." : "";
  return `${was}${wait}${others.length ? ` Bought before (15 min): ${others.join(", ")}.` : ""} Signals for minus against, from the wallet's 24 h paper form, earlier buyers and the coin's facts. Display only.`;
};
/** The score badge, the same in both views. */
const ScoreBadge = ({ sig, others, lateText }: { sig: Scored; others: string[]; lateText: string }) => (
  <span
    className={`score s${sig.score < 0 ? "n" : ""}${Math.abs(sig.score)}${sig.lateMin ? " late" : ""}${sig.pending ? " pending" : ""}`}
    title={`${sig.reasons.length ? `${sig.reasons.map((x) => `${x.good ? "✓" : "✗"} ${x.text}`).join(" · ")}. ` : ""}${scoreTitle(sig.score, others, sig.pending)}${sig.lateMin ? lateText.replace("%m", String(sig.lateMin)) : ""}`}
  >
    {sig.score > 0 ? "+" : sig.score < 0 ? "−" : ""}
    {Math.abs(sig.score)}
    {sig.pending ? "…" : ""}
  </span>
);

/** A wallet buy held this long and not sold: the "Held 60s+" tab, and the chip turns green. */
const HELD_MS = 60_000;
const HOLD_TITLE = "Display only.";
/** Held time as "45s" or "1m20", floored so the label never reads 60s under HELD_MS. */
const heldText = (ms: number) => {
  const s = Math.floor(ms / 1000);
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}` : `${Math.floor(s / 3600)}h`;
};
/** "holding 1m20" or "sold 25s" for a wallet buy, from the run's first buy (said so when that is before this row's). */
const HoldChip = ({ hold, rowAt }: { hold: ReturnType<typeof holdOf>; rowAt: number }) => {
  const from = hold.start < rowAt ? `the first buy of this run (${heldText(rowAt - hold.start)} before this row's buy)` : "this buy";
  return "soldMs" in hold ? (
    <i className="hold-chip sold" title={`The wallet first sold (any size) ${heldText(hold.soldMs)} after ${from}. ${HOLD_TITLE}`}>sold {heldText(hold.soldMs)}</i>
  ) : (
    <i className={`hold-chip${hold.heldMs >= HELD_MS ? " long" : ""}`} title={`The wallet has not sold since ${from}. ${HOLD_TITLE}`}>holding {heldText(hold.heldMs)}</i>
  );
};

/** The coin's own website by its ending: text, never a link (these pages can be wallet drainers). */
const SiteChip = ({ site }: { site: NonNullable<FeedCoin["site"]> }) => (
  <i className={`hold-chip site${site.kind === "real" ? " long" : ""}`} title={`The coin's website, from its launch metadata: ${site.host}. Green: .com .io .ai .org .net .dev .app .co; grey: any other ending. Not a check that the project is real. Unproven, display only, not in the score.`}>
    {site.kind === "real" ? "site " : ""}{site.host}
  </i>
);

const pctText = (pct: number) => `${pct >= 0 ? "+" : ""}${Math.abs(pct) < 10 ? pct.toFixed(1) : Math.round(pct)}%`;

/**
 * What the copied and watched wallets did and what the bot did about it, with each coin's cap, curve and holders and a
 * Buy from the active wallet. Click a row to load its coin in the trade panel.
 */
export function LiveFeed({ input, now, age, onPick, solPrice, held, copyOpen, buy }: { input: FeedInput; copyOpen: Set<string>; now: number; age: (at: number, now: number) => string; onPick: (mint: string) => void; solPrice: number; held: Map<string, number | null>; buy: FeedBuy }) {
  const [filter, setFilter] = useState("all");
  // Cards: a grid of panels, one per trade. Table: one compact line per trade. Kept per browser.
  const [view, setView] = useView("live");
  const [wallet, setWallet] = useState("");
  // A new filter shows its newest rows: the page scrolls back up to the feed's top if it was past it.
  const panel = useRef<HTMLElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const mounted = useRef(false);
  useEffect(() => {
    if (!mounted.current) {
      mounted.current = true;
      return;
    }
    // Stacked (under 1100px) the list scrolls on its own too.
    list.current?.scrollTo(0, 0);
    const el = panel.current;
    const top = Math.max(0, el?.closest(".stack")?.getBoundingClientRect().top ?? 0);
    if (el && el.getBoundingClientRect().top < top) el.scrollIntoView({ block: "start" });
  }, [filter, wallet]);
  const rows = useMemo(() => liveFeed(input), [input]);
  const hidden = useMemo(() => sellRows(rows), [rows]);
  // Only rows that arrive after the page opens slide in.
  const opened = useRef(Date.now());
  // Who traded, latest first: the wallet filter and the "who is active" strip in one.
  const active = useMemo(() => {
    const seen = new Map<string, { wallet: string; who: string; at: number; n: number }>();
    // Hidden sells keep their wallet on the strip (so a picked wallet can always be cleared) but add nothing to its count
    // and do not move it up: they come after every shown row.
    for (const r of [...rows.filter((r) => !hidden.has(r.id)), ...rows.filter((r) => hidden.has(r.id))]) {
      if (!r.wallet) continue;
      const n = hidden.has(r.id) ? 0 : r.count;
      const w = seen.get(r.wallet);
      if (w) w.n += n;
      else seen.set(r.wallet, { wallet: r.wallet, who: r.who, at: r.at, n });
    }
    return [...seen.values()];
  }, [rows, hidden]);
  const kinds = FILTERS.find((f) => f.key === filter)?.kinds;
  // The Signal tab filters on the score, which needs the facts: the facts are read for the rows before that filter.
  const base = rows.filter((r) => (filter === "sold" ? kinds!.includes(r.kind) || r.side === "sell" : (!kinds || kinds.includes(r.kind)) && !hidden.has(r.id)) && (!wallet || r.wallet === wallet));
  // Ticker, cap, curve and holders for the coins on screen, read every 30 s. Only on-screen coins are kept; a coin's
  // GMGN facts outlive a reply without them (a desk restart) for up to GMGN_KEEP_MS from their read.
  const [facts, setFacts] = useState<Record<string, FeedCoin>>({});
  // Real site tab: facts cover only the newest coins, so the older rows' websites come from what the server already read,
  // and the coins that tab shows get their facts first.
  const [sites, setSites] = useState<Record<string, NonNullable<FeedCoin["site"]>>>({});
  const realSite = (mint: string) => (facts[mint]?.site ?? sites[mint])?.kind === "real";
  const baseMints = [...new Set(base.map((r) => r.mint))];
  const factKey = (filter === "site" ? [...baseMints.filter(realSite), ...baseMints.filter((m) => !realSite(m))] : baseMints).slice(0, FACT_MINTS).join();
  const siteMints = useRef<string[]>([]);
  siteMints.current = baseMints;
  useEffect(() => {
    if (filter !== "site") return;
    const read = () =>
      void fetch("/api/coins", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sitesOf: siteMints.current }) })
        .then((res) => (res.ok ? res.json() : null))
        .then((got) => got && setSites(got))
        .catch(() => undefined);
    read();
    const timer = setInterval(() => !document.hidden && read(), FACTS_MS);
    return () => clearInterval(timer);
  }, [filter]);
  // The 30 s poll reads whatever is on screen then. A new row does not restart it: only a coin with no facts yet
  // is read early, a second after it shows (rows from busy wallets land every few seconds).
  const keyRef = useRef(factKey);
  keyRef.current = factKey;
  const factsRef = useRef(facts);
  factsRef.current = facts;
  const load = useCallback((mints: string[]) => {
    if (mints.length === 0) return;
    void fetch("/api/coins", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mints }) })
      .then((res) => (res.ok ? (res.json() as Promise<Record<string, FeedCoin>>) : null))
      .then((got) => {
        if (!got) return;
        // Only the coins on screen are kept: an open tab does not pile up every coin it ever showed.
        const keep = new Set(keyRef.current.split(","));
        // The facts' age arrives in ms (server clock); kept as a time on this tab's clock.
        const at = Date.now();
        for (const coin of Object.values(got)) if (coin.gmgnAgeMs != null) coin.gmgnAt = at - coin.gmgnAgeMs;
        setFacts((prev) =>
          Object.fromEntries(
            Object.entries({ ...prev, ...got })
              .filter(([mint]) => keep.has(mint))
              .map(([mint, coin]) => {
                const was = prev[mint];
                return [mint, !coin.gmgn && was?.gmgn && at - (was.gmgnAt ?? 0) < GMGN_KEEP_MS ? { ...coin, gmgn: was.gmgn, gmgnAt: was.gmgnAt } : coin];
              }),
          ),
        );
      })
      .catch(() => undefined);
  }, []);
  useEffect(() => {
    const timer = setInterval(() => !document.hidden && load(keyRef.current ? keyRef.current.split(",") : []), FACTS_MS);
    return () => clearInterval(timer);
  }, [load]);
  // At most one early read a second: a new row does not push back one already waiting (busy feeds would starve it).
  const soon = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (soon.current || !factKey || factKey.split(",").every((mint) => factsRef.current[mint])) return;
    soon.current = setTimeout(() => {
      soon.current = null;
      load(keyRef.current.split(",").filter((mint) => mint && !factsRef.current[mint]));
    }, 1_000);
  }, [factKey, load]);
  useEffect(() => () => clearTimeout(soon.current ?? undefined), []);
  const [copied, setCopied] = useState("");
  const copyCa = (mint: string) =>
    void navigator.clipboard
      ?.writeText(mint)
      .then(() => {
        setCopied(mint);
        setTimeout(() => setCopied((m) => (m === mint ? "" : m)), 1_200);
      })
      .catch(() => undefined);
  // A wallet's first buy gets a signal (rowSignal): its wallet's 24 h paper form, earlier buyers, and the coin's
  // facts. Scored once, when the facts first arrive, and kept: the replay scored each buy on what was known then, not on
  // the coin's later holders or graduation. A row first scored over SCORE_LATE_MS after its buy is marked late.
  const formOf = new Map(input.wallets.map((w) => [w.wallet, w.paperDay ?? null]));
  const tradesOf = new Map(input.wallets.map((w) => [w.wallet, w.trades]));
  // A wallet buy row (copies are first buys; a watched "Bought" may be an add): scored, timed and given odds.
  const buyRow = (r: FeedRow): r is FeedRow & { others: string[]; wallet: string } => Boolean(r.others && r.wallet && (r.kind === "copied" || (r.kind === "watched" && r.text === "Bought")));
  // Every wallet buy row gets a hold chip (skipped and noted ones too), since its sell row is hidden.
  const holdRow = (r: FeedRow) => (r.side === "buy" && r.wallet ? holdOf(tradesOf.get(r.wallet), r.mint, r.at, now) : null);
  const scored = useRef(new Map<string, Scored>());
  const signalOf = (r: FeedRow): Scored | null => {
    if (!buyRow(r)) return null;
    const kept = scored.current.get(r.id);
    if (kept) return kept;
    const f = facts[r.mint];
    if (!f) return null;
    // Until GMGN's part (snipers, smart wallets, age) lands or the row is SCORE_LATE_MS old: an early score on the rest,
    // not kept (replay --fast: it sorts as well as the full score). Then scored on what there is, and kept.
    const pending = !f.gmgn && Date.now() - r.at < SCORE_LATE_MS;
    const born = f.gmgn?.createdAt;
    const form = r.wallet ? (formOf.get(r.wallet) ?? null) : null;
    if (pending) return { ...rowSignal({ wallet: form, others: r.others.length, grad: f.grad, holders: f.holders, ageMin: null, sniperPct: null, smartDegens: null }), form, lateMin: 0, pending };
    const got: Scored = {
      ...rowSignal({
        wallet: form,
        others: r.others.length,
        grad: f.grad,
        holders: f.holders,
        ageMin: born ? (r.at - born) / 60_000 : null,
        sniperPct: f.gmgn?.sniperPct ?? null,
        smartDegens: f.gmgn?.smartDegens ?? null,
      }),
      form,
      lateMin: Date.now() - r.at > SCORE_LATE_MS ? Math.round((Date.now() - r.at) / 60_000) : 0,
    };
    if (scored.current.size > 2_000) scored.current.clear();
    scored.current.set(r.id, got);
    return got;
  };
  // Movers: each coin's change since the first watched buy in the feed (cap then from that row, cap now live or from
  // the 30 s facts read). Pinned and dropped by movers(), which keeps each coin's peak between reads.
  const moverTrack = useRef(new Map<string, MoverTrack>());
  const moverList = useMemo(() => {
    const coins = new Map<string, { mint: string; symbol: string; firstAt: number; entryCapSol: number; wallets: Set<string>; sol: number }>();
    for (const r of rows) {
      if (!r.others || !r.capSol) continue;
      const c = coins.get(r.mint);
      const sol = r.solSum ?? r.sol ?? 0;
      if (!c) coins.set(r.mint, { mint: r.mint, symbol: r.symbol, firstAt: r.at, entryCapSol: r.capSol, wallets: new Set([r.who]), sol });
      else {
        c.wallets.add(r.who);
        c.sol += sol;
        if (r.at < c.firstAt) Object.assign(c, { firstAt: r.at, entryCapSol: r.capSol });
      }
    }
    const got = movers(
      moverTrack.current,
      [...coins.values()].map((c) => ({ ...c, solIn: c.sol, symbol: facts[c.mint]?.symbol || c.symbol, capSolNow: liveCap(c.mint, facts[c.mint]?.capSol), wallets: [...c.wallets] })),
      Date.now(),
      solPrice,
    );
    moverTrack.current = got.track;
    return got.list;
  }, [rows, facts, solPrice]);
  const moverOf = new Map<string, Mover>(moverList.map((m) => [m.mint, m]));
  // Voice: big wallet buys and movers stepping up a tier, spoken by the browser; silent while the Alerts bell is muted.
  const [voice, setVoice] = useState(false);
  const [bigSol, setBigSol] = useState(10);
  useEffect(() => {
    try {
      setVoice(localStorage.getItem("pfbot-voice") === "1");
      const n = Number(localStorage.getItem("pfbot-voice-big-sol"));
      if (n > 0) setBigSol(n);
    } catch {}
  }, []);
  const saidBuys = useRef(new Set<string>());
  const saidTrend = useRef(new Map<string, { rank: number; firstAt: number }>());
  const buysSince = useRef(opened.current);
  const lastBig = useRef(bigSol);
  useEffect(() => {
    if (bigSol < lastBig.current) buysSince.current = Math.max(buysSince.current, Date.now());
    lastBig.current = bigSol;
  }, [bigSol]);
  useEffect(() => {
    const now = Date.now();
    const lines = [...bigBuyCalls(input, saidBuys.current, bigSol, buysSince.current), ...trendCalls(moverList, saidTrend.current, now, opened.current)];
    if (!lines.length || !voice || voiceMuted() || typeof speechSynthesis === "undefined") return;
    // Chrome refuses speech before the page has had a click (after a reload with Voice on).
    if ((navigator as Navigator & { userActivation?: { hasBeenActive: boolean } }).userActivation?.hasBeenActive === false) return;
    // Newest first: whatever is still queued (or a queue the browser stalled) gives way.
    if (speechSynthesis.speaking || speechSynthesis.pending) speechSynthesis.cancel();
    for (const line of lines.slice(0, 3)) speechSynthesis.speak(new SpeechSynthesisUtterance(line));
  }, [input, moverList, voice, bigSol]);
  useEffect(() => () => {
    if (typeof speechSynthesis !== "undefined") speechSynthesis.cancel();
  }, []);
  const save = (key: string, v: string) => {
    try {
      localStorage.setItem(key, v);
    } catch {}
  };
  const [moversFirst, setMoversFirst] = useState(false);
  // Signal tab: only rows scored (facts in) at +1 or more; a row with no facts yet waits rather than pass unchecked.
  const picked =
    filter === "signal"
      ? base.filter((r) => (signalOf(r)?.score ?? -9) >= 1)
      : filter === "held"
        ? base.filter((r) => {
            const h = buyRow(r) ? holdRow(r) : null;
            return h != null && "heldMs" in h && h.heldMs >= HELD_MS;
          })
        : filter === "site"
          ? base.filter((r) => r.side === "buy" && realSite(r.mint))
          : base;
  const tally = new Map<number, number[]>();
  if (filter === "signal")
    for (const r of base) {
      const sig = signalOf(r);
      const capNow = liveCap(r.mint, facts[r.mint]?.capSol);
      if (sig && capNow && r.capSol) tally.set(sig.score, [...(tally.get(sig.score) ?? []), (capNow / r.capSol - 1) * 100]);
    }
  const tallyList = [...tally].sort((a, b) => b[0] - a[0]).map(([score, ps]) => ({ score, n: ps.length, avg: ps.reduce((a, p) => a + p, 0) / ps.length }));
  // Movers first: pinned coins' rows on top, best first; the rest keep their time order.
  const shown = moversFirst ? [...picked].sort((a, b) => (moverOf.get(b.mint)?.pct ?? -Infinity) - (moverOf.get(a.mint)?.pct ?? -Infinity)) : picked;
  return (
    <section ref={panel} className="panel live">
      <header className="adv-head">
        <h2>Live</h2>
        <ViewToggle view={view} onView={setView} />
        <button type="button" className={`movers-sort${moversFirst ? " on" : ""}`} aria-pressed={moversFirst} title="Put the coins on the movers strip (up 50%+ since the first watched buy) at the top of the feed" onClick={() => setMoversFirst((v) => !v)}>
          Movers first
        </button>
        <button
          type="button"
          className={`movers-sort${voice ? " on" : ""}`}
          aria-pressed={voice}
          title="Speak big wallet buys and movers stepping up (+50%, +100%, +300%). Silent while the Alerts bell is muted"
          onClick={() => {
            setVoice(!voice);
            save("pfbot-voice", voice ? "0" : "1");
            if (typeof speechSynthesis === "undefined") return;
            if (voice) speechSynthesis.cancel();
            else if (!voiceMuted()) speechSynthesis.speak(new SpeechSynthesisUtterance("voice on"));
          }}
        >
          Voice
        </button>
        <label className="voice-big" title="A wallet buy this big or bigger is spoken">
          Big buy ≥
          <input
            type="number"
            min={1}
            step={1}
            value={bigSol}
            onChange={(e) => {
              const n = Number(e.target.value);
              if (n > 0) {
                setBigSol(n);
                save("pfbot-voice-big-sol", String(n));
              }
            }}
          />
          SOL
        </label>
        <nav className="tabs" aria-label="Live feed filter">
          {FILTERS.map((f) => (
            <button key={f.key} type="button" className={filter === f.key ? "on" : ""} onClick={() => setFilter(f.key)}>
              {f.label}
            </button>
          ))}
        </nav>
      </header>
      {active.length > 0 ? (
        <div className="live-who" aria-label="Wallets trading now">
          {active.map((w) => (
            <button key={w.wallet} type="button" className={wallet === w.wallet ? "on" : ""} aria-pressed={wallet === w.wallet} onClick={() => setWallet(wallet === w.wallet ? "" : w.wallet)}>
              <i className={now - w.at < HOT_MS ? "hot" : ""} />
              {w.who} <span>{w.n}</span>
            </button>
          ))}
        </div>
      ) : null}
      {tallyList.length > 0 ? (
        <p className="sig-tally" title="Average market cap change since the wallet's buy, per score, over the scored rows on screen (last 15 min), next to what paper copies at that score made in the replay. Display only.">
          {tallyList.map((t) => (
            <span key={t.score}>
              <b className={`score s${t.score < 0 ? "n" : ""}${Math.abs(t.score)}`}>{t.score > 0 ? "+" : t.score < 0 ? "−" : ""}{Math.abs(t.score)}</b>
              <i className={t.avg >= 0 ? "up" : "down"}>{pctText(t.avg)}</i> n {t.n}
              {SCORE_REPLAY[t.score] ? <small> · replay {pctText(SCORE_REPLAY[t.score].mean)}</small> : null}
            </span>
          ))}
        </p>
      ) : null}
      {shown.length === 0 ? <p className="empty">{filter === "signal" && base.length > 0 ? "No first buy scores +1 or more right now (rows wait for their coin's facts)." : filter === "site" ? "No wallet buy of a coin with a .com, .io or similar website right now (websites take up to a minute to show)." : filter === "held" ? "No wallet buy held 60 s+ without a sell right now." : "Nothing here in the last 15 minutes."}</p> : null}
      {moverList.length > 0 ? (
        <div className="movers" aria-label="Top movers">
          {moverList.slice(0, MOVERS_SHOWN).map((m) => {
            const f = facts[m.mint];
            return (
              <button key={m.mint} type="button" className={`mover mv-${moverTier(m.pct)}${m.fading ? " fading" : ""}`} onClick={() => onPick(m.mint)} title={`${f?.name ?? m.symbol}: ${pctText(m.pct)} since the first watched buy (peak ${pctText(m.peakPct)}). Bought by ${m.wallets.join(", ")}. Display only.`}>
                <CoinLogo src={f?.logo} label={m.symbol} className="mover-logo" />
                <span className="mover-sym">{m.symbol}</span>
                <span className="mover-pct">{pctText(m.pct)}</span>
                <span className="mover-sub">
                  ${compactUsd(m.capUsd)} · {m.solIn.toFixed(1)} SOL in · {m.wallets.length} wallet{m.wallets.length > 1 ? "s" : ""}
                  {moverTier(m.pct) === "run" ? <i className="run-tag">runner</i> : null}
                  {m.fading ? <i className="fade-tag">fading</i> : null}
                </span>
              </button>
            );
          })}
        </div>
      ) : null}
      <ul ref={list} className={`live-rows ${view}`}>
        {view === "table" && shown.length > 0 ? (
          <li className="lt-head" aria-hidden="true">
            <span>Time</span>
            <span>Wallet</span>
            <span>Did</span>
            <span className="r">SOL</span>
            <span>Coin</span>
            <span className="r">Cap</span>
            <span className="r">Since</span>
            <span className="r">Holders</span>
            <span>Signal</span>
            <span />
          </li>
        ) : null}
        {shown.map((r) => {
          // Off-pump coins (no pump suffix) have no pump.fun page: DexScreener.
          const onPump = r.mint.endsWith("pump");
          const f = facts[r.mint];
          const site = f?.site ?? sites[r.mint];
          const symbol = f?.symbol || r.symbol;
          const capSol = liveCap(r.mint, f?.capSol);
          const change = capSol && r.capSol ? (capSol / r.capSol - 1) * 100 : null;
          const bag = held.get(r.mint);
          const capUsd = capSol && solPrice > 0 ? capSol * solPrice : null;
          const gmAgeMs = f?.gmgnAt ? now - f.gmgnAt : 0;
          const gmStale = gmAgeMs > GMGN_STALE_MS ? " stale" : "";
          const gmAge = gmStale ? `; read ${Math.round(gmAgeMs / 60_000)} min ago, may be out of date` : "";
          const sig = signalOf(r);
          const hold = holdRow(r);
          const form = sig ? sig.form : r.wallet && r.others ? (formOf.get(r.wallet) ?? null) : null;
          const born = f?.gmgn?.createdAt;
          const bornAgo = born ? ago(now - born) : "";
          const buyText = `${buy.live ? "Buy" : "Quote (nothing sends)"} ${buy.sol} SOL of ${symbol} from ${buy.from}`;
          const mvClass = moverOf.has(r.mint) ? ` mv-${moverTier(moverOf.get(r.mint)!.pct)}` : "";
          if (view === "table") {
            const solShown = r.count > 1 && r.solSum != null ? r.solSum : r.sol;
            // Past copies at this change this long after the buy: buys only, the first 10 min (lib/hold-odds.ts).
            // A copied row only while the bot's copy is open: a sold copy gets no "hold" odds.
            const odds = buyRow(r) && (r.kind !== "copied" || copyOpen.has(r.mint)) ? holdOdds(change, (now - r.at) / 1000) : null;
            return (
              <li key={r.id} className={`lt-row ${r.kind.replace(" ", "-")}${r.at > opened.current ? " new" : ""}${mvClass}`} onClick={() => onPick(r.mint)}>
                <time className="lt-time">{age(r.at, now)}</time>
                <span className="lt-wallet">
                  <b title={r.who}>{r.who}</b>
                  {form && form.n > 0 && form.avgPct != null ? (
                    <small className={`form${form.n >= PAPER_DAY_MIN_N ? (form.avgPct > 5 ? " up" : form.avgPct < -5 ? " down" : "") : " few"}`} title={`Paper copies of this wallet closed in the last 24 h: ${form.n}, average ${pctText(form.avgPct)}`}>
                      24h {pctText(form.avgPct)}
                    </small>
                  ) : null}
                  {hold ? <HoldChip hold={hold} rowAt={r.at} /> : null}
                </span>
                <span className="lt-did" title={r.text}>
                  <i className={`did ${didClass(r)}`}>{didText(r)}</i>
                  {r.count > 1 ? <em>×{r.count}</em> : null}
                </span>
                <span className={`lt-sol${(solShown ?? 0) >= 10 ? " big" : ""}`} title={r.sol == null ? "SOL not known for this trade (paid through a router in another coin)" : r.count > 1 && r.solSum != null ? `${r.count} trades, ${r.solSum.toFixed(3)} SOL in all` : `${r.sol.toFixed(3)} SOL`}>
                  {solShown == null ? (r.others ? "?" : "") : solShown.toFixed(solShown < 0.1 ? 3 : 2)}
                </span>
                <button
                  type="button"
                  className="lt-coin"
                  title={`Open ${symbol} in the trade panel · ${r.mint}`}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    onPick(r.mint);
                  }}
                >
                  <CoinLogo src={f?.logo} label={symbol} className="lt-logo" />
                  <span>
                    <b>{symbol}</b>
                    <small>{r.side === "buy" && f ? <><NameChip name={f.named} /> </> : null}{r.side === "buy" && site ? <><SiteChip site={site} /> </> : null}{[f?.name && f.name !== symbol ? f.name : "", bornAgo ? `${bornAgo} old` : ""].filter(Boolean).join(" · ")}</small>
                  </span>
                </button>
                <span className={`lt-cap cap${capTier(capUsd)}`} title={r.capSol && solPrice > 0 ? `Market cap now · $${compactUsd(r.capSol * solPrice)} when it traded` : "Market cap now"}>
                  {capUsd != null ? `$${compactUsd(capUsd)}` : capSol ? `${capSol.toFixed(0)} SOL` : "—"}
                </span>
                <span className={`lt-chg${change == null ? "" : change >= 0 ? " up" : " down"}`} title="Market cap change since this wallet's trade">
                  <span>{change == null ? "—" : pctText(change)}</span>
                  {odds ? (
                    <small className={`odds${odds.endMed >= 0 ? " up" : " down"}`} title={`${holdOddsTitle(odds)} Approximate here: measured from the wallet's trade, while the replay starts at our copy's fill about 1 s later.`}>
                      {holdOddsText(odds)}
                    </small>
                  ) : null}
                </span>
                <span className="lt-holders" title={f?.grad ? "Graduated to its pool" : f?.progress != null ? `Bonding curve ${Math.round(f.progress)}% full` : "Holders"}>
                  <span>{f?.holders != null ? `${compactUsd(f.holders)}${f.moreHolders ? "+" : ""}` : "—"}</span>
                  {f?.grad ? (
                    <i className="grad">grad</i>
                  ) : f?.progress != null ? (
                    <i className="curve-bar">
                      <i style={{ width: `${Math.min(100, Math.max(0, f.progress))}%` }} />
                    </i>
                  ) : null}
                </span>
                <span className="lt-sig">
                  {sig ? <ScoreBadge sig={sig} others={r.others ?? []} lateText=" Scored %m min after the buy." /> : null}
                </span>
                <span className="lt-act" onClick={(ev) => ev.stopPropagation()}>
                  <button type="button" className="buy sm" disabled={buy.busy(r.mint) || !(buy.sol > 0)} title={buyText} aria-label={buyText} onClick={() => buy.onBuy(r.mint, symbol)}>
                    {buy.live ? "⚡" : "Q"} {buy.sol}
                  </button>
                  <details className="lt-more">
                    <summary aria-label={`Links for ${symbol}`}>⋯</summary>
                    <span className="lt-menu">
                      <button type="button" onClick={() => copyCa(r.mint)}>
                        {copied === r.mint ? "Copied" : "Copy CA"}
                      </button>
                      <a href={coinUrl(r.mint, onPump)} target="_blank" rel="noreferrer">
                        {onPump ? "pump.fun" : "DexScreener"}
                      </a>
                      <a href={`https://gmgn.ai/sol/token/${r.mint}`} target="_blank" rel="noreferrer">
                        GMGN
                      </a>
                    </span>
                  </details>
                </span>
              </li>
            );
          }
          return (
            <li key={r.id} className={`live-item ${r.kind.replace(" ", "-")}${r.at > opened.current ? " new" : ""}${sig ? " has-sig" : ""}${moverOf.has(r.mint) ? ` mv-${moverTier(moverOf.get(r.mint)!.pct)}` : ""}`}>
              <button type="button" title="Open in the trade panel" className="live-row" onClick={() => onPick(r.mint)}>
                <CoinLogo src={f?.logo} label={symbol} className="live-logo" />
                <span className="l1">
                  <span className="sym" title={r.mint}>{symbol}</span>
                  {f?.name && f.name !== symbol ? <span className="cname">{f.name}</span> : null}
                  {bornAgo ? <span className="born" title="Coin age now">{bornAgo}</span> : null}
                  <span className="fill" />
                  <span className={`cap${capTier(capUsd)}`} title={r.capSol && solPrice > 0 ? `Market cap now · $${compactUsd(r.capSol * solPrice)} when it traded` : "Market cap now"}>
                    {capUsd != null ? `$${compactUsd(capUsd)}` : capSol ? `${capSol.toFixed(0)} SOL` : "—"}
                  </span>
                  <span className={`chg${change == null ? "" : change >= 0 ? " up" : " down"}`} title="Market cap change since the wallet's trade">
                    {change == null ? "" : pctText(change)}
                  </span>
                </span>
                <span className="l2">
                  <b title={r.who}>{r.who}</b>
                  {form && form.n > 0 && form.avgPct != null ? (
                    <span className={`form${form.n >= PAPER_DAY_MIN_N ? (form.avgPct > 5 ? " up" : form.avgPct < -5 ? " down" : "") : " few"}`} title={`Paper copies of this wallet closed in the last 24 h: ${form.n}, average ${pctText(form.avgPct)}${form.n < PAPER_DAY_MIN_N ? ` (under ${PAPER_DAY_MIN_N}: not counted yet)` : ""}`}>
                      24h {pctText(form.avgPct)}
                    </span>
                  ) : null}
                  {hold ? <HoldChip hold={hold} rowAt={r.at} /> : null}
                  {r.side === "buy" && site ? <SiteChip site={site} /> : null}
                  {r.side === "buy" && f ? <NameChip name={f.named} /> : null}
                  {r.sol != null || r.others ? (
                    <span className={`sol-amt${(r.solSum ?? r.sol ?? 0) >= 10 ? " big" : ""}`} title={r.sol == null ? "SOL not known for this trade (paid through a router in another coin)" : r.count > 1 && r.solSum != null ? `${r.count} trades, ${r.solSum.toFixed(3)} SOL in all; the last ${r.sol.toFixed(3)} SOL` : `${r.sol.toFixed(3)} SOL in the wallet's trade`}>
                      {r.sol == null ? "? SOL" : `${(r.count > 1 && r.solSum != null ? r.solSum : r.sol).toFixed(r.sol < 0.1 ? 3 : 2)} SOL`}
                    </span>
                  ) : null}
                  <span className={`what${r.tag ? "" : side(r.text)}`} title={r.text}>
                    {r.tag ? <i className="ftag">{r.tag}</i> : r.text}
                    {r.count > 1 ? <em> ×{r.count}</em> : null}
                  </span>
                  <time>{age(r.at, now)}</time>
                  <span className="fill" />
                  <span className="facts">
                    <span title={f?.grad ? "Graduated to its pool" : "Bonding curve progress"}>{f?.grad ? "grad" : f?.progress != null ? `${Math.round(f.progress)}%` : ""}</span>
                    <span title="Holders">{f?.holders != null ? `${compactUsd(f.holders)}${f.moreHolders ? "+" : ""} h` : ""}</span>
                    {f?.gmgn ? (<>
                    <span className={`gm${gmStale}`} data-k="Snip" title={`Snipers' share of supply (GMGN, top 100 holders${gmAge})`}>{share(f?.gmgn?.sniperPct)}</span>
                    </>) : null}
                  </span>
                  {bag !== undefined ? (
                    <i className="ftag held" title={`${buy.from} holds it`}>
                      held{bag != null ? ` ${bag < 0.01 ? bag.toPrecision(2) : bag.toFixed(2)}` : ""}
                    </i>
                  ) : null}
                </span>
                {sig && sig.reasons.length > 0 ? (
                  <span className="l3">
                    {sig.reasons.map((x: RowReason) => (
                      <i key={x.key} className={`why ${x.good ? "good" : "bad"}${gmStale && GM_KEYS.has(x.key) ? " stale" : ""}`}>
                        {x.good ? "✓" : "✗"} {x.text}
                      </i>
                    ))}
                  </span>
                ) : null}
              </button>
              <span className="live-side">
                {sig ? <ScoreBadge sig={sig} others={r.others ?? []} lateText=" Scored %m min after the buy (the page opened later, or the facts were slow): the coin may have changed since." /> : null}
                <span className="live-links">
                  <button type="button" className="ca" title={`Copy contract address ${r.mint}`} onClick={() => copyCa(r.mint)}>
                    {copied === r.mint ? "copied" : "CA"}
                  </button>
                  <a href={coinUrl(r.mint, onPump)} target="_blank" rel="noreferrer" title={onPump ? "Open on pump.fun" : "Open on DexScreener"}>
                    {onPump ? "pump" : "dex"}
                  </a>
                  <a href={`https://gmgn.ai/sol/token/${r.mint}`} target="_blank" rel="noreferrer" title="Open on GMGN">
                    gmgn
                  </a>
                  <button type="button" className="buy sm" disabled={buy.busy(r.mint) || !(buy.sol > 0)} title={buyText} aria-label={buyText} onClick={() => buy.onBuy(r.mint, symbol)}>
                    {buy.live ? "⚡" : "Q"} {buy.sol}
                  </button>
                </span>
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
