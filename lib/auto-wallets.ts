// Watched and copied wallets: the saved list, subscriptions, auto copy on/off, and each wallet's own copy settings.
import { appendLog, engine, type Engine, peekEngine, type SavedWallet, today, type WalletExit, type Watched } from "./auto-engine";
import { copyWalletEntries, setPanelCopies, settings } from "./env";
import { isAddress } from "./same-site";
import { readFileSync, renameSync } from "node:fs";
import { saveFile } from "./save-file";
import { type Connection, PublicKey } from "@solana/web3.js";
import { rpcConnection } from "./trade";
import { balanceTraded, type BalanceTx, isTradeTx } from "./copy-logs";
import { NOT_COINS } from "./jupiter";
import { bookRow, holdsCopyOf } from "./auto";
import { markSeen, onCopyTx, recordHolding, txDeltas } from "./auto-copy";
import type { PushedTx } from "./tx-stream";
import { autoCopyCall } from "./copy-book";
import { validMaxAgeMin, validRecheckSec } from "./copy-recheck";

// Wallets the desk watches or copies (saved by the Wallets panel): { [wallet]: { copy } }. The only copy list.
export const WALLETS = "data/wallets.json";

// Per-wallet copy exits set on the desk (Wallets table): { wallet: { timeStopSec } }. Its own file: wallets.json is
// merged from the panel, COPY_WALLET, and these must not ride that merge.
export const WALLET_EXITS_FILE = "data/wallet-exits.json";

// The desk's delay for the one recheck of a copy skipped under COPY_MIN_CAP_USD: {"sec": 12}.
export const COPY_RECHECK_FILE = "data/copy-recheck.json";

// The desk's copy age limit, over COPY_MAX_AGE_MIN: {"min": 120}.
export const COPY_MAX_AGE_FILE = "data/copy-max-age.json";

/**
 * Copy trading. One log subscription per wallet in data/wallets.json; only txs whose logs show a pump.fun
 * Buy or Sell are fetched (one call each), so its reward payouts cost nothing. It must have signed the tx.
 */
export function startCopy(e: Engine, saved: Record<string, SavedWallet>, moved: boolean): void {
  // Runs whenever auto mode is on, so existing copies still exit when the wallet sells even with
  // AUTO_BUY=0. New copy buys need AUTO_BUY=1 (checked per trade in onCopyTx).
  // A bad address is skipped (the rest still run), and said so: on the page and in the terminal.
  e.kolDropped = new Set(Object.entries(saved).filter(([, w]) => w.dropped).map(([address]) => address));
  let expired = false;
  for (const [address, w] of Object.entries(saved)) {
    if (w.dropped) continue;
    // Watch all's flag: true is 4f74013's format (no time saved), so its window counts as over.
    const idleOff = w.copy ? undefined : w.idleOff === true ? 1 : typeof w.idleOff === "number" ? w.idleOff : undefined;
    // Window over while the desk was down: loaded disabled, not subscribed and then dropped by the first sweep. Not an
    // autoCopy wallet (the sweep exempts those too). A copy still open needs a copy switch, which clears the flag, so a
    // flagged non-autoCopy wallet holds none (positions are not loaded yet to check).
    if (!w.disabled && idleOff && Date.now() - idleOff >= WATCH_ALL_IDLE_MS && !e.walletExits?.[address]?.autoCopy) {
      w.disabled = true;
      expired = true;
    }
    if (w.disabled) {
      if (!e.copy.some((c) => c.wallet === address)) e.copy.push(disabledEntry(address, w));
      continue;
    }
    const why = subscribeCopy(e, address, { copy: w.copy === true, kol: w.kol, idleOff });
    if (why && why !== "already watching this wallet") {
      (e.unsubscribed ??= {})[address] = w;
      (e.copyErrors ??= []).push(`${address.slice(0, 4)}…${address.slice(-4)}: ${why}`);
      console.error(`copy wallet ${address} not watched: ${why}`);
    }
  }
  setPanelCopies(e.copy.some((c) => c.copy));
  if (moved || expired) saveWallets(e); // COPY_WALLET wallets moved into the file, or idle ones disabled
}

/**
 * COPY_WALLET is no longer read for copying: its wallets move into data/wallets.json (copied), so
 * their open copies stay copies after the upgrade. Wallets already in the file
 * keep what the file says, and a wallet dropped in the panel stays dropped (its file entry says so).
 */
