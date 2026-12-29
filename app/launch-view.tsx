"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { coinUrl } from "@/lib/format";
import { BUYER_RENT_SOL, LAUNCH_RENT_SOL } from "@/lib/launch-meta";
import { age } from "./desk-format";
import type { Account } from "./accounts-view";

/** Launch tab: a pump.fun coin and its dev buy in one Jito bundle (app/api/launch, lib/launch.ts). */

type Holding = { wallet: string; sol: string; tokens: string; supplyPct: number };
type Row = {
  at: number;
  name: string;
  symbol: string;
  mint: string;
  wallet: string;
  pending?: boolean;
  bundlePct?: number;
  split?: { address: string; bps: number }[];
  capSol: number | null;
  graduated: boolean;
  progress?: number | null;
  shared: boolean;
  /** Creator fees waiting for the launching wallet (all its coins), lamports. Null or unset: unread. */
  feesLamports?: string | null;
  held: { wallet: string; tokens: string }[];
  pool?: string;
  keptPct?: number;
  /** Pool launches: LP tokens the launching wallet still holds, and SOL left in the pool (lamports). */
  lp?: string;
  poolLamports?: string;
};
type Result = { ok: boolean; pool?: string; keptPct?: number; rows?: Row[]; main?: string; names?: Record<string, string>; signature?: string; live?: boolean; error?: string; note?: string; uri?: string; mint?: string; signatures?: string[]; pending?: boolean; supplyPct?: number; holdings?: Holding[]; bundlePct?: number; sizes?: number[] };
/** Jito's 5 txs per bundle: the create, [the fee split], [the dev buy], then bundle buys in what is left. */
const JITO_MAX_TXS = 5;

async function send(body: Record<string, unknown>): Promise<Result> {
  const r = await fetch("/api/launch", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
  if (!r) return { ok: false, error: "request failed: the desk did not answer" };
  return r.ok ? ((await r.json()) as Result) : { ok: false, error: `request failed: HTTP ${r.status}` };
}

/** The file's bytes as base64 (no data: prefix), for the JSON upload. */
const base64 = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });

const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
/** SOL sums without float noise (0.01 + 0.02 shows 0.03). */
const sol = (n: number) => String(+n.toFixed(4));
const BLANK = { name: "", symbol: "", description: "", twitter: "", telegram: "", website: "", uri: "", devBuySol: "0.01" };

