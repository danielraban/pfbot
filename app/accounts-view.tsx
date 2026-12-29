"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { coinUrl } from "@/lib/format";
import { GROUP_MAX, overCap } from "@/lib/group-buy-pure";
import type { WalletOrder } from "@/lib/wallet-orders";

/** Accounts tab: extra wallets (app/api/accounts): make or import one, fund it, trade from it, move coins between them. */

export type Account = { name: string; pubkey: string; at: number; archived: boolean; sol: number | null };
type List = { ok: true; passphrase: boolean; live: boolean; maxBuySol: string; main: string | null; mainSol: number | null; treasury: string | null; treasurySol: number | null; rotateFundSol: string | null; rotateNote: string | null; keyProblems?: string[]; accounts: Account[] } | { ok: false; error: string };
type Bag = { mint: string; name: string; symbol: string; ui: string };
type Result = { ok: boolean; error?: string; note?: string; warning?: string; signature?: string; key?: string; keys?: { name: string; pubkey: string; key: string }[] };

export async function post<T>(body: Record<string, unknown>): Promise<T | null> {
  const r = await fetch("/api/accounts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
  return r?.ok ? ((await r.json()) as T) : null;
}

const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
export const walletLabel = (a: Account) => `${a.name} ${a.sol == null ? "" : `${a.sol.toFixed(3)} SOL`}`.trim();
/** After a live send: the RPC lags it, and a Sender-rebroadcast send can take 5-8 s to land, so read at 3 s and 10 s. */
const AFTER_SEND_MS = [3000, 10_000];
/** SOL a wallet keeps on a send (SEND_KEEP_LAMPORTS in lib/trade.ts): Max leaves it. */
const SEND_KEEP_SOL = 0.003;
const amountText = (ui: string) => (Number(ui) >= 1 ? Number(ui).toLocaleString(undefined, { maximumFractionDigits: 2 }) : Number(ui).toPrecision(3));
const coinLabel = (b: Bag) => b.symbol || b.name || short(b.mint);
type Transfer = { from: string; to: string; mint: string; amount: string };
/** A wallet row of the table and the transfer pickers: "main" or an extra wallet's address as key. */
type Row = { key: string; name: string; pubkey: string; sol: number | null; archived: boolean };
/** Most SOL a send can take, rounded down to the lamport (transfer refuses a lamport over); "" when none. */
const maxSol = (sol: number | null) => {
  const lamports = sol == null ? 0 : Math.round(sol * 1e9) - SEND_KEEP_SOL * 1e9;
  return lamports > 0 ? (lamports / 1e9).toFixed(9).replace(/\.?0+$/, "") : "";
};
const said = (r: Result | null, done: string) => (!r ? "request failed" : r.ok ? `${r.signature ? `${done} · ${short(r.signature)}` : (r.note ?? done)}${r.warning ? ` · ${r.warning}` : ""}` : (r.error ?? "failed"));

/** onWalletsChanged: a wallet was added, renamed, archived, funded or traded here, so the desk's wallet pickers reload. */
/** mainBags: the desk's own read of the main wallet's held coins (no second poll here); undefined until its first read. */
export function AccountsView({ mainBags, onWalletsChanged }: { mainBags?: Bag[]; onWalletsChanged?: () => void }) {
  const [list, setList] = useState<List | null>(null);
  // The password-manager reminder, until dismissed in this browser.
  const [keysNoted, setKeysNoted] = useState(() => {
    try {
      return typeof window !== "undefined" && localStorage.getItem("pfbot-keys-noted") === "1";
    } catch {
      return false;
    }
  });
  const noteKeys = () => {
    setKeysNoted(true);
    try {
      localStorage.setItem("pfbot-keys-noted", "1");
    } catch {}
  };
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null);
  const [name, setName] = useState("");
  const [importKey, setImportKey] = useState("");
  const [coin, setCoin] = useState("");
  const [coinSol, setCoinSol] = useState("0.1");
  const [bulkN, setBulkN] = useState("5");
  const [busy, setBusy] = useState(false);
  const [keys, setKeys] = useState<{ name: string; pubkey: string; key: string }[] | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [bags, setBags] = useState<Record<string, Bag[]>>({});
  const [tx, setTx] = useState<Transfer>({ from: "main", to: "", mint: "", amount: "" });
  const load = useCallback(() => void post<List>({ action: "list" }).then((r) => r && setList(r)), []);
  /** One extra wallet's coins; a failed read keeps the last good one. */
  const loadBags = useCallback((wallet: string) => void post<{ ok: boolean; bags?: Bag[] }>({ action: "bags", wallet }).then((r) => r?.ok && setBags((m) => ({ ...m, [wallet]: r.bags ?? [] }))), []);
  const walletKeys = list?.ok ? [...(list.treasury && list.treasury !== list.main ? [list.treasury] : []), ...list.accounts.filter((a) => !a.archived || showArchived).map((a) => a.pubkey)].join(",") : "";
  const loadAllBags = useCallback(() => walletKeys.split(",").filter(Boolean).forEach(loadBags), [walletKeys, loadBags]);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  useEffect(() => () => timers.current.forEach(clearTimeout), []);
  /**
   * After a trade or send touching `wallets` ("main" is the desk's to reload): read now, and again at AFTER_SEND_MS when
   * live (the RPC lags a send). Earlier re-reads are kept: a second send must not cancel the first one's.
   */
  const changed = (...touched: string[]) => {
    const wallets = touched.filter((w) => w && w !== "main");
    load();
    wallets.forEach(loadBags);
    if (!(list?.ok && list.live && touched.length)) return void onWalletsChanged?.();
    for (const ms of AFTER_SEND_MS) {
      const id = setTimeout(() => {
        timers.current = timers.current.filter((t) => t !== id);
        load();
        wallets.forEach(loadBags);
      }, ms);
      timers.current.push(id);
    }
    onWalletsChanged?.();
  };
  useEffect(() => {
    load();
    const t = setInterval(() => !document.hidden && load(), 15_000);
    return () => clearInterval(t);
  }, [load]);
  useEffect(() => {
    loadAllBags();
    // A minute, not 15 s: two RPC reads per wallet, and there can be dozens of wallets.
    const t = setInterval(() => !document.hidden && loadAllBags(), 60_000);
    return () => clearInterval(t);
  }, [loadAllBags]);
  if (!list) return <section className="panel accounts"><p className="empty">Loading wallets…</p></section>;
  if (!list.ok) return <section className="panel accounts"><p className="note bad">{list.error}</p></section>;
  const others = list.accounts.filter((a) => !a.archived);
  const archived = list.accounts.filter((a) => a.archived);
  const shown = showArchived ? list.accounts : others;
  const all = mainBags ? { ...bags, main: mainBags } : bags;
  const rows: Row[] = [...(list.main ? [{ key: "main", name: "Main (bot)", pubkey: list.main, sol: list.mainSol, archived: false }] : []), ...(list.treasury && list.main && list.treasury !== list.main ? [{ key: list.treasury, name: "Treasury", pubkey: list.treasury, sol: list.treasurySol, archived: false }] : []), ...shown.map((a) => ({ key: a.pubkey, name: a.name, pubkey: a.pubkey, sol: a.sol, archived: a.archived }))];
  async function run(body: Record<string, unknown>, done: string): Promise<Result | null> {
    if (busy) return null;
    setBusy(true);
    try {
      const r = await post<Result>(body);
      setNote({ text: said(r, done), bad: !r?.ok });
      if (r?.ok) changed();
      return r;
    } finally {
      setBusy(false);
    }
  }
  async function add(kind: "create" | "import") {
    const r = await run({ action: kind, name, key: importKey }, "Wallet added");
    if (r?.ok) {
      setName("");
      setImportKey("");
    }
  }
  return (
    <section className="panel accounts">
      <header className="acc-head">
        <h2>Accounts</h2>
        <span className="meta">Your extra wallets, traded by hand. The bot only trades the main wallet{list.main ? ` (${short(list.main)})` : ""}. Export a key to trade a wallet on Axiom or padre.</span>
      </header>
      {list.keyProblems?.length ? (
        <p className="note bad">
          Key check failed (no rotation runs until this is fixed): {list.keyProblems.join("; ")}
        </p>
      ) : null}
      {list.passphrase && !keysNoted ? (
        <p className="note">
          Keep WALLETS_PASSPHRASE and WALLET_SECRET from .env in a password manager: without them the keys here (and backups in secrets/backups) cannot be opened.{" "}
          <button type="button" className="sm" onClick={() => noteKeys()}>Done</button>
        </p>
      ) : null}
      {list.main && list.treasury && list.passphrase ? (
        <div className="acc-new">
          <span className="meta">
            Bot {short(list.main)}{list.mainSol == null ? "" : ` ${list.mainSol.toFixed(3)} SOL`} · Treasury {list.treasury === list.main ? "same wallet (no rotation yet)" : `${short(list.treasury)}${list.treasurySol == null ? "" : ` ${list.treasurySol.toFixed(3)} SOL`}`}
            {list.rotateNote ? ` · Last rotation: ${list.rotateNote}` : ""}
          </span>
          <button
            type="button"
            className="sm"
            disabled={busy || !list.rotateFundSol || !list.live}
            title={!list.live ? "Needs PUMP_LIVE: a rotation sends real SOL" : list.rotateFundSol ? `Bot must be flat. Treasury funds a new wallet with ${list.rotateFundSol} SOL, the bot switches to it, the old wallet is swept to the treasury` : "Set ROTATE_FUND_SOL in .env"}
            onClick={() => {
              if (window.confirm(`Move the bot to a new wallet? The treasury sends it ${list.rotateFundSol} SOL and the current bot wallet is swept back. Coins still in it (hand bags, dust) stay there with 0.01 SOL for fees, under Accounts (the first rotation leaves them in the treasury, shown there). Reload the page after.`)) void run({ action: "rotate" }, "Rotated");
            }}
          >
            Rotate now
          </button>
        </div>
      ) : null}
      {!list.passphrase ? (
        <p className="note bad">Add WALLETS_PASSPHRASE (12+ characters) to .env and restart the desk: it encrypts these wallets&apos; keys. Keep it safe; without it the keys cannot be opened.</p>
      ) : (
        <form className="acc-new" onSubmit={(ev) => { ev.preventDefault(); void add(importKey.trim() ? "import" : "create"); }}>
          <input value={name} onChange={(ev) => setName(ev.target.value)} placeholder="Name, e.g. Swing" aria-label="New wallet name" maxLength={24} />
          <input value={importKey} onChange={(ev) => setImportKey(ev.target.value)} placeholder="Secret key to import (leave empty to make a new wallet)" aria-label="Secret key to import" type="password" autoComplete="off" />
          <button type="submit" className="buy sm" disabled={busy || !name.trim()}>
            {importKey.trim() ? "Import" : "New wallet"}
          </button>
        </form>
      )}
      {list.passphrase ? (
        <>
          <form className="acc-new" onSubmit={(ev) => { ev.preventDefault(); void run({ action: "coin", mint: coin.trim(), sol: coinSol }, "New wallet funded, bought").then((r) => r?.ok && setCoin("")); }}>
            <input value={coin} onChange={(ev) => setCoin(ev.target.value)} placeholder="Coin address: new wallet, funded from main, buys it" aria-label="Coin for a new wallet" />
            <input value={coinSol} onChange={(ev) => setCoinSol(ev.target.value)} inputMode="decimal" aria-label="SOL to spend" title={`SOL to spend (main also sends 0.01 for fees), max ${list.maxBuySol}`} />
            <button type="submit" className="buy sm" disabled={busy || !coin.trim() || !list.live}>{list.live ? "Wallet + buy" : "Live only"}</button>
          </form>
          <div className="acc-row">
            <input value={bulkN} onChange={(ev) => setBulkN(ev.target.value)} inputMode="numeric" aria-label="How many wallets" style={{ width: "4em" }} />
            <button type="button" className="sm" disabled={busy || !name.trim() || !(Number(bulkN) >= 1)} title="Uses the name above as prefix: Name-1, Name-2, …" onClick={() => void run({ action: "bulk", prefix: name, n: Number(bulkN) }, `Made ${bulkN} wallets`)}>
              Make {bulkN || 0} named {name.trim() || "…"}-n
            </button>
            <button
              type="button"
              className="sm"
              disabled={busy || others.length === 0}
              onClick={() => {
                const p = window.prompt("Type WALLETS_PASSPHRASE to show every wallet's secret key");
                if (p) void post<Result>({ action: "exportAll", passphrase: p }).then((r) => (r?.ok && r.keys ? setKeys(r.keys) : setNote({ text: r?.error ?? "request failed", bad: true })));
              }}
            >
              Export all keys
            </button>
            {archived.length ? <button type="button" className="sm" onClick={() => setShowArchived(!showArchived)}>{showArchived ? "Hide" : "Show"} archived ({archived.length})</button> : null}
          </div>
        </>
      ) : null}
      {keys ? (
        <div className="acc-secret">
          <p className="note bad">Secret keys: anyone with one owns that wallet. Copy them, then hide.</p>
          {keys.map((k) => (
            <div className="acc-row" key={k.pubkey}>
              <strong>{k.name}</strong>
              <code>{short(k.key)}</code>
              <button type="button" className="sm" onClick={() => void navigator.clipboard.writeText(k.key)}>Copy</button>
            </div>
          ))}
          <button type="button" className="sm" onClick={() => setKeys(null)}>Hide</button>
        </div>
      ) : null}
      {note ? <p className={note.bad ? "note bad" : "note"}>{note.text}</p> : null}
      {others.length === 0 && list.passphrase ? <p className="empty">No extra wallets yet. Make one, send it SOL from Main below, then trade from its card.</p> : null}
      <HoldingsTable rows={rows} bags={all} onSend={(from, mint, amount) => setTx({ from, to: "", mint, amount })} />
      <TransferPanel tx={tx} setTx={setTx} rows={rows} bags={all} live={list.live} onSent={(from, to) => changed(from, to)} />
      <datalist id="acc-main-coins">
        {(mainBags ?? []).map((c) => (
          <option key={c.mint} value={c.mint}>{c.symbol}</option>
        ))}
      </datalist>
      <div className="acc-grid">
        {list.treasury && list.main && list.treasury !== list.main ? (
          <AccountCard key="treasury" a={{ name: "Treasury (WALLET_SECRET)", pubkey: list.treasury, at: 0, archived: false, sol: list.treasurySol }} treasury bags={bags[list.treasury]} main={list.main} live={list.live} maxBuySol={list.maxBuySol} onChanged={() => changed(list.treasury!)} onSend={(mint, amount) => setTx({ from: list.treasury!, to: "", mint, amount })} />
        ) : null}
        {shown.map((a) => (
          <AccountCard key={a.pubkey} a={a} bags={bags[a.pubkey]} main={list.main} live={list.live} maxBuySol={list.maxBuySol} onChanged={() => changed(a.pubkey)} onSend={(mint, amount) => setTx({ from: a.pubkey, to: "", mint, amount })} />
        ))}
      </div>
    </section>
  );
}