export function withEnvWallets(e: Engine, saved: Record<string, SavedWallet>): Record<string, SavedWallet> {
  const raw = process.env.COPY_WALLET?.trim();
  if (!raw) return saved;
  const out = { ...saved };
  const entries = copyWalletEntries(raw);
  // An entry with no address in it is reported, never saved: a junk key in the file could not be removed.
  const bad = entries.filter((w) => !isAddress(w));
  const good = entries.filter((w) => isAddress(w));
  const added = good.filter((w) => !(w in out));
  for (const w of added) out[w] = { copy: true };
  const notes = (e.copyErrors ??= []);
  notes.push(
    added.length > 0
      ? `moved ${added.length} COPY_WALLET wallet(s) into the Wallets panel; take COPY_WALLET out of .env (it is no longer read)`
      : "COPY_WALLET in .env is no longer read: copy wallets from the Wallets panel (data/wallets.json)",
  );
  for (const w of bad) notes.push(`COPY_WALLET entry "${w.slice(0, 60)}" has no wallet address in it: skipped`);
  // The panel's setting wins over COPY_WALLET: say so when that stops a copy, or it stops without a word.
  for (const w of good) {
    if (out[w]?.dropped) notes.push(`COPY_WALLET wallet ${w.slice(0, 4)}…${w.slice(-4)} was dropped in the Wallets panel: not copied`);
    else if (!added.includes(w) && out[w]?.copy !== true) notes.push(`COPY_WALLET wallet ${w.slice(0, 4)}…${w.slice(-4)} is set to watch in the Wallets panel: not copied`);
  }
  return out;
}

export function loadWallets(e: Engine): Record<string, SavedWallet> {
  let text: string;
  try {
    text = readFileSync(WALLETS, "utf8");
  } catch {
    return {}; // no file yet
  }
  try {
    const saved = JSON.parse(text) as unknown;
    if (saved && typeof saved === "object" && !Array.isArray(saved)) return saved as Record<string, SavedWallet>;
  } catch {
    // unreadable: kept aside below, never overwritten by the next save
  }
  try {
    renameSync(WALLETS, `${WALLETS}.bad`);
  } catch {
    // leave it
  }
  e.copyErrors?.push(`${WALLETS} was unreadable: moved to ${WALLETS}.bad, watchlist starts empty`);
  console.error(`${WALLETS} unreadable: moved to ${WALLETS}.bad`);
  return {};
}

/** One save at a time, each to a temp file then renamed over: a crash mid-write never leaves a torn file. */
export function saveWallets(e: Engine): void {
  setPanelCopies(e.copy.some((c) => c.copy));
  const out: Record<string, SavedWallet> = Object.fromEntries(e.copy.map((c) => [c.wallet, { copy: c.copy, ...(c.disabled ? { disabled: true } : {}), ...(c.kol ? { kol: c.kol } : {}), ...(c.idleOff ? { idleOff: c.idleOff } : {}) }]));
  for (const W of e.kolDropped ?? []) out[W] ??= { dropped: true };
  for (const [W, w] of Object.entries(e.unsubscribed ?? {})) out[W] ??= w;
  const text = JSON.stringify(out, null, 1) + "\n";
  void saveFile(WALLETS, () => text).catch((err) => console.error("watchlist not saved:", err instanceof Error ? err.message : err));
}

/** A wallet listed in the panel but switched off: no subscription, so no RPC use and no copies. */
export function disabledEntry(wallet: string, w: { kol?: string }): Watched {
  return { wallet, seen: 0, last: null, copy: false, trades: [], disabled: true, ...(w.kol ? { kol: w.kol } : {}) };
}