export function LaunchView({ accounts, mainSol, live, maxBuySol }: { accounts: Account[]; mainSol: number | null; live: boolean; maxBuySol: string }) {
  const [f, setF] = useState(BLANK);
  const [image, setImage] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [holderReward, setHolderReward] = useState(false);
  // "curve": a pump.fun coin on its bonding curve; "pool": straight into a PumpSwap pool we seed.
  const [mode, setMode] = useState<"curve" | "pool">("curve");
  const [pool, setPool] = useState({ sol: "0.5", pct: "100" });
  const [wallet, setWallet] = useState("main");
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<Result | null>(null);
  // Which request a launch is waiting on, for the step list; null when idle.
  const [step, setStep] = useState<"upload" | "send" | null>(null);
  // Whether this launch uploads first, fixed at the start so the upload step stays listed (as done) after it.
  const [uploads, setUploads] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const [drag, setDrag] = useState(false);
  const [copied, setCopied] = useState(false);
  const [buyers, setBuyers] = useState<{ wallet: string; sol: string }[]>([]);
  // Fee split rows: a wallet key ("main", an extra wallet) or "custom" with a pasted address, and a % share.
  const [split, setSplit] = useState<{ who: string; address: string; pct: string }[]>([]);
  useEffect(() => {
    if (!image) return setPreview(null);
    const url = URL.createObjectURL(image);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [image]);
  const set = (k: keyof typeof f) => (ev: { target: { value: string } }) => setF((prev) => ({ ...prev, [k]: ev.target.value }));
  const wallets = [{ key: "main", name: "Main (bot)", sol: mainSol }, ...accounts.filter((a) => !a.archived).map((a) => ({ key: a.pubkey, name: a.name, sol: a.sol }))];
  const nameOf = (key: string) => wallets.find((w) => w.key === key)?.name ?? short(key);
  // A bundle buyer is any of our wallets but the launcher (it buys through the dev buy) and the ones already picked.
  const free = (mine: string) => wallets.filter((w) => w.key !== wallet && (w.key === mine || !buyers.some((b) => b.wallet === w.key)));
  const picked = buyers.filter((b) => b.wallet !== wallet);
  const isPool = mode === "pool";
  const splitOn = !isPool && !holderReward && split.length > 0;
  const splitTotal = split.reduce((n, x) => n + (Number(x.pct) || 0), 0);
  const maxBuyers = isPool ? JITO_MAX_TXS - 2 : JITO_MAX_TXS - 1 - (splitOn ? 1 : 0) - (Number(f.devBuySol) > 0 ? 1 : 0);
  // A pool's starting cap: its SOL buys its share of supply, so the whole supply is worth SOL / share.
  const startCap = Number(pool.sol) > 0 && Number(pool.pct) > 0 ? Number(pool.sol) / (Number(pool.pct) / 100) : null;
  const splitBody = split.map((x) => ({ address: x.who === "custom" ? x.address.trim() : x.who, bps: Math.round((Number(x.pct) || 0) * 100) }));
  // Only the buys that fit in the bundle are sent, so only they count in the sums.
  const fitting = picked.slice(0, Math.max(0, maxBuyers));
  const buysSol = fitting.reduce((n, b) => n + (Number(b.sol) || 0), 0);
  const bundleSol = buysSol + (isPool ? 0 : Number(f.devBuySol) || 0);
  // Txs the bundle will carry: what maxBuyers left room for, plus the buys that fit.
  const txs = JITO_MAX_TXS - Math.max(0, maxBuyers) + fitting.length;
  const launcher = wallets.find((w) => w.key === wallet);
  const launcherSol = isPool ? Number(pool.sol) || 0 : Number(f.devBuySol) || 0;
  const totalSol = bundleSol + (isPool ? launcherSol : 0);
  // The server's own allowances (lib/launch.ts checks the same before sending). It also adds the Jito tip to the last
  // tx's payer and, for a pool, the mint rent: neither is known here, so a near miss can still be refused there.
  const launcherShort = launcher?.sol != null && launcherSol + LAUNCH_RENT_SOL > launcher.sol;
  const buyerShort = fitting.find((b) => {
    const w = wallets.find((x) => x.key === b.wallet);
    return w?.sol != null && (Number(b.sol) || 0) + BUYER_RENT_SOL > w.sol;
  });
  const socials = [["X", f.twitter], ["Telegram", f.telegram], ["Web", f.website]].filter(([, url]) => url!.trim());
  // Why Launch is grey, said under the button instead of leaving a dead control.
  const blocker = !f.name.trim()
    ? "Add a name"
    : !f.symbol.trim()
      ? "Add a ticker"
      : !(f.uri.trim() || image)
        ? "Add an image or a metadata uri"
        : !f.uri.trim() && image && image.size > 1_000_000
          ? "Image must be under 1 MB"
          : splitOn && Math.abs(splitTotal - 100) > 1e-9
            ? `Fee split must total 100% (now ${splitTotal}%)`
            : null;
  const devChips = [0.01, 0.05, 0.1, 0.5, 1, 2].filter((v) => !(Number(maxBuySol) < v));

  // A cancelled picker or a drop with no file keeps what is already picked.
  function pickImage(file: File | null | undefined) {
    if (!file || !file.type.startsWith("image/")) return;
    setImage(file);
    setF((prev) => ({ ...prev, uri: "" }));
  }

  function reset() {
    setF(BLANK);
    setImage(null);
    setRes(null);
    setBuyers([]);
    setSplit([]);
    setCopied(false);
    if (fileInput.current) fileInput.current.value = "";
  }

  async function launch() {
    if (busy) return;
    const what = isPool ? `into a PumpSwap pool with ${pool.sol} SOL and ${pool.pct}% of supply` : `with a ${f.devBuySol || 0} SOL dev buy`;
    if (live && !window.confirm(`Launch ${f.symbol} from ${nameOf(wallet)} ${what}${fitting.length ? ` and ${fitting.length} bundle buys (${sol(buysSol)} SOL in buys)` : ""}? This sends real transactions.`)) return;
    setBusy(true);
    setRes(null);
    setCopied(false);
    setUploads(!f.uri.trim() && image != null);
    try {
      let uri = f.uri.trim();
      // A picked image is uploaded first, once: its uri goes into the box, so a retry reuses it.
      if (!uri && image) {
        if (image.size > 1_000_000) return setRes({ ok: false, error: "image must be under 1 MB" });
        const { name, symbol, description, twitter, telegram, website } = f;
        setStep("upload");
        const up = await send({ action: "upload", image: await base64(image), imageType: image.type, name: name.trim(), symbol: symbol.trim(), description, twitter, telegram, website });
        if (!up.ok || !up.uri) return setRes(up);
        uri = up.uri;
        setF((prev) => ({ ...prev, uri }));
      }
      setStep("send");
      const done = await send({
        action: "launch",
        mode: isPool ? "pool" : "curve",
        wallet,
        name: f.name.trim(),
        symbol: f.symbol.trim(),
        uri,
        devBuySol: f.devBuySol,
        holderReward,
        poolSol: pool.sol,
        poolPct: Number(pool.pct),
        buyers: fitting,
        split: splitOn ? splitBody : [],
      });
      setRes(done);
    } finally {
      setBusy(false);
      setStep(null);
    }
  }

  const ticker = f.symbol.trim() || "TICKER";
  return (
    <section className="panel accounts">
      <header className="acc-head">
        <h2>Launch</h2>
        <span className="meta">Create, dev buy and bundle buys land in one Jito bundle: same slot, or nothing lands.</span>
      </header>
      <form className="launch-grid" onSubmit={(ev) => { ev.preventDefault(); void launch(); }}>
        <div className="launch-main">
          <section className="launch-sec">
            <h3>Coin</h3>
            <div className="launch-coin">
              <label
                className={`launch-drop${drag ? " on" : ""}${preview ? " has" : ""}`}
                onDragOver={(ev) => { ev.preventDefault(); setDrag(true); }}
                onDragLeave={() => setDrag(false)}
                onDrop={(ev) => { ev.preventDefault(); setDrag(false); pickImage(ev.dataTransfer.files[0]); }}
              >
                {preview ? <img src={preview} alt="Coin image preview" /> : <span><b>Drop image</b><br />or click · png, jpg, gif, webp · 1 MB</span>}
                <input ref={fileInput} type="file" accept="image/png,image/jpeg,image/gif,image/webp" onChange={(ev) => pickImage(ev.target.files?.[0])} />
              </label>
              <div className="launch-fields">
                <label className="launch-field">
                  <span>Name <em>{f.name.length}/32</em></span>
                  <input value={f.name} onChange={set("name")} placeholder="Moon Cat" maxLength={32} />
                </label>
                <label className="launch-field">
                  <span>Ticker <em>{f.symbol.length}/10</em></span>
                  <input value={f.symbol} onChange={set("symbol")} placeholder="MCAT" maxLength={10} />
                </label>
              </div>
            </div>
            <label className="launch-field">
              <span>Description</span>
              <textarea value={f.description} onChange={set("description")} placeholder="What is this coin about?" rows={3} />
            </label>
            <details className="launch-more">
              <summary>Socials{socials.length ? ` · ${socials.length} set` : " · optional"}</summary>
              <div className="acc-new">
                <input value={f.twitter} onChange={set("twitter")} placeholder="X link" aria-label="X link" />
                <input value={f.telegram} onChange={set("telegram")} placeholder="Telegram" aria-label="Telegram link" />
                <input value={f.website} onChange={set("website")} placeholder="Website" aria-label="Website" />
              </div>
            </details>
            <details className="launch-more">
              <summary>Use a metadata uri I already have{f.uri ? " · set" : ""}</summary>
              <input value={f.uri} onChange={set("uri")} placeholder="https://…" aria-label="Metadata uri" />
            </details>
          </section>

          <section className="launch-sec">
            <h3>Launch</h3>
            <div className="tabs" role="tablist" aria-label="Launch type">
              <button type="button" role="tab" aria-selected={!isPool} className={isPool ? "" : "on"} onClick={() => setMode("curve")}>pump.fun curve</button>
              <button type="button" role="tab" aria-selected={isPool} className={isPool ? "on" : ""} onClick={() => setMode("pool")}>PumpSwap pool</button>
            </div>
            <p className="meta">
              {isPool ? "Straight into a pool we seed: no curve, no creator fee. You keep the LP tokens." : "A bonding curve coin. The launching wallet is creator, payer and dev buyer."}
            </p>
            <label className="launch-field">
              <span>Launch from</span>
              <select value={wallet} onChange={(ev) => setWallet(ev.target.value)}>
                {wallets.map((w) => (
                  <option key={w.key} value={w.key}>{w.name} {w.sol == null ? "" : `· ${w.sol.toFixed(3)} SOL`}</option>
                ))}
              </select>
            </label>
            {isPool ? (
              <>
                <div className="launch-fields">
                  <label className="launch-field">
                    <span>SOL into pool</span>
                    <input value={pool.sol} onChange={(ev) => setPool({ ...pool, sol: ev.target.value })} inputMode="decimal" />
                  </label>
                  <label className="launch-field">
                    <span>% of supply into pool</span>
                    <input value={pool.pct} onChange={(ev) => setPool({ ...pool, pct: ev.target.value })} inputMode="decimal" />
                  </label>
                </div>
                {startCap == null ? null : <p className="meta">Starts at <b>{startCap.toFixed(2)} SOL</b> cap.</p>}
                <details className="launch-more">
                  <summary>How a pool launch works</summary>
                  <p className="meta">
                    A Token-2022 coin with its metadata frozen and mint authority revoked, the whole supply minted to the launching wallet, then the pool seeded from it. The launching wallet keeps the LP tokens and any supply not put in the pool: burn the LP on the Launched tab to lock the liquidity.
                  </p>
                </details>
              </>
            ) : (
              <>
                <label className="launch-field">
                  <span>Dev buy <em>0 = create only · max {maxBuySol}</em></span>
                  <div className="launch-sol">
                    <input value={f.devBuySol} onChange={set("devBuySol")} inputMode="decimal" />
                    <b>SOL</b>
                  </div>
                </label>
                <div className="launch-chips">
                  {devChips.map((v) => (
                    <button type="button" key={v} className={Number(f.devBuySol) === v ? "on" : ""} onClick={() => setF((prev) => ({ ...prev, devBuySol: String(v) }))}>{v} SOL</button>
                  ))}
                </div>
                <div className="launch-field">
                  <span>Creator fees</span>
                  <div className="tabs" role="tablist" aria-label="Creator fees go to">
                    <button type="button" role="tab" aria-selected={!holderReward} className={holderReward ? "" : "on"} onClick={() => setHolderReward(false)}>To me</button>
                    <button type="button" role="tab" aria-selected={holderReward} className={holderReward ? "on" : ""} onClick={() => setHolderReward(true)}>To holders (permanent)</button>
                  </div>
                </div>
              </>
            )}
          </section>

          {isPool || holderReward ? null : (
            <details className="launch-sec launch-fold">
              <summary>
                <h3>Fee split</h3>
                <span className="meta">{split.length ? `${split.length} share${split.length > 1 ? "s" : ""} · ${splitTotal}%` : "all to the launching wallet"}</span>
              </summary>
              <p className="meta">Who gets the creator fees, set at launch in the bundle.</p>
              {split.length ? (
                <div className={`launch-bar${Math.abs(splitTotal - 100) > 1e-9 ? " bad" : ""}`} title={`${splitTotal}% of 100%`}>
                  <span style={{ width: `${Math.min(100, splitTotal)}%` }} />
                </div>
              ) : null}
              {split.map((x, i) => (
                <div className="acc-new" key={i}>
                  <select value={x.who} onChange={(ev) => setSplit(split.map((y) => (y === x ? { ...y, who: ev.target.value } : y)))} aria-label={`Fee share ${i + 1} wallet`}>
                    {wallets.map((w) => (
                      <option key={w.key} value={w.key}>{w.name}</option>
                    ))}
                    <option value="custom">Another address…</option>
                  </select>
                  {x.who === "custom" ? <input value={x.address} onChange={(ev) => setSplit(split.map((y) => (y === x ? { ...y, address: ev.target.value } : y)))} placeholder="Address" aria-label={`Fee share ${i + 1} address`} /> : null}
                  <input value={x.pct} onChange={(ev) => setSplit(split.map((y) => (y === x ? { ...y, pct: ev.target.value } : y)))} inputMode="decimal" aria-label={`Fee share ${i + 1} percent`} style={{ flex: "0 1 70px" }} />
                  <span className="meta">%</span>
                  <button type="button" className="sm" onClick={() => setSplit(split.filter((y) => y !== x))}>Remove</button>
                </div>
              ))}
              {split.length < 10 ? (
                <button type="button" className="sm launch-add" onClick={() => setSplit([...split, { who: split.length ? "custom" : wallet, address: "", pct: split.length ? "" : "100" }])}>+ Add fee share</button>
              ) : null}
            </details>
          )}

          <details className="launch-sec launch-fold">
            <summary>
              <h3>Bundle buys</h3>
              <span className="meta">{picked.length ? `${picked.length} buy${picked.length > 1 ? "s" : ""}` : "none"} · {txs}/{JITO_MAX_TXS} txs</span>
            </summary>
            <p className="meta">Our wallets buying right after {isPool ? "the pool opens" : "the dev buy"}, same slot.</p>
            {picked.map((b, i) => (
              <div className="acc-new" key={i}>
                <select value={b.wallet} onChange={(ev) => setBuyers(buyers.map((x) => (x === b ? { ...x, wallet: ev.target.value } : x)))} aria-label={`Bundle buyer ${i + 1}`}>
                  {free(b.wallet).map((w) => (
                    <option key={w.key} value={w.key}>{w.name} {w.sol == null ? "" : `${w.sol.toFixed(3)} SOL`}</option>
                  ))}
                </select>
                <input value={b.sol} onChange={(ev) => setBuyers(buyers.map((x) => (x === b ? { ...x, sol: ev.target.value } : x)))} inputMode="decimal" aria-label={`Bundle buyer ${i + 1} SOL`} style={{ flex: "0 1 90px" }} />
                <span className="meta">SOL</span>
                <button type="button" className="sm" onClick={() => setBuyers(buyers.filter((x) => x !== b))}>Remove</button>
              </div>
            ))}
            {picked.length < maxBuyers && free("").length ? (
              <button type="button" className="sm launch-add" onClick={() => setBuyers([...picked, { wallet: free("")[0]!.key, sol: "0.01" }])}>+ Add bundle buy</button>
            ) : null}
          </details>
        </div>

        <aside className="launch-aside">
          <div className="launch-preview">
            <div className="launch-avatar">{preview ? <img src={preview} alt="" /> : <span>{ticker.slice(0, 1)}</span>}</div>
            <div className="launch-preview-text">
              <strong>${ticker}</strong>
              <span>{f.name.trim() || "Coin name"}</span>
              {f.description.trim() ? <p>{f.description}</p> : <p className="meta">No description</p>}
              {socials.length ? (
                <div className="launch-socials">
                  {socials.map(([label]) => <span key={label} className="auto-chip off">{label}</span>)}
                </div>
              ) : null}
            </div>
          </div>

          {busy ? (
            <ol className="launch-steps">
              {uploads ? <li className={step === "upload" ? "on" : "done"}>Uploading image and metadata</li> : null}
              <li className={step === "send" ? "on" : ""}>{live ? "Sending the bundle" : "Building the quote"}</li>
            </ol>
          ) : res ? (
            <div className={`launch-result ${res.ok ? "ok" : "bad"}`}>
              <strong>{res.ok ? (live && res.mint ? `$${f.symbol} launched` : "Quote ready") : "Launch failed"}</strong>
              <p>{res.ok ? res.note : res.error}</p>
              {res.mint ? (
                <div className="launch-ca">
                  <a className="ca-link" href={coinUrl(res.mint, res.mint.endsWith("pump"))} target="_blank" rel="noreferrer" title={res.mint}>{short(res.mint)}</a>
                  <button type="button" className="sm" onClick={() => void navigator.clipboard.writeText(res.mint!).then(() => setCopied(true))}>{copied ? "Copied" : "Copy CA"}</button>
                </div>
              ) : null}
              {res.supplyPct || res.pool || res.keptPct || res.sizes ? (
                <div className="launch-pads">
                  {res.supplyPct ? <span className="pad"><em>Dev buy</em><b>{res.supplyPct.toFixed(2)}%</b></span> : null}
                  {res.pool ? <span className="pad"><em>Pool</em><b>{short(res.pool)}</b></span> : null}
                  {res.keptPct ? <span className="pad"><em>Kept</em><b>{res.keptPct.toFixed(2)}%</b></span> : null}
                  {res.sizes ? <span className="pad"><em>Tx bytes</em><b>{res.sizes.join(" + ")}</b></span> : null}
                </div>
              ) : null}
              {res.holdings && res.holdings.length > (res.pool ? 0 : 1) ? (
                <ul className="acc-bags">
                  {res.holdings.map((h) => (
                    <li key={h.wallet} className="launch-holding">
                      <span>{nameOf(h.wallet)}</span>
                      <span className="meta">{h.sol} SOL</span>
                      <span className="meta">{h.supplyPct.toFixed(2)}%</span>
                    </li>
                  ))}
                  <li className="launch-holding">
                    <strong>Bundle</strong>
                    <span className="meta">{sol(bundleSol)} SOL</span>
                    <strong>{res.bundlePct?.toFixed(2)}%</strong>
                  </li>
                </ul>
              ) : null}
              {res.signatures?.length ? (
                <p>
                  {res.signatures.map((s, i) => (
                    <a key={s} className="ca-link" href={`https://solscan.io/tx/${s}`} target="_blank" rel="noreferrer" style={{ marginRight: 10 }}>{i === 0 ? "create" : `buy ${i}`} {short(s)}</a>
                  ))}
                </p>
              ) : null}
              {res.ok && live && res.mint ? <button type="button" className="sm" onClick={reset}>Launch another</button> : null}
            </div>
          ) : null}

          <div className="launch-pads">
            <span className="pad wide"><em>From</em><b>{launcher?.name ?? short(wallet)}{launcher?.sol == null ? "" : ` · ${launcher.sol.toFixed(3)} SOL`}</b></span>
            <span className={`pad${launcherShort ? " down" : ""}`}><em>{isPool ? "Pool" : "Dev buy"}</em><b>{sol(launcherSol)} SOL</b></span>
            <span className={`pad${buyerShort ? " down" : ""}`}><em>Bundle</em><b>{fitting.length ? `${fitting.length} · ${sol(buysSol)} SOL` : "—"}</b></span>
            <span className={`pad${picked.length > maxBuyers ? " down" : ""}`}><em>Jito txs</em><b>{txs} / {JITO_MAX_TXS}</b></span>
            <span className="pad"><em>Total</em><b>{sol(totalSol)} SOL</b></span>
          </div>
          {launcherShort ? <p className="note bad">{launcher?.name} may be short: {sol(launcherSol)} SOL plus about {LAUNCH_RENT_SOL} SOL rent and fees.</p> : null}
          {buyerShort ? <p className="note bad">{nameOf(buyerShort.wallet)} may be short for a {buyerShort.sol} SOL buy plus rent and fees.</p> : null}
          {picked.length > fitting.length ? <p className="note bad">{picked.length - fitting.length} bundle buy{picked.length - fitting.length > 1 ? "s" : ""} will not fit (Jito: {JITO_MAX_TXS} txs) and will not be sent.</p> : null}
          <button type="submit" className="buy launch-go" disabled={busy || blocker != null}>
            {busy ? (live ? "Launching…" : "Quoting…") : live ? `Launch $${ticker}` : "Quote"}
          </button>
          <p className="meta launch-why">{blocker ?? (live ? "Sends real transactions, plus the Jito tip and fees." : "Paper mode: quote only, nothing is sent.")}</p>
        </aside>
      </form>
    </section>
  );
}

/**
 * What the chain shows about a pool launch's liquidity. A 0 LP balance is either a burn or the LP moved away, and a
 * withdraw also burns LP, so an empty pool says "withdrawn" rather than "burned".
 */
/** " · 0.0123 SOL waiting" for a curve launch's creator fees; the vault is per wallet, so say when it covers more coins. */
function feesText(row: Row, rows: Row[]): string {
  if (row.feesLamports == null) return "";
  const n = Number(row.feesLamports) / 1e9;
  if (!(n > 0)) return " · nothing waiting";
  const more = rows.filter((r) => r.wallet === row.wallet && !r.pool && !r.shared).length > 1;
  return ` · ${sol(n)} SOL waiting${more ? " (all this wallet's coins)" : ""}`;
}

function lpStatus(row: Row): string {
  if (row.lp == null) return "pool not seen";
  if (row.lp !== "0") return "LP held";
  return Number(row.poolLamports ?? 0) < 1_000_000 ? "liquidity withdrawn" : "LP burned or moved";
}

const kindOf = (row: Row) => (row.pool ? "pool" : "curve");

const tokensText = (raw: string) => (Number(raw) / 1e6).toLocaleString(undefined, { maximumFractionDigits: 0 });

/** Launched tab: every logged launch, newest first, the coin's state now, our wallets' bags of it, and its fee claim. */
export function LaunchedView({ live }: { live: boolean }) {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Every wallet's name by address (Main and all extra wallets, archived too), from the history read.
  const [names, setNames] = useState<Record<string, string>>({});
  const [main, setMain] = useState<string | null>(null);
  const [claim, setClaim] = useState<{ mint: string; text: string; bad: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState<"all" | "curve" | "pool">("all");
  // Card ages move without a reload.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  const shown = (rows ?? []).filter((row) => filter === "all" || kindOf(row) === filter);
  // Latest read wins: a slow earlier read must not overwrite a newer one.
  const seq = useRef(0);
  const onReload = useCallback(() => {
    const mine = ++seq.current;
    void send({ action: "history" }).then((r) => {
      if (mine !== seq.current) return;
      setError(r.ok ? null : (r.error ?? "history read failed"));
      if (!r.ok) return;
      setRows(r.rows ?? []);
      setNames(r.names ?? {});
      setMain(r.main ?? null);
    });
  }, []);
  useEffect(onReload, [onReload]);
  const nameOf = (key: string) => names[key] ?? short(key);
  async function onBurn(row: Row) {
    if (busy || !row.pool || !window.confirm(`Burn ${row.symbol}'s LP tokens? The pool's SOL and tokens are then locked in it for good: no one, you included, can take the liquidity out.`)) return;
    setBusy(true);
    setClaim({ mint: row.mint, text: "burning LP…", bad: false });
    try {
      const r = await send({ action: "burnLp", pool: row.pool, wallet: row.wallet !== main && names[row.wallet] ? row.wallet : "main" });
      setClaim({ mint: row.mint, text: r.ok ? `${r.note}${r.signature ? ` · ${short(r.signature)}` : ""}` : (r.error ?? "failed"), bad: !r.ok });
      if (r.ok) onReload();
    } finally {
      setBusy(false);
    }
  }
  async function onClaim(row: Row) {
    if (busy) return;
    setBusy(true);
    setClaim({ mint: row.mint, text: "claiming…", bad: false });
    try {
      // Signed by the extra wallet that launched it; Main for its own launches and for a launcher no longer saved
      // (a split's payout is permissionless, so Main can still pay it).
      const r = await send({ action: "claim", mint: row.mint, wallet: row.wallet !== main && names[row.wallet] ? row.wallet : "main" });
      setClaim({ mint: row.mint, text: r.ok ? `${r.note}${r.signature ? ` · ${short(r.signature)}` : ""}` : (r.error ?? "failed"), bad: !r.ok });
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="panel accounts">
      <header className="acc-head">
        <h2>Launched</h2>
        <span className="meta">Cap now, our bags and creator fees for every coin launched here.</span>
        <div className="tabs" role="tablist" aria-label="Launch kind">
          {(["all", "curve", "pool"] as const).map((k) => (
            <button key={k} type="button" role="tab" aria-selected={filter === k} className={filter === k ? "on" : ""} onClick={() => setFilter(k)}>
              {k === "all" ? "All" : k === "curve" ? "Curve" : "Pool"}
              {rows ? <span className="count">{rows.filter((r) => k === "all" || kindOf(r) === k).length}</span> : null}
            </button>
          ))}
        </div>
        <button type="button" className="sm" onClick={onReload}>Reload</button>
      </header>
      {error ? <p className="note bad">{error}</p> : null}
      {rows == null ? (
        <p className="empty">{error ? "Could not read launches." : "Reading launches…"}</p>
      ) : rows.length === 0 ? (
        <p className="empty">No launches yet.</p>
      ) : shown.length === 0 ? (
        <p className="empty">No {filter} launches.</p>
      ) : (
        <div className="launched-grid">
          {shown.map((row) => {
            const cap = row.pending && row.capSol == null && !row.graduated ? "not seen" : row.graduated ? "graduated" : row.capSol == null ? "—" : `${row.capSol.toFixed(1)} SOL`;
            return (
              <article key={row.mint} className="launched-card">
                <header>
                  <div className="launch-avatar sm"><span>{row.symbol.slice(0, 1)}</span></div>
                  <div className="launched-title">
                    <a className="ca-link" href={coinUrl(row.mint, row.mint.endsWith("pump"))} target="_blank" rel="noreferrer" title={row.mint}>${row.symbol}</a>
                    <span className="meta">{row.name}</span>
                  </div>
                  <span className={`auto-chip${row.pool ? "" : " off"}`}>{row.pool ? "pool" : "curve"}</span>
                </header>
                <div className="launched-cap">
                  <b className={row.graduated ? "up" : ""}>{cap}</b>
                  <span className="meta" title={new Date(row.at).toLocaleString()}>{age(row.at, now)} ago · {nameOf(row.wallet)}</span>
                </div>
                {row.pool || row.progress == null ? null : (
                  <div className="launch-bar" title={`bonding curve ${row.progress.toFixed(1)}% full`}>
                    <span style={{ width: `${row.progress}%` }} />
                  </div>
                )}
                <div className="launch-pads">
                  <span className="pad"><em>Bundle</em><b>{row.bundlePct == null ? "—" : `${row.bundlePct.toFixed(2)}%`}</b></span>
                  {row.pool ? null : <span className="pad"><em>Curve</em><b>{row.progress == null ? "—" : `${row.progress.toFixed(1)}%`}</b></span>}
                </div>
                <div className="launched-bags">
                  {row.held.length ? row.held.map((h) => <span key={h.wallet} className="acc-chip"><span>{nameOf(h.wallet)}</span><span className="meta">{tokensText(h.tokens)}</span></span>) : <span className="meta">no bags held</span>}
                </div>
                <footer>
                  {row.pool ? (
                    <>
                      <span className="meta">no creator fee · {lpStatus(row)}</span>
                      {/* Only a wallet we still have can sign the burn (a rotated Main or removed wallet cannot). */}
                      {row.lp && row.lp !== "0" && names[row.wallet] ? <button type="button" className="sm" disabled={!live || busy} onClick={() => void onBurn(row)}>Burn LP</button> : null}
                    </>
                  ) : (
                    <>
                      <span className="meta">fees {row.shared ? `split ${row.split?.length ?? "?"} ways` : `to creator${feesText(row, rows ?? [])}`}</span>
                      <button type="button" className="sm" disabled={!live || busy} onClick={() => void onClaim(row)}>{row.shared ? "Pay out" : "Claim"}</button>
                    </>
                  )}
                </footer>
                {claim?.mint === row.mint ? <p className={claim.bad ? "note bad" : "note"}>{claim.text}</p> : null}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
