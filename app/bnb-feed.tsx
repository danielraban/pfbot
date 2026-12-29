"use client";

import { useEffect, useMemo, useState } from "react";
import type { BnbView } from "@/lib/bnb";
import { buyersOf, checksum, coinWarnings, isBnbAddress, WATCH_MAX, type BnbCoin, type BnbTrade } from "@/lib/bnb-pure";
import { holdOf, type Trade } from "@/lib/live-feed";
import { CoinLogo, compactUsd } from "./cards";
import { age, holdFor, usd } from "./desk-format";
import { NameChip, SameNameCard } from "./same-name";

const POLL_MS = 1_500;
const ROWS = 120;
const HELD_MS = 60_000;
/** GMGN's numbers are dimmed past this. */
const STALE_MS = 15 * 60_000;

const FILTERS = [
  { key: "all", label: "All" },
  { key: "buys", label: "Buys" },
  { key: "multi", label: "2+ wallets" },
  { key: "held", label: "Held 60s+" },
] as const;
type Filter = (typeof FILTERS)[number]["key"];

export type EvmChainId = "bsc" | "base";

async function post(chain: EvmChainId, body: object): Promise<{ status: number; body: unknown } | null> {
  const r = await fetch("/api/bnb", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, chain }) }).catch(() => null);
  return r ? { status: r.status, body: await r.json().catch(() => null) } : null;
}

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
/** Each chain's names and links. Selling: your BNB wallet's key is on pump.fun; on Base, Uniswap's page for the coin. */
const CHAINS = {
  bsc: { name: "BNB", scan: "BscScan", scanUrl: "https://bscscan.com", sellOn: "pump.fun", sellUrl: (coin: string) => `https://pump.fun/coin/${checksum(coin)}?chain=bsc` },
  base: { name: "Base", scan: "BaseScan", scanUrl: "https://basescan.org", sellOn: "Uniswap", sellUrl: (coin: string) => `https://app.uniswap.org/swap?chain=base&inputCurrency=${checksum(coin)}&outputCurrency=NATIVE` },
} as const;
const pct = (v: number | null | undefined) => (v == null ? "—" : `${v < 10 ? Number(v.toFixed(1)) : Math.round(v)}%`);
const money = (v: number | null | undefined) => (v == null ? "—" : `$${compactUsd(v)}`);
const yes = (v: boolean | null, good: string, bad: string) => (v == null ? "—" : v ? good : bad);

/** The coin's cap at a trade: GMGN's price for it, else what was paid over the tokens moved (tax included, so about). */
function capAt(t: BnbTrade, c: BnbCoin | undefined): number | null {
  if (!c?.supply) return null;
  if (t.price) return t.price * c.supply;
  if (t.usd == null || !t.amount || c.decimals == null) return null;
  const tokens = Number(t.amount) / 10 ** c.decimals;
  return tokens > 0 ? (t.usd / tokens) * c.supply : null;
}

const Ext = ({ href, children }: { href: string; children: React.ReactNode }) => (
  <a href={href} target="_blank" rel="noopener noreferrer">
    {children}
  </a>
);

const HoldChip = ({ h }: { h: ({ soldMs: number } | { heldMs: number }) & { sure: boolean } }) =>
  "soldMs" in h ? (
    <i className="hold-chip sold">sold after {holdFor(h.soldMs)}</i>
  ) : h.sure ? (
    <i className={`hold-chip${h.heldMs >= HELD_MS ? " long" : ""}`}>holding {holdFor(h.heldMs)}</i>
  ) : (
    <i className="hold-chip" title="Not watched the whole time since this buy, so a sell may have been missed">no sell seen</i>
  );