/** One live log subscription for one watched wallet. Returns why not, or null once subscribed. */
export function subscribeCopy(e: Engine, address: string, mode: { copy: boolean; kol?: string; idleOff?: number }): string | null {
  const s = settings();
  if (!s.rpcUrl) return "SOLANA_RPC_URL or HELIUS_API_KEY is not set";
  let wallet: PublicKey;
  try {
    wallet = new PublicKey(address.trim());
  } catch {
    return "not a valid wallet address";
  }
  const W = wallet.toBase58();
  if (e.copy.some((c) => c.wallet === W)) return "already watching this wallet";
  // Added again (by hand, switched back on) after an auto switch: its count starts again now, not at the
  // next minute's check, which could miss a drop and re-add in between.
  if (e.copyBook?.switched.has(W)) markSwitch(e, W, null, "added again");
  // The trade module's connection: one websocket for every copied wallet and every buy's confirmation
  // (Helius refuses extra sockets with a 429). web3.js reconnects it by itself; it never retries a 429.
  e.copyConn ??= rpcConnection();
  const conn = e.copyConn;
  const stats: Watched = { wallet: W, seen: 0, last: null, copy: mode.copy, trades: [], ...(mode.kol ? { kol: mode.kol } : {}), ...(mode.idleOff ? { idleOff: mode.idleOff } : {}) };
  e.copy.push(stats);
  stats.since = Date.now();
  stats.sub = conn.onLogs(
    wallet,
    (logs, ctx) => {
      // Keyed by wallet too: two copied wallets in one tx are two separate trades.
      const key = `${W}:${logs.signature}`;
      if (logs.err || e.copySeen.has(key)) return;
      if (!isTradeTx(logs.logs)) return;
      // Acts at once.
      if (!markSeen(e, key)) return;
      // A trade it signed clears Watch all's idle flag (onCopyDeltas). Logs alone do not (it may only appear in someone
      // else's swap), but they hold the sweep off for 30 s, so a sweep during the tx fetch cannot disable it.
      if (stats.idleOff) stats.idleOff = Math.max(stats.idleOff, Date.now() - WATCH_ALL_IDLE_MS + 30_000);
      void onCopyTx(e, conn, W, stats, logs.signature, logs.logs, Date.now(), ctx.slot);
    },
    // Processed: about a second before confirmed. A forked-out slot (rare) can mean copying a buy that never landed.
    "processed",
  );
  return null;
}

export const AUTO_COPY_CHECK_MS = 60_000;

/** A copy/watch switch, auto or by hand: logged, and the wallet's auto call counts only what comes after it. */
export function markSwitch(e: Engine, W: string, copy: boolean | null, why: string): void {
  // copy and why are for reading the log; the book only resets the count (off: autoCopy was turned off).
  const row = { kind: "autoCopy", at: Date.now(), wallet: W, ...(copy == null ? { off: true } : { copy }), why };
  e.modeVersion = (e.modeVersion ?? 0) + 1;
  appendLog(row);
  bookRow(e, { ...row, day: today() }); // queued during the boot replay, so older rows cannot refill the reset
}

/**
 * autoCopy wallets (data/wallet-exits.json): copied while their copies win, watched (paper copies only) while they lose,
 * by autoCopyCall. The switch is logged (an autoCopy row): its call counts from there, after a restart too.
 */
export function autoCopyCheck(e: Engine): void {
  // autoCopy turned off, or the wallet dropped or disabled: logged, so on again (or re-added by hand) counts from then, not from its last switch.
  for (const W of [...e.copyBook.switched]) {
    const listed = e.copy.some((c) => c.wallet === W && !c.disabled) || e.unsubscribed?.[W];
    if (e.walletExits?.[W]?.autoCopy && listed) continue;
    markSwitch(e, W, null, e.walletExits?.[W]?.autoCopy ? "not in the Wallets list" : "autoCopy turned off");
  }
  for (const [W, x] of Object.entries(e.walletExits ?? {})) {
    if (!x.autoCopy) continue;
    const c = e.copy.find((w) => w.wallet === W);
    if (!c) {
      if (e.unsubscribed?.[W]) continue; // listed, not subscribed (no RPC at boot)
      // An address not in the Wallets list: said once, not every minute.
      if (!(e.autoCopyWarned ??= new Set()).has(W)) console.warn(`${WALLET_EXITS_FILE}: autoCopy for ${JSON.stringify(W)}, not in the Wallets list`);
      e.autoCopyWarned.add(W);
      continue;
    }
    if (c.disabled) continue;
    // Just turned on (no switch logged yet): counts from now, not on results from before you opted in.
    if (!e.copyBook.switched.has(W)) {
      markSwitch(e, W, c.copy, "autoCopy turned on");
      continue;
    }
    const call = autoCopyCall(e.copyBook, W, c.copy, Date.now());
    if (!call) continue;
    const why = setWallet(W, { copy: call.copy, byAutoCheck: true });
    if (why) {
      c.last = `auto: wanted ${call.copy ? "copy" : "watch"} (${call.why}), not switched: ${why}`;
      continue;
    }
    markSwitch(e, W, call.copy, call.why);
    c.last = `auto: ${call.copy ? "copying" : "watching"} (${call.why})`;
  }
}

/** Moves on each copy/watch switch, auto or by hand (cache key for the Copy review). */
export function walletModeVersion(): number {
  return peekEngine()?.modeVersion ?? 0;
}

/** The desk's Resume on a paused wallet: today's pause limits count again from now. */
export function resumeCopyWallet(address: string): void {
  const e = engine();
  if (!e) return;
  // Logged, so a restart today keeps the resume. Booked through bookRow: during the boot replay it waits for today's rows.
  const row = { kind: "copyResume", at: Date.now(), wallet: address };
  appendLog(row);
  bookRow(e, { ...row, day: today() });
}