/** Every wallet in one table, Main first: its SOL and each coin it holds. A coin's Send fills the transfer panel. */
function HoldingsTable({ rows, bags, onSend }: { rows: Row[]; bags: Record<string, Bag[]>; onSend: (from: string, mint: string, amount: string) => void }) {
  if (!rows.length) return null;
  return (
    <table className="adv-table acc-table">
      <thead>
        <tr>
          <th>Wallet</th>
          <th className="r">SOL</th>
          <th>Coins</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => {
          const held = bags[r.key];
          return (
            <tr key={r.key}>
              <td>
                <strong>{r.name}</strong>{" "}
                <button type="button" className="acc-addr" title="Copy the address" onClick={() => void navigator.clipboard.writeText(r.pubkey)}>{short(r.pubkey)}</button>
              </td>
              <td className="r">{r.sol == null ? "—" : r.sol.toFixed(4)}</td>
              <td className="wrap">
                {held == null ? (
                  <span className="meta">…</span>
                ) : held.length === 0 ? (
                  <span className="meta">none</span>
                ) : (
                  <div className="acc-row">
                    {held.map((b) => (
                      <span key={b.mint} className="acc-chip">
                        <a className="ca-link" href={coinUrl(b.mint, b.mint.endsWith("pump"))} target="_blank" rel="noreferrer" title={b.mint}>{coinLabel(b)}</a>
                        <span className="meta">{amountText(b.ui)}</span>
                        <button type="button" className="acc-chip-send" title={`Send ${coinLabel(b)} from ${r.name}`} aria-label={`Send ${coinLabel(b)} from ${r.name}`} onClick={() => onSend(r.key, b.mint, b.ui)}>→</button>
                      </span>
                    ))}
                  </div>
                )}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/**
 * Send SOL or a coin from any of our wallets to another. Main sends only to an extra wallet (the API refuses
 * anything else); extras also to any address. A coin sent from Main closes its bot position.
 */
function TransferPanel({ tx, setTx, rows, bags, live, onSent }: { tx: Transfer; setTx: (t: Transfer) => void; rows: Row[]; bags: Record<string, Bag[]>; live: boolean; onSent: (from: string, to: string) => void }) {
  const [toAddr, setToAddr] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null);
  const from = rows.find((f) => f.key === tx.from) ?? rows[0];
  if (!from) return null;
  // Never into an archived wallet (hidden from the desk's pickers). Main sends only to an extra wallet; the others to Main, each other, or any address.
  const tos = rows.filter((r) => r.key !== from.key && !r.archived);
  const custom = from.key !== "main";
  const to = tx.to === "custom" && custom ? "custom" : (tos.find((t) => t.key === tx.to)?.key ?? tos[0]?.key ?? (custom ? "custom" : ""));
  const dest = to === "custom" ? toAddr.trim() : to;
  const held = bags[from.key] ?? [];
  const coin = held.find((b) => b.mint === tx.mint);
  const asset = coin ? coin.mint : "";
  const label = coin ? coinLabel(coin) : "SOL";
  // A wallet or coin that dropped out (archived, sold, sent) clears the amount: a coin's amount must never go out as SOL.
  const amount = from.key === tx.from && (!tx.mint || coin) ? tx.amount : "";
  const max = coin ? coin.ui : maxSol(from.sol);
  const set = (p: Partial<Transfer>) => setTx({ from: from.key, to, mint: asset, amount, ...p });
  async function send() {
    if (busy) return;
    setBusy(true);
    setNote(null);
    try {
      const r = await post<Result>({ action: "send", wallet: from!.key, to: dest, mint: asset, amount });
      setNote({ text: said(r, `Sent ${amount} ${label}`), bad: !r?.ok });
      if (r?.ok) {
        onSent(from!.key, to === "custom" ? "" : dest);
        setTx({ from: from!.key, to, mint: asset, amount: "" });
      }
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="acc-transfer" onSubmit={(ev) => { ev.preventDefault(); void send(); }}>
      <strong>Transfer</strong>
      <select value={from.key} onChange={(ev) => setTx({ from: ev.target.value, to: "", mint: "", amount: "" })} aria-label="From wallet">
        {rows.map((f) => (
          <option key={f.key} value={f.key}>{f.name} {f.sol == null ? "" : `${f.sol.toFixed(3)} SOL`}</option>
        ))}
      </select>
      <span className="meta">to</span>
      <select value={to} onChange={(ev) => set({ to: ev.target.value })} aria-label="To wallet">
        {tos.map((t) => (
          <option key={t.key} value={t.key}>{t.name}</option>
        ))}
        {custom ? <option value="custom">Another address…</option> : null}
      </select>
      {to === "custom" ? <input value={toAddr} onChange={(ev) => setToAddr(ev.target.value)} placeholder="Address" aria-label="Address" /> : null}
      <select value={asset} onChange={(ev) => set({ mint: ev.target.value, amount: "" })} aria-label="What to send">
        <option value="">SOL</option>
        {held.map((b) => (
          <option key={b.mint} value={b.mint}>{coinLabel(b)} ({amountText(b.ui)})</option>
        ))}
      </select>
      <input value={amount} onChange={(ev) => set({ amount: ev.target.value })} placeholder="Amount" inputMode="decimal" aria-label="Amount" />
      <button type="button" className="sm" disabled={!max} title={coin ? "All of it" : `All but ${SEND_KEEP_SOL} SOL kept for fees and rent`} onClick={() => set({ amount: max })}>Max</button>
      <button type="submit" className="buy sm" disabled={busy || !(Number(amount) > 0) || !dest} title={from.key === "main" && coin ? "Closes the bot's position on this coin" : undefined}>{live ? "Send" : "Quote"}</button>
      {note ? <p className={note.bad ? "note bad" : "note"}>{note.text}</p> : null}
    </form>
  );
}

function AccountCard({ a, treasury, bags, main, live, maxBuySol, onChanged, onSend }: { a: Account; treasury?: boolean; bags: Bag[] | undefined; main: string | null; live: boolean; maxBuySol: string; onChanged: () => void; onSend: (mint: string, amount: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null);
  const [mint, setMint] = useState("");
  const [sol, setSol] = useState("0.05");
  const [secret, setSecret] = useState<string | null>(null);
  async function act(body: Record<string, unknown>, done: string) {
    if (busy) return null;
    setBusy(true);
    setNote(null);
    try {
      const r = await post<Result>({ wallet: a.pubkey, ...body });
      setNote({ text: said(r, done), bad: !r?.ok });
      if (r?.ok) onChanged();
      return r;
    } finally {
      setBusy(false);
    }
  }
  return (
    <article className="acc-card">
      <header>
        <strong>{a.name}</strong>
        <button type="button" className="acc-addr" title="Copy the address" onClick={() => void navigator.clipboard.writeText(a.pubkey).then(() => setNote({ text: "Address copied", bad: false }))}>
          {short(a.pubkey)}
        </button>
        <span className="acc-sol">{a.sol == null ? "—" : `${a.sol.toFixed(4)} SOL`}</span>
      </header>
      {bags == null ? (
        <p className="empty">Reading its coins…</p>
      ) : bags.length === 0 ? (
        <p className="empty">No coins.</p>
      ) : (
        <ul className="acc-bags">
          {bags.map((b) => (
            <li key={b.mint}>
              <a className="ca-link" href={coinUrl(b.mint, b.mint.endsWith("pump"))} target="_blank" rel="noreferrer" title={b.mint}>
                {coinLabel(b)}
              </a>
              <span className="meta">{amountText(b.ui)}</span>
              <button type="button" className="sell-half" disabled={busy} onClick={() => void act({ action: "sell", mint: b.mint, fraction: 0.5 }, "Sold 50%")}>{live ? "Sell 50%" : "Quote 50%"}</button>
              <button type="button" className="sell sm" disabled={busy} onClick={() => void act({ action: "sell", mint: b.mint, fraction: 1 }, "Sold")}>{live ? "Sell all" : "Quote all"}</button>
              <button type="button" className="sm" disabled={busy} title="Fill the transfer panel above" onClick={() => onSend(b.mint, b.ui)}>Send</button>
            </li>
          ))}
        </ul>
      )}
      <form className="acc-buy" onSubmit={(ev) => { ev.preventDefault(); void act({ action: "buy", mint: mint.trim(), sol }, "Bought").then((r) => r?.ok && setMint("")); }}>
        <input value={mint} onChange={(ev) => setMint(ev.target.value)} list="acc-main-coins" placeholder="Coin address to buy (Main's coins listed)" aria-label="Coin to buy" />
        <input value={sol} onChange={(ev) => setSol(ev.target.value)} inputMode="decimal" aria-label="SOL to spend" title={`SOL to spend, max ${maxBuySol}`} />
        <button type="submit" className="buy sm" disabled={busy || !mint.trim()}>{live ? "Buy" : "Quote"}</button>
      </form>
      {note ? <p className={note.bad ? "note bad" : "note"}>{note.text}</p> : null}
      {treasury ? null : <details className="acc-more">
        <summary>More</summary>
        <div className="acc-row">
          {main ? <button type="button" className="sm" disabled={busy || !a.sol} title="Close empty coin accounts and send all SOL to the treasury (WALLET_SECRET; Main until the first rotation)" onClick={() => { if (window.confirm(`Send all of ${a.name}'s SOL to the treasury?`)) void act({ action: "sweep" }, "Swept to treasury"); }}>{live ? "Sweep to treasury" : "Quote sweep"}</button> : null}
          <button type="button" className="sm" disabled={busy} onClick={() => { const n = window.prompt("New name", a.name); if (n) void act({ action: "rename", name: n }, "Renamed"); }}>Rename</button>
          <button type="button" className="sm" disabled={busy} title="Hide from this tab; the key stays saved" onClick={() => void act({ action: "archive", on: !a.archived }, a.archived ? "Restored" : "Archived")}>{a.archived ? "Unarchive" : "Archive"}</button>
          <button
            type="button"
            className="sm"
            disabled={busy}
            onClick={() => {
              const p = window.prompt("Type WALLETS_PASSPHRASE to show this wallet's secret key (to import into Phantom)");
              if (p) void post<Result>({ action: "export", wallet: a.pubkey, passphrase: p }).then((r) => (r?.ok && r.key ? setSecret(r.key) : setNote({ text: r?.error ?? "request failed", bad: true })));
            }}
          >
            Export key
          </button>
        </div>
      </details>}
      {secret ? (
        <div className="acc-secret">
          <p className="note bad">Secret key: anyone with it owns this wallet. Copy it, then hide it.</p>
          <code>{secret}</code>
          <div className="acc-row">
            <button type="button" className="sm" onClick={() => void navigator.clipboard.writeText(secret)}>Copy</button>
            <button type="button" className="sm" onClick={() => setSecret(null)}>Hide</button>
          </div>
        </div>
      ) : null}
    </article>
  );
}

/**
 * One picked extra wallet buys or sells a coin: on a desk position card (own picker and SOL box), or in the trade panel
 * (wallet and sol passed in, picked there). Its holding is read on pick and when `tick` moves (the desk bumps it after
 * any extra-wallet trade of this coin: now, 3 s and 10 s), never polled.
 */
export function WalletTrade({ mint, accounts, live, wallet: fixed, sol: fixedSol, tick, onTraded }: { mint: string; accounts: Account[]; live: boolean; wallet?: string; sol?: string; tick: number; onTraded: () => void }) {
  const [pickedHere, setWallet] = useState(accounts[0]?.pubkey ?? "");
  const [solHere, setSol] = useState("0.05");
  const wallet = fixed ?? pickedHere;
  const sol = fixedSol ?? solHere;
  // By wallet and coin, so a late reply for another pick never replaces this one's; a failed re-read leaves the last
  // figure. tradedAt: this row traded then and no read shows it yet (the RPC lags a send), so the figure is marked.
  const [reads, setReads] = useState<Record<string, { ui: string; tradedAt: number }>>({});
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null);
  const picked = accounts.some((a) => a.pubkey === wallet) ? wallet : (accounts[0]?.pubkey ?? "");
  const heldKey = `${picked}:${mint}`;
  const held = reads[heldKey]?.ui ?? null;
  const loadHeld = useCallback(() => {
    const at = Date.now();
    if (picked) void post<{ ok: boolean; bags?: Bag[] }>({ action: "bags", wallet: picked }).then((r) => {
      if (!r?.ok) return;
      const ui = r.bags?.find((b) => b.mint === mint)?.ui ?? "0";
      // Same figure in the last read after a trade (10 s): it is right, the trade never landed.
      setReads((m) => ({ ...m, [heldKey]: { ui, tradedAt: m[heldKey]?.ui === ui && at - m[heldKey].tradedAt < 9_000 ? m[heldKey].tradedAt : 0 } }));
    });
  }, [picked, mint, heldKey]);
  useEffect(loadHeld, [loadHeld, tick]);
  async function act(body: Record<string, unknown>, done: string) {
    if (busy || !picked) return;
    setBusy(true);
    setNote(null);
    try {
      const r = await post<Result>({ wallet: picked, mint, ...body });
      setNote({ text: said(r, done), bad: !r?.ok });
      if (live && r?.ok) {
        // `held` is the figure at the click: one that changed while the trade was out already shows it.
        setReads((m) => (m[heldKey] && m[heldKey].ui === held ? { ...m, [heldKey]: { ui: held, tradedAt: Date.now() } } : m));
        onTraded();
      } else loadHeld();
    } finally {
      setBusy(false);
    }
  }
  const none = !held || Number(held) === 0;
  // Fixed to one wallet (the desk's trade panel): the buttons name it, so a trade from the wrong wallet is hard to miss.
  const from = fixed ? ` from ${accounts.find((a) => a.pubkey === picked)?.name ?? "extra"}` : "";
  return (
    <div className="pos-wallets">
      <div className="acc-row">
        {fixed ? null : (
          <select value={picked} onChange={(ev) => setWallet(ev.target.value)} aria-label="Extra wallet">
            {accounts.map((a) => (
              <option key={a.pubkey} value={a.pubkey}>{walletLabel(a)}</option>
            ))}
          </select>
        )}
        <span className="meta">{held == null ? "…" : `holds ${Number(held) >= 1 ? Number(held).toLocaleString(undefined, { maximumFractionDigits: 0 }) : held}${reads[heldKey]?.tradedAt ? " (may be from before the last trade)" : ""}`}</span>
      </div>
      <div className="acc-row">
        {fixedSol == null ? <input value={sol} onChange={(ev) => setSol(ev.target.value)} inputMode="decimal" aria-label="SOL to spend from the extra wallet" style={{ width: "4.5em" }} /> : null}
        <button type="button" className="buy sm" disabled={busy || !sol} onClick={() => void act({ action: "buy", sol }, "Bought")}>{live ? "Buy" : "Quote"}{from}</button>
        <button type="button" className="sell-half" disabled={busy || none} onClick={() => void act({ action: "sell", fraction: 0.5 }, "Sold 50%")}>{live ? "Sell 50%" : "Quote 50%"}{from}</button>
        <button type="button" className="sell sm" disabled={busy || none} onClick={() => void act({ action: "sell", fraction: 1 }, "Sold")}>{live ? "Sell all" : "Quote all"}{from}</button>
      </div>
      {note ? <p className={note.bad ? "note bad" : "note"}>{note.text}</p> : null}
      {fixed ? null : <GroupTrade mint={mint} accounts={accounts} live={live} tick={tick} onTraded={onTraded} />}
    </div>
  );
}

type GroupRow = { wallet: string; sol?: string; tokens?: string; ok?: boolean; landed?: boolean; pending?: boolean; signature?: string; error?: string; note?: string; warning?: string };
type GroupReply = { ok: boolean; live?: boolean; pending?: boolean; error?: string; note?: string; rows?: GroupRow[] };

/**
 * Several extra wallets on one coin, folded away until opened. Buy: one Jito bundle, all wallets or none. Sell: each
 * wallet on its own. Holdings are read when it opens and when `tick` moves (as in WalletTrade), never polled.
 */
export function GroupTrade({ mint, accounts, live, sol: defaultSol = "0.05", tick, onTraded }: { mint: string; accounts: Account[]; live: boolean; sol?: string; tick: number; onTraded: () => void }) {
  const [open, setOpen] = useState(false);
  const [info, setInfo] = useState<{ held: Record<string, { ui: string; sol: number }>; tipSol: number; maxBuySol: string } | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [sols, setSols] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<{ text: string; bad: boolean; rows: GroupRow[]; sold: boolean } | null>(null);
  const load = useCallback(
    () =>
      void post<{ ok: boolean; rows?: { wallet: string; ui: string; sol: number }[]; tipSol?: number; maxBuySol?: string }>({ action: "holders", mint }).then(
        (r) => r?.ok && setInfo({ held: Object.fromEntries((r.rows ?? []).map((h) => [h.wallet, { ui: h.ui, sol: h.sol }])), tipSol: r.tipSol ?? 0, maxBuySol: r.maxBuySol ?? "" }),
      ),
    [mint],
  );
  useEffect(() => {
    if (open) load();
  }, [open, load, tick]);
  if (accounts.length < 2) return null;
  const chosen = accounts.filter((a) => picked.includes(a.pubkey));
  const solOf = (w: string) => sols[w] ?? defaultSol;
  const total = chosen.reduce((n, a) => n + (Number(solOf(a.pubkey)) || 0), 0);
  const over = info != null && overCap(chosen.map((a) => solOf(a.pubkey)), info.maxBuySol);
  const names = (list: Account[]) => list.map((a) => a.name).join(", ");
  async function act(body: Record<string, unknown>, ask: string, sold: boolean) {
    if (busy || (live && !window.confirm(ask))) return;
    setBusy(true);
    setRes(null);
    try {
      const r = await post<GroupReply>({ mint, ...body });
      const text = !r ? `No answer from the desk: check the wallets before ${sold ? "selling" : "buying"} again` : (r.error ?? r.note ?? (r.ok ? "Done" : "Failed"));
      setRes({ text, bad: !r?.ok || Boolean(r.pending), rows: r?.rows ?? [], sold });
      if (live) onTraded();
      else load();
    } finally {
      setBusy(false);
    }
  }
  // Said before any further group sell: the last one may have been refused for some wallets only, and a second click
  // would sell another share from the rest.
  const soldLast = res?.sold && live ? chosen.filter((a) => res.rows.some((r) => r.wallet === a.pubkey && r.ok)) : [];
  const again = soldLast.length ? ` Already sold or still pending from the last group sell: ${names(soldLast)}. Cancel and untick them to leave them out.` : "";
  // Every ticked wallet goes, also one shown with 0: a buy may have landed since that read, and the server says who holds none.
  const sell = (fraction: number) =>
    void act(
      { action: "sellGroup", fraction, wallets: chosen.map((a) => ({ wallet: a.pubkey })) },
      `Sell ${fraction === 1 ? "ALL" : "50%"} of ${short(mint)} from ${chosen.length} wallet${chosen.length > 1 ? "s" : ""} (${names(chosen)})? Each sells on its own.${again}`,
      true,
    );
  const rowText = (r: GroupRow) => {
    const state = r.error ?? (r.pending ? "pending" : res?.sold ? (r.ok ? (r.signature ? "sold" : (r.note ?? "quote only")) : "failed") : r.landed ? "bought" : r.signature ? "not seen on chain" : "quote only");
    return `${state}${r.signature ? ` · ${short(r.signature)}` : ""}${r.warning ? ` · ${r.warning}` : ""}`;
  };
  return (
    <details className="acc-more" open={open} onToggle={(ev) => setOpen(ev.currentTarget.open)}>
      <summary>Several wallets</summary>
      {open ? (
        <div className="group-trade">
          {accounts.map((a) => {
            const on = picked.includes(a.pubkey);
            const h = info?.held[a.pubkey];
            return (
              <div key={a.pubkey} className="group-row">
                <label>
                  <input type="checkbox" checked={on} disabled={busy || (!on && chosen.length >= GROUP_MAX)} onChange={(ev) => setPicked(ev.target.checked ? [...picked, a.pubkey] : picked.filter((w) => w !== a.pubkey))} />
                  <span>{a.name}</span>
                </label>
                <span className="meta">{h ? `${h.sol.toFixed(3)} SOL · holds ${Number(h.ui) ? amountText(h.ui) : "0"}` : "…"}</span>
                {on ? <input value={solOf(a.pubkey)} disabled={busy} onChange={(ev) => setSols({ ...sols, [a.pubkey]: ev.target.value })} inputMode="decimal" aria-label={`SOL to spend from ${a.name}`} /> : null}
              </div>
            );
          })}
          <p className={over ? "note bad" : "meta"}>
            {over ? `Total ${total.toFixed(3)} SOL is above MAX_BUY_SOL (${info?.maxBuySol})` : `Buy total ${total.toFixed(3)} SOL${info ? ` + ${info.tipSol} Jito tip` : ""}: one bundle, all or none. Sells go one by one.`}
          </p>
          <div className="acc-row">
            <button
              type="button"
              className="buy sm"
              disabled={busy || chosen.length < 2 || over || chosen.some((a) => !(Number(solOf(a.pubkey)) > 0))}
              title="2 to 5 wallets, in one Jito bundle"
              onClick={() => void act({ action: "buyGroup", wallets: chosen.map((a) => ({ wallet: a.pubkey, sol: solOf(a.pubkey) })) }, `Buy ${short(mint)} from ${chosen.length} wallets (${names(chosen)}) for ${total.toFixed(3)} SOL in total? All of them buy or none do.`, false)}
            >
              {busy ? "Working…" : `${live ? "Buy" : "Quote"} from ${chosen.length}`}
            </button>
            <button type="button" className="sell-half" disabled={busy || !chosen.length} onClick={() => sell(0.5)}>{live ? "Sell 50%" : "Quote 50%"} from {chosen.length}</button>
            <button type="button" className="sell sm" disabled={busy || !chosen.length} onClick={() => sell(1)}>{live ? "Sell all" : "Quote all"} from {chosen.length}</button>
          </div>
          {res ? (
            <div role="status">
              <p className={res.bad ? "note bad" : "note"}>{res.text}</p>
              {res.rows.map((r) => (
                <p key={r.wallet} className="meta">{accounts.find((a) => a.pubkey === r.wallet)?.name ?? short(r.wallet)}: {rowText(r)}</p>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </details>
  );
}

/**
 * Take profit / stop loss on an extra wallet's coin (lib/wallet-orders.ts): the server sells it all when the live cap
 * crosses either line, measured from the entry at Set. A blank box turns that side off.
 */
export function OrderBox({ wallet, mint, order, live, onChanged }: { wallet: string; mint: string; order?: WalletOrder; live: boolean; onChanged: () => void }) {
  const [tp, setTp] = useState(order?.tpPct != null ? String(order.tpPct) : "100");
  const [sl, setSl] = useState(order?.slPct != null ? String(order.slPct) : "50");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null);
  async function act(body: Record<string, unknown>, done: string) {
    if (busy) return;
    setBusy(true);
    setNote(null);
    try {
      const r = await post<Result>({ wallet, mint, ...body });
      setNote({ text: said(r, done), bad: !r?.ok });
      if (r?.ok) onChanged();
    } finally {
      setBusy(false);
    }
  }
  const on = order ? [order.tpPct != null ? `TP +${order.tpPct}%` : "", order.slPct != null ? `SL −${order.slPct}%` : ""].filter(Boolean).join(" · ") : "";
  return (
    <div className="pos-wallets">
      <div className="acc-row">
        <label className="meta">TP +<input value={tp} onChange={(ev) => setTp(ev.target.value)} inputMode="decimal" aria-label="Take profit %, blank for none" style={{ width: "3.5em" }} />%</label>
        <label className="meta">SL −<input value={sl} onChange={(ev) => setSl(ev.target.value)} inputMode="decimal" aria-label="Stop loss %, blank for none" style={{ width: "3.5em" }} />%</label>
        <button type="button" className="sm" disabled={busy || (!tp && !sl)} title="Sell all from this wallet when the live cap crosses either line, from the entry now" onClick={() => void act({ action: "setOrder", tpPct: tp, slPct: sl }, "Set")}>{order ? "Update" : "Set"}</button>
        {order ? <button type="button" className="sm" disabled={busy} onClick={() => void act({ action: "clearOrder" }, "Cleared")}>Clear</button> : null}
      </div>
      <p className={note?.bad ? "note bad" : "note"}>{note ? note.text : on ? `${on} armed${live ? "" : " (quote mode: nothing sells)"}` : "No take profit or stop loss"}</p>
    </div>
  );
}

/** One line: the wallet copies buy from (the bot wallet, rotated daily) and the treasury that funds it. */
export function CopyFunding() {
  const [w, setW] = useState<{ main: string | null; mainName?: string | null; mainSince?: number | null; mainSol: number | null; treasury: string | null; treasurySol: number | null } | null>(null);
  useEffect(() => {
    const load = () => void post<NonNullable<typeof w> & { ok: boolean }>({ action: "funding" }).then((r) => r?.ok && setW(r));
    load();
    const t = setInterval(() => !document.hidden && load(), 60_000);
    return () => clearInterval(t);
  }, []);
  if (!w?.main) return null;
  const sol = (n: number | null) => (n == null ? "" : ` · ${n.toFixed(3)} SOL`);
  const since = w.mainSince ? ` · since ${new Date(w.mainSince).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}` : "";
  const same = w.treasury === w.main;
  return (
    <p className="meta copy-funding">
      Copies buy from <b>{w.mainName ?? "Main"}</b> <span title={w.main}>{short(w.main)}</span>
      {sol(w.mainSol)}
      {since}
      {w.treasury ? (same ? " · this is the treasury too (no rotation yet)" : <> · funded by treasury <span title={w.treasury}>{short(w.treasury)}</span>{sol(w.treasurySol)}</>) : null}
    </p>
  );
}