/** What the watched wallets on one EVM chain buy and sell, live, with each coin's facts to research. Buying is on GMGN. */
export function BnbFeed({ now, chain = "bsc" }: { now: number; chain?: EvmChainId }) {
  const ch = CHAINS[chain];
  const sellUrl = ch.sellUrl;
  const [view, setView] = useState<BnbView | null>(null);
  const [lost, setLost] = useState(false);
  const [filter, setFilter] = useState<Filter>("buys");
  const [coin, setCoin] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [address, setAddress] = useState("");
  const [name, setName] = useState("");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let stop = false;
    let rev = 0;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      const r = await post(chain, { rev, coin });
      if (stop) return;
      const v = r?.status === 200 ? (r.body as BnbView | null) : null;
      setLost(!v);
      if (v) {
        rev = v.rev;
        setView((old) => (v.same && old ? { ...old, ...v } : v));
      }
      timer = setTimeout(() => void tick(), POLL_MS);
    };
    void tick();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [coin, chain]);

  // A muted wallet is gone from the rows, the buyer counts and the research panel alike.
  const trades = useMemo(() => (view?.trades ?? []).filter((t) => !view?.wallets?.[t.wallet]?.muted), [view?.trades, view?.wallets]);
  const watching = view?.watching ?? {};
  const { byWallet, buyers } = useMemo(() => {
    const byWallet = new Map<string, Trade[]>();
    for (const t of trades) byWallet.set(t.wallet, [...(byWallet.get(t.wallet) ?? []), { at: t.at, mint: t.coin, symbol: "", side: t.side }]);
    return { byWallet, buyers: buyersOf(trades) };
  }, [trades]);

  const wallets = view?.wallets ?? {};
  const coins = view?.coins ?? {};
  const who = (w: string) => wallets[w]?.name || short(w);
  /** "Holding" only if the wallet was watched without a break since the buy: a desk restart, a dropped stream or a mute
   * could each hide its sell, and then only "no sell seen" is true. */
  const hold = (t: BnbTrade) => {
    const h = holdOf(byWallet.get(t.wallet), t.coin, t.at, now);
    const since = Math.max(watching[t.wallet] ?? Infinity, view?.stream?.up ? view.stream.since : Infinity);
    return { ...h, sure: "soldMs" in h || h.start >= since };
  };
  const symbolOf = (c: string) => coins[c]?.coin.symbol ?? trades.find((t) => t.coin === c && t.symbol)?.symbol ?? short(c);

  const mine = view?.mine ?? [];

  const kept = trades
    .filter((t) => {
      if (filter === "all") return true;
      if (t.side !== "buy") return false;
      if (filter === "multi") return (buyers.get(t.coin)?.separate ?? 0) > 1;
      if (filter === "held") {
        const h = hold(t);
        return h.sure && "heldMs" in h && h.heldMs >= HELD_MS;
      }
      return true;
    });
  // One row for wallets that did the same with a coin in the same second: one operator's set, not separate interest.
  const groups = new Map<string, BnbTrade[]>();
  for (const t of kept) {
    const key = `${t.coin}:${t.side}:${Math.floor(t.at / 1000)}`;
    const set = groups.get(key);
    if (set) set.push(t);
    else groups.set(key, [t]);
  }
  const shown = [...groups.values()].slice(0, ROWS);

  const edit = async (wallet: string, change: object, done: string) => {
    const r = await post(chain, { wallet, ...change });
    const error = r ? (r.body as { error?: string } | null)?.error : "the desk did not answer";
    setNote(error ?? done);
    return !error;
  };

  const s = view?.stream;
  const status = lost ? "desk not answering" : !view ? "connecting" : view.off ? view.off : s?.up ? `live · ${s.wallets} wallets${s.missed > 0 ? ` · ${s.missed} transactions unread in 10 min (${s.missedWhy})` : ""}` : `stream down${s?.error ? `: ${s.error}` : ""}. Trades from GMGN's list only, minutes late`;
  const bad = lost || Boolean(view?.off) || (s != null && (!s.up || s.missed > 0));
  const open = coin ? coins[coin] : undefined;
  const c = open?.coin;
  const warn = c ? coinWarnings(c) : null;
  const copyAddress = () =>
    void navigator.clipboard?.writeText(coin ?? "").then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1_200);
    }, () => undefined);

  return (
    <section className="panel live bnb">
      <header className="adv-head">
        <h2>{ch.name} wallets</h2>
        <span className={`bnb-status${bad ? " bad" : ""}`} role="status">
          <i aria-hidden="true" />
          {status}
        </span>
        <nav className="tabs" aria-label={`${ch.name} feed filter`}>
          {FILTERS.map((f) => (
            <button key={f.key} type="button" className={filter === f.key ? "on" : ""} aria-pressed={filter === f.key} onClick={() => setFilter(f.key)}>
              {f.label}
            </button>
          ))}
        </nav>
      </header>
      {view?.listError ? <p className="bnb-note bad">GMGN: {view.listError}</p> : null}

      {mine.length > 0 ? (
        <section className="bnb-mine" aria-label={`Your ${ch.name} coins`}>
          <h3>Your coins</h3>
          <ul>
            {mine.map((h) => {
              const k = coins[h.coin]?.coin;
              const tokens = k?.decimals != null ? Number(BigInt(h.raw)) / 10 ** k.decimals : null;
              const value = tokens != null && k?.priceUsd != null ? tokens * k.priceUsd : null;
              const pnl = value != null && h.costUsd ? value - h.costUsd : null;
              return (
                <li key={`${h.wallet}:${h.coin}`}>
                  <button type="button" className="sym" onClick={() => setCoin(h.coin)}>
                    {symbolOf(h.coin)} <span className="ca">…{h.coin.slice(-4)}</span>
                  </button>
                  <span className="who">{who(h.wallet)}</span>
                  <span title="Tokens held now, read from the chain">{tokens == null ? "—" : compactUsd(tokens)} tokens</span>
                  <span title="Value now, at GMGN's price">{money(value)}</span>
                  {pnl != null && h.costUsd ? (
                    <b className={pnl >= 0 ? "up" : "down"} title={`Cost $${h.costUsd.toFixed(2)}`}>
                      {usd(pnl)} · {pnl >= 0 ? "+" : ""}
                      {Math.round((pnl / h.costUsd) * 100)}%
                    </b>
                  ) : (
                    <i title="A buy paid in plain native coin the feed could not size, or a missed trade">cost not seen</i>
                  )}
                  {h.since != null ? <time dateTime={new Date(h.since).toISOString()}>{age(h.since, now)}</time> : null}
                  <a className="bnb-sell" href={sellUrl(h.coin)} target="_blank" rel="noopener noreferrer">
                    Sell
                  </a>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      {coin ? (
        <section className="bnb-coin" aria-label={`Research ${symbolOf(coin)}`}>
          <header>
            <CoinLogo src={c?.logo} label={symbolOf(coin)} className="live-logo" />
            <h3>{symbolOf(coin)}</h3>
            <b>{money(c?.capUsd)}</b>
            <a className="bnb-buy" href={`https://gmgn.ai/${chain}/token/${coin}`} target="_blank" rel="noopener noreferrer">
              Buy on GMGN
            </a>
            <a className="bnb-sell" href={sellUrl(coin)} target="_blank" rel="noopener noreferrer">
              Sell on {ch.sellOn}
            </a>
            <button type="button" className="bnb-x" aria-label="Close research" onClick={() => setCoin(null)}>
              ×
            </button>
          </header>
          <SameNameCard chain={chain} address={coin} />
          {!c ? <p className="bnb-note">Reading GMGN…</p> : null}
          {open?.error ? <p className="bnb-note bad">GMGN did not answer fully: {open.error}</p> : null}
          {warn && warn.bad.length > 0 ? <p className="bnb-note bad">⚠ {warn.bad.join(" · ")}</p> : null}
          {warn && warn.unknown.length > 0 ? <p className="bnb-note">Not checked: {warn.unknown.join(", ")}</p> : null}
          {c ? (
            <dl>
              {(
                [
                  ["Age", c.createdAt ? age(c.createdAt, now) : "—"],
                  ["Launchpad", c.launchpad ?? "—"],
                  ["Curve", c.progress == null || !c.launchpad ? "—" : c.progress >= 1 ? "graduated" : pct(c.progress * 100)],
                  ["Liquidity", money(c.liqUsd)],
                  ["Holders", c.holders?.toLocaleString() ?? "—"],
                  ["Top 10", pct(c.top10Pct)],
                  ["Buys / sells 1h", `${c.buys1h ?? "—"} / ${c.sells1h ?? "—"}`],
                  ["Tax buy / sell", `${pct(c.buyTaxPct)} / ${pct(c.sellTaxPct)}`],
                  ["Honeypot", yes(c.honeypot, "yes", "no")],
                  ["Source", yes(c.openSource, "public", "hidden")],
                  ["Owner", yes(c.renounced, "renounced", "active")],
                  ["Dev", c.devStatus ? c.devStatus.replace("creator_", "") : "—"],
                ] as const
              ).map(([k, v]) => (
                <div key={k}>
                  <dt>{k}</dt>
                  <dd>{v}</dd>
                </div>
              ))}
            </dl>
          ) : null}
          <ul className="bnb-buyers">
            {(buyers.get(coin)?.wallets ?? []).map((w) => {
              const first = trades.findLast((t) => t.wallet === w && t.coin === coin && t.side === "buy")!;
              const h = hold(first);
              const spent = trades.filter((t) => t.wallet === w && t.coin === coin && t.side === "buy").reduce((a, t) => a + (t.usd ?? 0), 0);
              return (
                <li key={w}>
                  <Ext href={`https://gmgn.ai/${chain}/address/${w}`}>{who(w)}</Ext>
                  <span>{spent > 0 ? money(spent) : "—"} in</span>
                  <span>at {money(capAt(first, c))}</span>
                  <HoldChip h={h} />
                </li>
              );
            })}
          </ul>
          <footer className="live-links">
            <Ext href={`https://dexscreener.com/${chain}/${coin}`}>DexScreener</Ext>
            <Ext href={`${ch.scanUrl}/token/${coin}`}>{ch.scan}</Ext>
            <Ext href={`https://x.com/search?q=${coin}&f=live`}>X search</Ext>
            {c?.twitter && /^\w{1,15}$/.test(c.twitter) ? <Ext href={`https://x.com/${c.twitter}`}>@{c.twitter}</Ext> : null}
            {/* Text, never a link: these pages can be wallet drainers. */}
            {c?.website ? <span title="The coin's own site, not a link: these pages can drain wallets">{c.website.replace(/^https?:\/\//, "").slice(0, 40)}</span> : null}
            <button type="button" className="ca" onClick={copyAddress}>
              {copied ? "copied" : "copy address"}
            </button>
            {open?.at ? <span className="dim">read {age(open.at, now)}</span> : null}
          </footer>
        </section>
      ) : null}

      {view && shown.length === 0 ? <p className="empty">{trades.length === 0 ? `No trades from the watched ${ch.name} wallets yet.` : "Nothing under this filter right now."}</p> : null}
      <ul className="live-rows">
        {shown.map((set) => {
          const t = set[0]!;
          const same = new Set(set.map((x) => x.wallet)).size;
          const size = set.reduce<number | null>((a, x) => (x.usd == null ? a : (a ?? 0) + x.usd), null);
          const read = coins[t.coin];
          const k = read?.coin;
          const was = capAt(t, k);
          const h = t.side === "buy" ? hold(t) : null;
          const n = buyers.get(t.coin)?.separate ?? 0;
          const profit = wallets[t.wallet]?.pnl7d;
          const { bad: danger, unknown } = k ? coinWarnings(k) : { bad: [], unknown: ["anything yet"] };
          const stale = read && now - read.at > STALE_MS ? " stale" : "";
          return (
            <li key={`${t.tx}:${t.wallet}:${t.coin}`} className={`live-item${coin === t.coin ? " picked" : ""}`}>
              <button type="button" className="live-row" onClick={() => setCoin(t.coin)}>
                <CoinLogo src={k?.logo} label={symbolOf(t.coin)} className="live-logo" />
                <span className="l1">
                  <span className="sym">{symbolOf(t.coin)}</span>
                  <span className="born">{k?.createdAt ? age(k.createdAt, now) : ""}</span>
                  <span className="cname">{k?.launchpad ?? ""}</span>
                  <span className="fill" />
                  <span className={`cap${stale}`} title="Market cap now, from GMGN">{money(k?.capUsd)}</span>
                </span>
                <span className="l2">
                  <b>{who(t.wallet)}</b>
                  {profit != null ? <span className={`form ${profit >= 0 ? "up" : "down"}`} title="Realized profit, last 7 days (GMGN)">{usd(profit)} 7d</span> : null}
                  <span className={`what act-${t.side}`}>{t.side === "buy" ? "Bought" : "Sold"}</span>
                  <span className="sol-amt">{size == null ? "$—" : `$${compactUsd(size)}`}</span>
                  {was != null ? <span title="Market cap at this trade (about)">at {money(was)}</span> : null}
                  {h ? <HoldChip h={h} /> : null}
                  <span className="fill" />
                  <time dateTime={new Date(t.at).toISOString()}>{age(t.at, now)}</time>
                </span>
                {n > 1 || same > 1 || danger.length > 0 || unknown.length > 0 || read?.named?.label !== "first" ? (
                  <span className="l3">
                    <NameChip name={read?.named} />
                    {n > 1 ? <i className="why good" title="Wallets that bought in the same second count once">{n} wallets bought</i> : null}
                    {same > 1 ? <i className="why bad" title="Likely one person's wallets or a bundle, not separate interest">{same} wallets in the same second</i> : null}
                    {unknown.length > 0 ? <i className="why">not checked: {unknown.join(", ")}</i> : null}
                    {danger.map((d) => (
                      <i key={d} className="why bad">{d}</i>
                    ))}
                  </span>
                ) : null}
              </button>
              {/* Your wallet's key is not on the desk: selling happens on that page, the desk only opens it. */}
              <span className="live-links">
                <a href={sellUrl(t.coin)} target="_blank" rel="noopener noreferrer" title={`Sell on ${ch.sellOn} (opens the coin page)`}>
                  Sell
                </a>
              </span>
            </li>
          );
        })}
      </ul>

      <details className="bnb-wallets">
        <summary>
          Wallets <span className="count">{Object.keys(watching).length} watched</span>
        </summary>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const a = address.trim();
            if (!isBnbAddress(a)) return setNote("Not a wallet address (0x and 40 characters)");
            void edit(a, { add: name }, "Added").then((ok) => {
              if (!ok) return;
              setAddress("");
              setName("");
            });
          }}
        >
          <input aria-label="Wallet address" placeholder="0x… wallet to watch" value={address} onChange={(e) => setAddress(e.target.value)} />
          <input aria-label="Name" placeholder="name" value={name} onChange={(e) => setName(e.target.value)} />
          <button type="submit">Watch</button>
          {note ? <span role="status">{note}</span> : null}
        </form>
        <ul>
          {Object.entries(wallets)
            .sort(([, a], [, b]) => Number(b.pinned ?? false) - Number(a.pinned ?? false) || (b.pnl7d ?? 0) - (a.pnl7d ?? 0))
            .map(([w, x]) => (
              <li key={w} className={x.muted ? "dim" : ""}>
                <Ext href={`https://gmgn.ai/${chain}/address/${w}`}>{x.name || short(w)}</Ext>
                <span>{x.pnl7d == null ? "—" : `${usd(x.pnl7d)} 7d`}</span>
                <span>{x.muted ? "muted" : w in watching ? (x.pinned ? "yours" : "watched") : (x.pnl7d ?? 0) < 0 && !x.pinned ? "not watched: losing" : `not watched: over the ${WATCH_MAX} limit`}</span>
                <button type="button" onClick={() => void edit(w, { muted: !x.muted }, x.muted ? "Unmuted" : "Muted")}>{x.muted ? "Unmute" : "Mute"}</button>
                {x.pinned ? <button type="button" onClick={() => void edit(w, { remove: true }, "Removed")}>Remove</button> : null}
              </li>
            ))}
        </ul>
      </details>
    </section>
  );
}