/**
 * A copied wallet's time stop, seconds: the desk's (Wallets table) first, else COPY_WALLET_TIME_STOP, else
 * COPY_TIME_STOP_SEC. 0 on the desk = off for that wallet.
 */
export function walletTimeStop(e: Engine | undefined, W: string): number | undefined {
  const desk = e?.walletExits?.[W]?.timeStopSec;
  if (desk != null) return desk > 0 ? desk : undefined;
  return settings().copyWalletTimeStop[W] ?? (settings().copyTimeStopSec > 0 ? settings().copyTimeStopSec : undefined);
}

/** Every watched wallet's live time stop in seconds (0 = none), for the replays. Read only: does not boot the engine. */
export function walletTimeStops(): Record<string, number> {
  const e = peekEngine();
  // Dropped wallets with a desk exit too: their past paths still replay with their own stop.
  const wallets = new Set([...(e?.copy ?? []).map((c) => c.wallet), ...Object.keys(e?.walletExits ?? {}), ...Object.keys(settings().copyWalletTimeStop)]);
  return Object.fromEntries([...wallets].map((W) => [W, walletTimeStop(e, W) ?? 0]));
}

/** A copied wallet's runner share from the desk (0-1), or 0: the part of its copy kept past the time stop / take profit. */
export function walletRunner(e: Engine, W: string): number {
  return (e.walletExits?.[W]?.runnerPct ?? 0) / 100;
}

/**
 * Sets a copied wallet's runner from the desk: at its time stop or take profit, this % of the copy is kept and sold on
 * the wallet's first sell, at RUNNER_STOP_PCT down, or after RUNNER_MAX_SEC (0 or null = off: everything sells as before).
 */
export async function setWalletRunner(address: string, pct: number | null): Promise<string | null> {
  if (pct != null && !(Number.isFinite(pct) && pct >= 0 && pct <= 90)) return "runner must be 0 to 90 %";
  return setWalletExit(address, { runnerPct: pct || undefined });
}

/** Sets a wallet's autoCopy from the desk: copied while its copies win, watched while they lose (autoCopyCheck). */
export async function setWalletAutoCopy(address: string, on: boolean): Promise<string | null> {
  // autoCopyCheck skips a wallet off the list, disabled or not subscribed at boot: refused here rather than shown on and
  // never checked. Not a Watch all wallet either: the idle sweep clears its flag once autoCopy is on, so turning it off
  // again would leave it subscribed for good (as autoCopyAllWatched).
  const e = engine();
  if (on && e) {
    const W = address.trim();
    const c = e.copy.find((w) => w.wallet === W);
    if (!c) return e.unsubscribed?.[W] ? "not subscribed since boot: restart, or switch it by hand first" : "not in the Wallets list";
    if (c.disabled) return "wallet is disabled: watch or copy it first";
    if (c.idleOff) return "switched on by Watch all: watch it by hand first";
  }
  return setWalletExit(address, { autoCopy: on || undefined });
}

/** autoCopy on for every watched wallet (not copied, not disabled): each is copied once its paper copies earn it. */
export async function autoCopyAllWatched(): Promise<{ changed: number; skipped: number; unsaved?: string } | string> {
  const e = engine();
  if (!e) return "auto mode is off (AUTO_EXIT=1 needed)";
  const watched = e.copy.filter((w) => !w.disabled && !w.copy && !e.walletExits?.[w.wallet]?.autoCopy);
  // Not Watch all's wallets (idleOff): autoCopy exempts them from its idle drop, so they would stay subscribed for good.
  // A bad address in wallets.json is left out (counted as skipped), not allowed to refuse the whole batch.
  const picked = watched.filter((w) => !w.idleOff && isAddress(w.wallet));
  const skipped = watched.length - picked.length;
  if (!picked.length) return { changed: 0, skipped };
  const why = await setWalletExits(picked.map((c) => c.wallet), { autoCopy: true });
  const changed = picked.filter((c) => e.walletExits?.[c.wallet]?.autoCopy).length;
  if (why && !changed) return why;
  return { changed, skipped, ...(why ? { unsaved: why } : {}) };
}

/** A wallet's smallest buy worth copying: its own from the desk, else COPY_MIN_WALLET_SOL. */
export function walletMinSol(e: Engine, W: string): number {
  return e.walletExits?.[W]?.minWalletSol ?? settings().copyMinWalletSol;
}

/** Sets a copied wallet's own min buy (0 = none, null = COPY_MIN_WALLET_SOL). */
export async function setWalletMinBuy(address: string, sol: number | null): Promise<string | null> {
  if (sol != null && !(Number.isFinite(sol) && sol >= 0 && sol <= 1_000)) return "min buy must be 0 to 1000 SOL";
  return setWalletExit(address, { minWalletSol: sol ?? undefined });
}

/** A wallet's youngest coin worth copying, seconds: its own from the desk, else COPY_MIN_AGE_SEC. */
export function walletMinAgeSec(e: Engine, W: string): number {
  return e.walletExits?.[W]?.minAgeSec ?? settings().copyMinAgeSec;
}

/** Sets a copied wallet's own min coin age (0 = none, null = COPY_MIN_AGE_SEC). */
export async function setWalletMinAge(address: string, sec: number | null): Promise<string | null> {
  if (sec != null && !(Number.isFinite(sec) && sec >= 0 && sec <= 3_600)) return "min age must be 0 to 3600 seconds";
  return setWalletExit(address, { minAgeSec: sec ?? undefined });
}

/** Sets a copied wallet's own price gap limit (null = COPY_MAX_GAP_PCT). Never 0: copyMaxPrice reads 0 as no cap at all. */
export async function setWalletGap(address: string, pct: number | null): Promise<string | null> {
  if (pct != null && !(Number.isFinite(pct) && pct >= 1 && pct <= 200)) return "gap must be 1 to 200 %";
  return setWalletExit(address, { maxGapPct: pct ?? undefined });
}

/** The oldest coin a copy buys, minutes: the desk's limit, else COPY_MAX_AGE_MIN. 0 = any age. */
export function copyMaxAge(e: Engine | null | undefined): number {
  return e?.copyMaxAgeMin ?? settings().copyMaxAgeMin;
}

/** The desk's copy age limit: 0 (any age) or minutes, saved to COPY_MAX_AGE_FILE. Null, or why not. */
export async function setCopyMaxAgeMin(min: unknown): Promise<string | null> {
  const e = engine();
  if (!e) return "auto mode is off (AUTO_EXIT=1 needed)";
  if (!validMaxAgeMin(min)) return "minutes must be 0 (any age) to 1440";
  e.copyMaxAgeMin = min;
  try {
    await saveFile(COPY_MAX_AGE_FILE, () => JSON.stringify({ min }) + "\n");
  } catch (err) {
    return `in use now, but not saved (lost on restart): ${err instanceof Error ? err.message : String(err)}`;
  }
  return null;
}

/** The desk's delay for the under-cap copy recheck: 0 (off) or 5-60 s, saved to COPY_RECHECK_FILE. Null, or why not. */
export async function setCopyRecheckSec(sec: unknown): Promise<string | null> {
  const e = engine();
  if (!e) return "auto mode is off (AUTO_EXIT=1 needed)";
  if (!validRecheckSec(sec)) return "seconds must be 0 (off) or 5 to 60";
  e.copyRecheckSec = sec;
  try {
    await saveFile(COPY_RECHECK_FILE, () => JSON.stringify({ sec }) + "\n");
  } catch (err) {
    return `in use now, but not saved (lost on restart): ${err instanceof Error ? err.message : String(err)}`;
  }
  return null;
}

/**
 * Sets a copied wallet's trailing stop from the desk: arms at +startPct, sells on a givebackPct drop from the peak, beside
 * its time stop (whichever first). 0 = no trail for this wallet even with COPY_TRAIL on; null = clear (COPY_TRAIL's).
 * Saved to data/wallet-exits.json.
 */
export async function setWalletTrail(address: string, startPct: number | null, givebackPct: number | null): Promise<string | null> {
  if (startPct == null) return setWalletExit(address, { trailStartPct: undefined, trailGivebackPct: undefined });
  if (!(Number.isFinite(startPct) && startPct >= 0 && startPct <= 1_000)) return "trail start must be 0 to 1000 %";
  if (startPct === 0) return setWalletExit(address, { trailStartPct: 0, trailGivebackPct: undefined });
  if (givebackPct == null || !(Number.isFinite(givebackPct) && givebackPct >= 1 && givebackPct <= 90)) return "giveback must be 1 to 90 %";
  return setWalletExit(address, { trailStartPct: startPct, trailGivebackPct: givebackPct });
}

/**
 * Sets a copied wallet's time stop from the desk: seconds after our buy its copies are sold in full (0 = off, even
 * over COPY_WALLET_TIME_STOP; null = clear, back to that setting). Saved to data/wallet-exits.json.
 */
export async function setWalletTimeStop(address: string, sec: number | null): Promise<string | null> {
  if (sec != null && !(Number.isFinite(sec) && sec >= 0 && sec <= 3_600)) return "seconds must be 0 to 3600";
  return setWalletExit(address, { timeStopSec: sec ?? undefined });
}

/** One copied wallet's desk exits, merged in (undefined clears that one) and saved to data/wallet-exits.json. Null, or why not. */
export async function setWalletExit(address: string, patch: WalletExit): Promise<string | null> {
  return setWalletExits([address], patch);
}

/** The same patch on several wallets, saved once (a bulk action would otherwise rewrite the file per wallet). */
async function setWalletExits(addresses: string[], patch: WalletExit): Promise<string | null> {
  const e = engine();
  if (!e) return "auto mode is off (AUTO_EXIT=1 needed)";
  let ws: string[];
  try {
    ws = addresses.map((a) => new PublicKey(a.trim()).toBase58());
  } catch {
    return "not a valid wallet address";
  }
  if (e.walletExitsBroken) return `${WALLET_EXITS_FILE} could not be read at boot: fix it and restart (a save would overwrite it)`;
  const exits = (e.walletExits ??= {});
  for (const W of ws) {
    // Set from the desk: a bad hand-written value boot kept for that field is replaced, not written back over it.
    const kept = e.walletExitsKept?.[W] as Record<string, unknown> | undefined;
    if (kept) for (const k of Object.keys(patch)) delete kept[k];
    const next: WalletExit = { ...exits[W], ...patch };
    for (const k of Object.keys(next) as (keyof typeof next)[]) if (next[k] === undefined) delete next[k];
    exits[W] = next;
  }
  try {
    await saveFile(WALLET_EXITS_FILE, () => {
      const out: Record<string, unknown> = { ...e.walletExitsKept };
      for (const [k, v] of Object.entries(e.walletExits ?? {})) {
        const kept = e.walletExitsKept?.[k];
        // A kept note or typo under this wallet's key gives way to the exit you just set (spreading a string splits it).
        out[k] = kept && typeof kept === "object" && !Array.isArray(kept) ? { ...kept, ...v } : v;
      }
      return JSON.stringify(out, null, 1);
    });
  } catch (err) {
    // Already live in memory: say it is, and that a restart loses it.
    return `in use now, but not saved (lost on restart): ${err instanceof Error ? err.message : String(err)}`;
  }
  return null;
}

/**
 * The Wallets page's Watch all / Disable all. The wallets are chosen here, when the request runs, not from the page's
 * list, and each one is checked again just before its switch: a wallet copied meanwhile is never touched. Disable all
 * skips autoCopy wallets: the bot moves them between copy and watch, and disabling one drops it from that check.
 */
// Watch all: a wallet it switched on that trades nothing in this long is disabled again, so it stops costing RPC calls.
export const WATCH_ALL_IDLE_MS = 3 * 60_000;

export const WATCH_ALL_SWEEP_MS = 30_000;

const CATCHUP_MS = 15 * 60_000;
// Signatures read per wallet: one call. A wallet with more txs in the window loses its oldest (warned).
const CATCHUP_SIGS = 50;

/**
 * Copied wallets' trades in the CATCHUP_MS before boot, oldest first, into what each holds (recordHolding): a
 * later add is not taken for a first buy. A coin live copying has already recorded a later trade of is left
 * as live has it. One signature list and one batched tx read per wallet (a credit per tx, trades or not), a
 * wallet at a time.
 */
export async function catchUpCopies(e: Engine): Promise<void> {
  const conn = e.copyConn;
  if (!conn) return;
  const from = Date.now() - CATCHUP_MS;
  for (const W of e.copy.filter((c) => c.copy && !c.disabled).map((c) => c.wallet)) {
    let sigs: Awaited<ReturnType<Connection["getSignaturesForAddress"]>>;
    try {
      sigs = await conn.getSignaturesForAddress(new PublicKey(W), { limit: CATCHUP_SIGS }, "confirmed");
    } catch (err) {
      console.error(`copy catch-up: ${W} not read: ${err instanceof Error ? err.message.slice(0, 120) : err}`);
      continue;
    }
    const oldest = sigs.at(-1)?.blockTime;
    if (sigs.length === CATCHUP_SIGS && oldest != null && oldest * 1000 > from) console.warn(`copy catch-up: ${W} has ${CATCHUP_SIGS}+ txs in the last ${CATCHUP_MS / 60_000} min, oldest not read`);
    const missed = sigs.filter((s) => !s.err && s.blockTime != null && s.blockTime * 1000 >= from && !e.copySeen.has(`${W}:${s.signature}`)).reverse();
    if (missed.length === 0) continue;
    let txs: Awaited<ReturnType<Connection["getParsedTransactions"]>>;
    try {
      txs = await conn.getParsedTransactions(missed.map((s) => s.signature), { maxSupportedTransactionVersion: 1, commitment: "confirmed" });
    } catch (err) {
      console.error(`copy catch-up: ${W}'s ${missed.length} txs not read: ${err instanceof Error ? err.message.slice(0, 120) : err}`);
      continue;
    }
    for (const [i, s] of missed.entries()) {
      const tx = txs[i];
      const logs = tx?.meta?.logMessages;
      // A trade as the live paths take one (logs, else balances), signed by it (txDeltas checks), seen once.
      if (!tx || !logs || !(isTradeTx(logs) || balanceTraded(tx as unknown as BalanceTx, W, NOT_COINS)) || !markSeen(e, `${W}:${s.signature}`)) continue;
      const read = await txDeltas(conn, W, s.signature, { signature: s.signature, slot: s.slot, transaction: tx as unknown as PushedTx["transaction"] });
      if (!read || read === "failed") continue;
      for (const [mint, delta] of read.deltas) {
        const key = `${W}:${mint}`;
        // Live copying runs from boot: a trade it recorded is newer than this one, so this one is left out.
        if (delta === 0 || (e.copyEntryAt?.get(key) ?? 0) > read.at || (e.copySoldOutAt?.get(key) ?? 0) > read.at) continue;
        recordHolding(e, W, mint, delta, read.at, read.sol);
      }
    }
  }
}

// Wallets whose idle disable was refused (a copy still open): warned once, retried each sweep without a new line.
// Per entry: switched back on is a new entry, so a later refusal warns again.
const idleWarned = new WeakSet<Watched>();



/**
 * Watch all's wallets (idleOff: when it switched them on) still flagged WATCH_ALL_IDLE_MS later are disabled.
 * A trade clears the flag when it is recorded (onCopyDeltas), so one that traded keeps watching.
 */
export async function sweepIdle(e: Engine): Promise<void> {
  // A sweep can outlast WATCH_ALL_SWEEP_MS (100 ms per disable): the next one is skipped.
  if (e.idleSweeping) return;
  e.idleSweeping = true;
  try {
    await sweepIdleOnce(e);
  } finally {
    e.idleSweeping = false;
  }
}

async function sweepIdleOnce(e: Engine): Promise<void> {
  let dirty = false;
  for (const c of [...e.copy]) {
    // Re-read each step (the loop waits between disables): an entry dropped or switched by hand meanwhile is left alone.
    if (!c.idleOff || !e.copy.includes(c)) continue;
    if (c.disabled || c.copy || e.walletExits?.[c.wallet]?.autoCopy) {
      c.idleOff = undefined;
      dirty = true;
      continue;
    }
    if (Date.now() - c.idleOff < WATCH_ALL_IDLE_MS) continue;
    const why = setWallet(c.wallet, { disabled: true });
    if (why) {
      if (!idleWarned.has(c)) {
        idleWarned.add(c);
        console.warn(`Watch all: ${c.kol ?? c.wallet} not disabled when idle: ${why}`);
      }
      continue;
    }
    // Spaced out like the bulk switch: each drop removes a listener on the shared RPC socket.
    await new Promise((r) => setTimeout(r, 100));
  }
  if (dirty) saveWallets(e);
}

export async function setAllWalletModes(to: "watching" | "disabled"): Promise<{ changed: number; failed: string[] } | string> {
  const e = engine();
  if (!e) return "auto mode is off (AUTO_EXIT=1 needed)";
  const wanted = (c: Watched | undefined) => !!c && (to === "watching" ? c.disabled : !c.disabled && !c.copy && !e.walletExits?.[c.wallet]?.autoCopy);
  const failed: string[] = [];
  let changed = 0;
  for (const W of e.copy.filter(wanted).map((c) => c.wallet)) {
    const c = e.copy.find((x) => x.wallet === W);
    if (!wanted(c)) continue;
    // Flagged in setWallet's own save: a restart mid-loop keeps the flag on every wallet already switched on. Timed
    // per wallet: a big batch takes minutes to switch, and each one gets its full window.
    const why = setWallet(W, to === "watching" ? { copy: false, disabled: false, idleOff: Date.now() } : { disabled: true });
    if (why) failed.push(`${c!.kol ?? `${W.slice(0, 4)}…${W.slice(-4)}`}: ${why}`);
    else changed++;
    // Spaced out: each switch subscribes or drops a logs listener on the shared RPC socket, which rate-limits bursts.
    await new Promise((r) => setTimeout(r, 100));
  }
  return { changed, failed };
}

/**
 * The Wallets panel: watch a wallet, copy it or not, or drop it. Saved to data/wallets.json, so it
 * survives a restart. Returns why not, or null.
 */
export function setWallet(address: string, want: { copy?: boolean; remove?: boolean; kol?: string; disabled?: boolean; byAutoCheck?: boolean; idleOff?: number }): string | null {
  const e = engine();
  if (!e) return "auto mode is off (AUTO_EXIT=1 needed)";
  let W: string;
  try {
    W = new PublicKey(address.trim()).toBase58();
  } catch {
    return "not a valid wallet address";
  }
  const c = e.copy.find((x) => x.wallet === W);
  const before = c && !c.disabled ? c.copy : null;
  if (want.remove) {
    if (!c) {
      // Saved but never subscribed (no RPC at boot): drop it from the file too, or the next save writes it back.
      if (!e.unsubscribed?.[W]) return null;
      delete e.unsubscribed[W];
      (e.kolDropped ??= new Set()).add(W);
      saveWallets(e);
      return null;
    }
    // Our copies of it sell when it sells: dropping it would leave them with only the safety stop.
    if (holdsCopyOf(e, W)) return "a copy of it is still open or landing: set it to watch, drop it once that copy has sold";
    if (c.sub != null) void e.copyConn?.removeOnLogsListener(c.sub).catch(() => undefined);
    e.copy = e.copy.filter((x) => x !== c);
    // Every dropped wallet is marked: else COPY_WALLET adds it back, copied, on the next boot.
    (e.kolDropped ??= new Set()).add(W);
    saveWallets(e);
    return null;
  }
  if (want.disabled) {
    if (c?.disabled) return null;
    // Our copies of it sell when it sells: switching it off would leave them with only the safety stop.
    if (c && holdsCopyOf(e, W)) return "a copy of it is still open or landing: disable it once that copy has sold";
    if (c?.sub != null) void e.copyConn?.removeOnLogsListener(c.sub).catch(() => undefined);
    e.copy = e.copy.filter((x) => x !== c);
    e.copy.push(disabledEntry(W, { kol: c?.kol ?? want.kol }));
    e.kolDropped?.delete(W);
    delete e.unsubscribed?.[W];
    saveWallets(e);
    return null;
  }
  if (c?.disabled) {
    // Only the mode picker's explicit disabled: false switches it back on. Adding it again or Wallets to try's
    // Follow on a wallet you disabled would otherwise re-subscribe it quietly (and spend RPC on its logs).
    if (want.disabled !== false) return "it is disabled in the Wallets list: switch it to Watch or Copy there";
    // Switched back on: subscribed again, as watch or copy (watch unless copy was asked for).
    e.copy = e.copy.filter((x) => x !== c);
    const why = subscribeCopy(e, W, { copy: want.copy === true, kol: c.kol ?? want.kol });
    if (why) {
      e.copy.push(c); // still listed, still off
      return why;
    }
  } else if (c) {
    if (want.kol && !c.kol) c.kol = want.kol;
    if (want.copy != null && want.copy !== c.copy) {
      c.copy = want.copy;
      // Now copied: its open would-be round trips would never close (only watch-only wallets close them).
      if (c.copy) for (const key of [...(e.paperOpen?.keys() ?? [])]) if (key.startsWith(`${W}:`)) e.paperOpen!.delete(key);
    }
  } else {
    const why = subscribeCopy(e, W, { copy: want.copy === true, kol: want.kol });
    if (why) return why; // still dropped: the mark stays until it really is followed again
    e.kolDropped?.delete(W); // followed again by hand
    delete e.unsubscribed?.[W]; // subscribed now: its stale boot entry must not be saved over this one
  }
  // By hand on an autoCopy wallet (mode change, switched back on, added again): the auto call counts from now, or it
  // flips it back within a minute on the results you just reacted to.
  const after = e.copy.find((x) => x.wallet === W);
  if (e.walletExits?.[W]?.autoCopy && !want.byAutoCheck && after && !after.disabled && after.copy !== before) markSwitch(e, W, after.copy, "set by hand");
  // Watch all passes its time; any other change by hand (a mode, Add, Follow) means the wallet was chosen: the idle
  // flag goes. Never set on an autoCopy wallet (the bot moves it), and the auto check's own switches leave it alone.
  if (after && !want.byAutoCheck) after.idleOff = after.copy || e.walletExits?.[W]?.autoCopy ? undefined : want.idleOff;
  saveWallets(e);
  return null;
}
