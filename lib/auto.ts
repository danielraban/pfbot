import { readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { deckBuying } from "./setup-deck";
import { validMaxAgeMin, validRecheckSec } from "./copy-recheck";
import { PublicKey } from "@solana/web3.js";
import { buyFill, capSizedSol, changePct, type SizedBy, txView, heldTrailPct, resolvedCopyExits } from "./cost";
import { describeSettings, restartMovesReads, setPanelCopies, settings, switchStates } from "./env";
import { senderRegion } from "./switches";
import { addPoint, fakeJump, pctKnown, POINT_MS } from "./auto-pure";
import { bigSellRow, type BigHolders, copyMaxPrice, holderMiss, addEnd, addStart, snipeAddDue, type AddBook, nameWave } from "./launches";
import { solUsd, solUsdNow } from "./sol-price";
import { bookCopy, copyPaused, paperDayAvg, type BookRow } from "./copy-book";
import { archiveRows, bigHolders, coinTags, flowOf, holderSnapshot, holdMints, onCap, onTrade, onWallet, quotedInOther, startTape, type HolderSnapshot } from "./tape";
import { kolFeed } from "./kol-feed";
import { rpcCounts } from "./rpc-meter";
import { pumpName } from "./pump-names";
import { walletX } from "./wallet-x";
import { feeFor } from "./sender-url";
import { streamDrops, streamUp } from "./tx-stream";
import { startRotation } from "./rotate";
import { checkKeys, seedKeyLog } from "./accounts";
import { buy, DEFAULT_CU_LIMIT, holdings, rpcConnection, solBalance, treasuryAddress, type TradeResult, walletAddress, warmTrade } from "./trade";
import { type AutoBuy, type Engine, type Exit, type Position, type Rule, type WalletExit, appendJsonl, appendLog, appendText, engine, LOG, today } from "./auto-engine";
import { AUTO_COPY_CHECK_MS, catchUpCopies, COPY_MAX_AGE_FILE, COPY_RECHECK_FILE, WALLET_EXITS_FILE, autoCopyCheck, copyMaxAge, loadWallets, startCopy, sweepIdle, WATCH_ALL_SWEEP_MS, walletTimeStop, withEnvWallets } from "./auto-wallets";
import { COPY_SKIPS, SPLIT_ENTRY_MS, STREAM_SYNC_MS, setCopyCap, setFillCap, syncTxStream } from "./auto-copy";
import { RUNNER_STOP_PCT, check, closePosition, exitFate, keepAddShare, settle } from "./auto-exits";
export { closedLog, explain, todayLog } from "./auto-log-read";
export { bookManualSell, bookRestSell, holdCopy } from "./auto-exits";
export type { DeskLeft, DeskSell } from "./auto-exits";
export { autoCopyAllWatched, resumeCopyWallet, setWalletMinAge, setCopyMaxAgeMin, setAllWalletModes, setCopyRecheckSec, setWallet, setWalletAutoCopy, setWalletGap, setWalletMinBuy, setWalletRunner, setWalletTimeStop, setWalletTrail, walletModeVersion, walletTimeStops } from "./auto-wallets";
export type { AutoBuy, Engine, Exit, Position, Rule } from "./auto-engine";

/**
 * Auto exit. The server sells each position at +TAKE_PROFIT_PCT or -STOP_LOSS_PCT, measured like
 * the wallet P/L column (entry includes fees and tip). Runs on the server, so it keeps working with
 * the page closed. Only buys made after it starts are managed; older bags are left alone.
 */

const SYNC_MS = 10_000;
export const RETRY_MS = 3_000;
// Wait before resending a sell that went pending: a sync (every 10s) sees it landed first.
export const PENDING_MS = 15_000;
// A landed desk sell whose coin is still held this long after: tokens stayed (an add landed behind it).
export const MANUAL_LEFT_MS = 30_000;
/** How long a coin traded by hand, or a wallet's earlier holding, keeps copies off it. */
export const HAND_SKIP_MS = 24 * 60 * 60_000;

export const PENDING_NOTE = "sent, not confirmed yet";

const PATHS = "data/paths.jsonl";
// Shadow log of dev and top-10 holder sells on held and recorded coins (bigSellRow). Never trades.
const BIG_SELLS = "data/big-sells.jsonl";
// ponytail: holders read once when the coin joins the hold list; a whale who buys in later is not watched.
// On globalThis: routes load their own copy of this module, and boot's onTrade listener must see their writes.
const bigHeld = ((globalThis as typeof globalThis & { __pfbotBigHeld?: Map<string, BigHolders> }).__pfbotBigHeld ??= new Map());



// Each signalled coin's price is recorded this long, for replaying exit settings offline.
const RECORD_MS = 10 * 60_000;
const RECORD_MAX = 60;

// Five minutes of price updates: the 1m rise and the curve-counted buys/sells (5m) both read from it.
const TRAIL_MS = 5 * 60_000;
// A buy counts toward MAX_OPEN from the moment it is sent until sync() turns it into a position.
const PENDING_BUY_MS = 30_000;
// A held coin missing from the wallet list must still be missing this long later to count as sold.
const MISSING_MS = 4_000;
// A position opened from a landed buy stays even if the chain lookup has not caught up yet.
const FRESH_MS = 30_000;
// Holders shift fast on a young coin: recheck at most this often per coin (3 RPC calls each).
const HOLDER_TTL_MS = 10_000;

/** We hold, or are still buying, a copy of this wallet: its sells must keep reaching us. */
export function holdsCopyOf(e: Engine, W: string): boolean {
  if ([...e.positions.values()].some((p) => p.rule === "copy" && p.copiedFrom === W)) return true;
  if ([...e.copyInFlight.values()].includes(W)) return true;
  return [...e.pending.keys()].some((mint) => e.ruleOf.get(mint) === "copy" && e.copiedFromOf.get(mint) === W);
}


/**
 * Feed one log row to the copy book. Exit rows do not name the wallet: take it from the copy that bought the coin.
 * Live rows logged during the boot replay wait for it (replay: the replay's own rows), so they land after the older rows
 * and find the coin's copy known.
 */
export function bookRow(e: Engine, row: BookRow, replay = false): void {
  if (e.bookBooting && !replay) {
    (e.bookQueue ??= []).push(row);
    return;
  }
  const from = !row.kind && row.mint && e.ruleOf.get(row.mint) === "copy" ? e.copiedFromOf.get(row.mint) : undefined;
  bookCopy(e.copyBook, from ? { ...row, copiedFrom: from } : row, today());
}

export function boot(e: Engine): void {
  try {
    // Same limits as the desk's setters: a hand-edited bad value is dropped (with a warning), never used as is.
    const raw = JSON.parse(readFileSync(WALLET_EXITS_FILE, "utf8")) as Record<string, { timeStopSec?: unknown; runnerPct?: unknown; trailStartPct?: unknown; trailGivebackPct?: unknown; maxGapPct?: unknown; minWalletSol?: unknown; minAgeSec?: unknown; autoCopy?: unknown }>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("not a JSON object of wallets");
    const ok = (v: unknown, max: number): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= max;
    e.walletExits = {};
    e.walletExitsKept = {};
    for (const [key, x] of Object.entries(raw ?? {})) {
      if (!x || typeof x !== "object") {
        e.walletExitsKept[key] = x; // a note or a typo: kept as written
        continue;
      }
      // A hand-edited key with a stray space still reads; one that is no address at all is said, not silently unmatched.
      let W: string;
      try {
        W = new PublicKey(key.trim()).toBase58();
      } catch {
        console.warn(`${WALLET_EXITS_FILE}: ${JSON.stringify(key)} is not a wallet address: ignored`);
        e.walletExitsKept[key] = x; // saved back as written: a desk save must not delete your hand edit
        continue;
      }
      if (x.autoCopy != null && typeof x.autoCopy !== "boolean") console.warn(`${WALLET_EXITS_FILE}: autoCopy for ${W.slice(0, 6)} must be true or false, got ${JSON.stringify(x.autoCopy)}: auto switching off for it (its other settings apply)`);
      const trail = ok(x.trailStartPct, 1_000) && (x.trailStartPct === 0 || (ok(x.trailGivebackPct, 90) && x.trailGivebackPct >= 1));
      const fix: WalletExit = {
        ...(ok(x.timeStopSec, 3_600) ? { timeStopSec: x.timeStopSec } : {}),
        ...(ok(x.runnerPct, 90) ? { runnerPct: x.runnerPct } : {}),
        ...(trail ? { trailStartPct: x.trailStartPct as number, ...(x.trailStartPct ? { trailGivebackPct: x.trailGivebackPct as number } : {}) } : {}),
        // Never 0: copyMaxPrice reads 0 as no cap at all.
        ...(ok(x.maxGapPct, 200) && x.maxGapPct >= 1 ? { maxGapPct: x.maxGapPct } : {}),
        ...(ok(x.minWalletSol, 1_000) ? { minWalletSol: x.minWalletSol } : {}),
        ...(ok(x.minAgeSec, 3_600) ? { minAgeSec: x.minAgeSec } : {}),
        ...(x.autoCopy === true ? { autoCopy: true } : {}),
      };
      if ((x.timeStopSec != null && fix.timeStopSec == null) || (x.runnerPct != null && fix.runnerPct == null) || (x.trailStartPct != null && fix.trailStartPct == null) || (x.maxGapPct != null && fix.maxGapPct == null) || (x.minWalletSol != null && fix.minWalletSol == null) || (x.minAgeSec != null && fix.minAgeSec == null)) console.warn(`${WALLET_EXITS_FILE}: bad exit for ${W.slice(0, 6)} dropped: ${JSON.stringify(x)}`);
      if (Object.keys(fix).length) e.walletExits[W] = fix;
      // Fields dropped as bad stay in the file as written (not used), so the warning shows again until fixed.
      const bad = Object.fromEntries(Object.entries(x).filter(([k]) => !(k in fix)));
      if (Object.keys(bad).length) e.walletExitsKept[W] = bad;
    }
  } catch (err) {
    e.walletExits = {};
    // No file yet is fine. One that does not parse is your hand edit: desk saves are refused, not written over it.
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      e.walletExitsBroken = true;
      console.warn(`${WALLET_EXITS_FILE} cannot be read (${err instanceof Error ? err.message : String(err)}): wallet exits off, desk changes not saved until it is fixed and the desk restarted`);
    }
  }
  try {
    const sec = (JSON.parse(readFileSync(COPY_RECHECK_FILE, "utf8")) as { sec?: unknown }).sec;
    e.copyRecheckSec = validRecheckSec(sec) ? sec : 0;
    if (!validRecheckSec(sec)) console.warn(`${COPY_RECHECK_FILE}: bad delay dropped: ${JSON.stringify(sec)}`);
  } catch {
    e.copyRecheckSec = 0; // no file yet: off
  }
  try {
    const min = (JSON.parse(readFileSync(COPY_MAX_AGE_FILE, "utf8")) as { min?: unknown }).min;
    if (validMaxAgeMin(min)) e.copyMaxAgeMin = min;
    else console.warn(`${COPY_MAX_AGE_FILE}: bad limit dropped: ${JSON.stringify(min)}`);
  } catch (err) {
    // No file yet: COPY_MAX_AGE_MIN. A broken one must say so: it silently drops the desk's limit.
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") console.warn(`${COPY_MAX_AGE_FILE} cannot be read, using COPY_MAX_AGE_MIN: ${err instanceof Error ? err.message : String(err)}`);
  }
  // Copy mode (light tape, boards off) is known from the saved list before the tape starts.
  e.copyErrors = [];
  const file = loadWallets(e);
  const saved = withEnvWallets(e, file);
  const moved = Object.keys(saved).length > Object.keys(file).length;
  setPanelCopies(Object.values(saved).some((w) => w.copy === true));
  startTape(settings().senderUrl ?? undefined);
  // Blockhash, Sender socket and SOL price ready before the first auto trade, not fetched during it.
  // Never fatal: a failed warm-up must not stop copy trading and exits from starting below.
  try {
    if (settings().live) warmTrade();
  } catch (err) {
    console.error("trade warm-up failed:", err instanceof Error ? err.message : err);
  }
  void solUsd();
  // Buys are skipped, not sent to fail on chain, when the wallet cannot pay for them. One RPC read per
  // change of the wallet (our own trades), pushed over the tape's websocket: no polling.
  refreshSol(e);
  try {
    onWallet(walletAddress(), () => refreshSol(e));
  } catch {
    // no wallet key: nothing buys anyway
  }
  // Key safety at boot: every key gets its append-only copy, then every key must open from disk.
  void seedKeyLog()
    .catch((err) => console.error("KEY LOG seeding failed:", err instanceof Error ? err.message : err))
    .then(() => {
      // The bot wallet's key must be in the store too, once it is a rotated Accounts wallet (not the treasury).
      let main: string | null = null;
      try {
        main = walletAddress();
      } catch {}
      return checkKeys(main && main !== treasuryAddress() ? [main] : []);
    })
    .then((problems) => problems.forEach((p) => console.error(`KEY CHECK: ${p}`)))
    .catch((err) => console.error("KEY CHECK failed to run:", err instanceof Error ? err.message : err));
  startRotation(e);
  // Today's losses survive a restart, so the daily limit cannot be reset by restarting.
  // The replay reads the log only as far as it was before this process wrote to it: rows logged from here on are this
  // process's own, booked live (queued in bookRow until the replay is done) and counted live (today's loss), never twice.
  let replayBytes = 0;
  try {
    replayBytes = statSync(LOG).size;
  } catch {
    // no log yet
  }
  e.bookBooting = true;
  const bookQueued = () => {
    e.bookBooting = false;
    for (const row of e.bookQueue?.splice(0) ?? []) {
      try {
        bookRow(e, row);
      } catch (err) {
        console.error("copy book: queued row not booked:", err instanceof Error ? err.message : err, row);
      }
    }
  };
  e.bookReady = readFile(LOG)
    .then((buf) => {
      const text = buf.subarray(0, replayBytes).toString("utf8");
      // Mint -> its latest walletLeft row: a buy row logged after it (on landing) clears it only if it started later.
      const leftAt = new Map<string, number>();
      const { copySizeDownPct } = settings(); // old resized rows' share (see below)
      for (const line of text.split("\n")) {
        if (!line) continue;
        let row: Exit & { day?: string; kind?: string; ok?: boolean };
        try {
          row = JSON.parse(line);
        } catch {
          continue; // one torn line (a crash mid-write) must not hide the rest of the day
        }
        if (row.kind === "outside" && row.mint) {
          e.tried.add(row.mint);
          (e.boughtMints ??= new Map()).set(row.mint, (row as { at?: number }).at ?? Date.now());
          continue;
        }
        // Coins traded by hand before the restart: copies still skip them for the rest of their day.
        if (row.kind === "hand" && row.mint) {
          const at = (row as { at?: number }).at ?? 0;
          if (Date.now() - at < HAND_SKIP_MS) (e.handTraded ??= new Map()).set(row.mint, at);
          continue;
        }
        bookRow(e, row, true);
        // An exit that sold: the bot held it, whatever its buy row said ("sent, not confirmed yet" that landed).
        if (!row.kind && row.mint && row.ok && (row as { signature?: string }).signature && e.ruleOf.has(row.mint)) {
          // The bot's own coin (a buy row gave it a rule; hand trades never do) sold: bought, and no longer pending.
          // The first buy's time stays (the per-wallet time stop counts from it): an exit only marks a coin not marked yet.
          if (!e.boughtMints?.has(row.mint)) (e.boughtMints ??= new Map()).set(row.mint, (row as { at?: number }).at ?? Date.now());
          e.pending.delete(row.mint);
          e.bootUnconfirmed?.delete(row.mint);
        }
        // Coins the bot bought before a restart: keep managing them, and never buy them again.
        if (row.kind === "closed") {
          e.pending.delete(row.mint); // a replayed "sent, not confirmed" buy that landed and closed: not pending
          e.bootUnconfirmed?.delete(row.mint);
          e.timeHeld?.delete(row.mint); // as closePosition: a later rebuy starts unheld
          e.entryRatio?.delete(row.mint);
          e.freed?.delete(row.mint);
          disown(e, row.mint, false);
          e.bootPending?.delete(row.mint);
          continue;
        }
        // The copied wallet sold a coin we hold (its sell ignored): no copy adds into it after a restart either.
        if (row.kind === "walletLeft") {
          (e.walletLeaving ??= new Set()).add(row.mint);
          leftAt.set(row.mint, (row as { at?: number }).at ?? 0);
          continue;
        }
        if (row.kind === "timeHold") {
          (e.timeHeld ??= new Map()).set(row.mint, (row as { peakPct?: number }).peakPct ?? 0);
          if ((row as { by?: string }).by === "free") (e.freed ??= new Set()).add(row.mint);
          continue;
        }
        if (row.kind === "entryGap") {
          setFillCap(e, row.mint, (row as { gapPct?: number }).gapPct ?? Number.NaN); // as live
          continue;
        }
        if (row.kind === "own") {
          e.bootUnconfirmed?.delete(row.mint); // its fill was read: it landed
          const fix = row as { tokens?: number; sol?: number };
          if (e.own?.has(row.mint)) addOwn(e, row.mint, fix.tokens ?? 0, fix.sol ?? 0);
          continue;
        }
        if (row.kind === "buy") {
          e.tried.add(row.mint);
          // A buy sent but not confirmed when logged ("sent, not confirmed yet") counts while it may still land, as
          // live; one that landed shows as an exit row later (above), one that never did is not bought.
          const sentAt = (row as { at?: number }).at ?? 0;
          const pending = String((row as { note?: string }).note ?? "").startsWith("sent") && Date.now() - sentAt < PENDING_BUY_MS;
          if ((row.ok || pending) && !(row as { add?: boolean }).add && !e.boughtMints?.has(row.mint)) (e.boughtMints ??= new Map()).set(row.mint, sentAt || Date.now());
          // Logged unconfirmed (ok: true, as a pending send is) and past the pending window: it may never have landed.
          // Kept bought until the first wallet read says (sync), as a live pending expiry would; an exit row below clears this.
          // startsWith: copy buys add their timing after the note.
          if (!pending && String(row.note ?? "").startsWith(PENDING_NOTE) && !(row as { add?: boolean }).add) (e.bootUnconfirmed ??= new Set()).add(row.mint);
          // Pending again, as live: if it never lands, the pending expiry in buyBlocked clears the bought mark too.
          if (pending && !(row as { add?: boolean }).add) e.pending.set(row.mint, sentAt);
          // A new entry (a copy may buy a coin again) starts its add count over, as live.
          // As live: a failed entry clears its resize. Not an add skip (noteAddSkip: skip: true; older rows by their note).
          if (!row.ok && !pending && !(row as { add?: boolean }).add && !(row as { skip?: boolean }).skip && !String(row.note ?? "").startsWith("skipped: add")) e.entryRatio?.delete(row.mint);
          if (row.ok && !(row as { add?: boolean }).add) {
            e.snipeAddBook?.delete(row.mint);
            // As live: its adds follow this entry's rule. Rows without sizedSol (7d07980..7e106ad builds;
            const sz = row as { sizedDownFrom?: number; sizedSol?: number; sizedBy?: SizedBy };
            // A low-cap entry under its ceiling logs sizedBy alone (ratio 1): its adds are still capped.
            const ratio = !sz.sizedDownFrom ? (sz.sizedBy ? 1 : 0) : sz.sizedSol != null ? sz.sizedSol / sz.sizedDownFrom : copySizeDownPct / 100;
            if (ratio > 0) (e.entryRatio ??= new Map()).set(row.mint, { ratio, by: sz.sizedBy ?? (String(row.note ?? "").includes("COPY_LOW_CAP") ? "low" : "down") });
            else e.entryRatio?.delete(row.mint);
            // As live (cleared at the buy's start): a wallet that sold while this buy was landing is still leaving.
            const started = (row as { startedAt?: number }).startedAt ?? (row as { at?: number }).at ?? 0;
            if (!((leftAt.get(row.mint) ?? 0) > started)) e.walletLeaving?.delete(row.mint);
          }
          const pendingAdd = (row as { add?: boolean }).add && row.note === PENDING_NOTE;
          // As live: a pending add after the position closed owns nothing (see orphanAdd in gateAndBuy).
          if (row.ok && !(pendingAdd && !e.ownBuys.has(row.mint))) {
            e.ownBuys.add(row.mint);
            // A buy from the last couple of minutes may still be landing after a restart: protect it too.
            if (row.at && Date.now() - row.at < BUY_MAY_LAND_MS) e.sentAt?.set(row.mint, row.at);
            const b = row as { tokens?: number; spentSol?: number; add?: boolean };
            // A snipe add that was not confirmed counts as nothing, as live (it may have been dropped).
            if (b.tokens && b.spentSol && !(b.add && row.note === PENDING_NOTE)) addOwn(e, row.mint, b.tokens, b.spentSol);
          }
          if ((row as { add?: boolean }).add) {
            // Every logged add was a try; only landed ones use up COPY_MAX_ADDS. Same counts as live.
            const book = addBook(e, row.mint);
            book.tries++;
            if (row.ok) {
              book.landed++;
              book.lastAt = row.at;
            }
          }
          const logged = (row as { rule?: string }).rule;
          const rule: Rule | undefined = logged === "scale" ? "copy" : (logged as Rule | undefined);
          if (rule) e.ruleOf.set(row.mint, rule);
          const from = (row as { copiedFrom?: string }).copiedFrom;
          if (from) e.copiedFromOf.set(row.mint, from);
          if (rule === "copy" && (row.ok || pending) && !(row as { add?: boolean }).add) setCopyCap(e, row.mint, (row as { capUsd?: number }).capUsd);
          continue;
        }
        // A landed full exit ends the bot's ownership; a landed trim reduces it.
        // Trims count confirmed or not: the bot lowered its share when it sent them, and a restart must agree.
        // A trim, or the first sell of a position an add landed on (partial): lowers the share, does not end it.
        const part = row as { partial?: boolean; addCost?: { tokens: number; sol: number }; signature?: string };
        if (part.partial) {
          // A runner trim: the kept share stays a runner after a restart, never trimmed again.
          if (row.reason === "runner trim") (e.runners ??= new Map()).set(row.mint, (row as { at?: number }).at ?? Date.now());
          // The first sell of a position an add landed on: what is left is the add's tokens at the add's own
          // cost (as leaveForAdd set live). That sell is booked: no pending entry for it may settle it again.
          if (part.addCost && part.addCost.tokens > 0) keepAddShare(e, row.mint, row.tokens ?? 0, part.addCost);
          else trimOwn(e, row.mint, row.tokens ?? 0);
          // Only that same sell: a desk sell of part of the coin must not wipe a bot exit still pending on it.
          if (part.signature && e.bootPending?.get(row.mint)?.signature === part.signature) e.bootPending.delete(row.mint);
        } else if (row.reason === "copy trim") {
          trimOwn(e, row.mint, row.tokens ?? 0);
          (e.walletLeaving ??= new Set()).add(row.mint); // as live: a restart must not re-allow copy adds
        }
        else if (row.reason && row.ok) {
          disown(e, row.mint, false);
          e.bootPending?.delete(row.mint);
        } else if (row.reason && row.note === PENDING_NOTE) {
          const p = row as { signature?: string; quotePnlSol?: number | null };
          e.bootPending?.set(row.mint, { reason: row.reason, pct: row.pct, pnlSol: p.quotePnlSol ?? null, signature: p.signature, at: row.at, symbol: row.symbol });
        }
        // As live: a desk buy's stop never counts toward the daily loss limit (ruleOf is its last buy row's rule).
        if (row.day === e.day && row.pnlSol != null && row.pnlSol < 0 && e.ruleOf.get(row.mint) !== "hand") e.lossToday += -row.pnlSol;
        if (row.day === e.day && row.pnlSol != null) e.pnlToday = (e.pnlToday ?? 0) + row.pnlSol;
      }
      bookQueued();
      void sync(e);
    })
    .catch(() => bookQueued());
  onTrade((t) => {
    const row = bigSellRow(t, bigHeld.get(t.mint), Date.now());
    if (row) appendJsonl(BIG_SELLS, { ...row, held: e.positions.has(t.mint), day: today() });
  });
    onCap((tick) => {
    if (tick.mayhem || !(tick.marketCapSol > 0)) return;
    const now = Date.now();
    const trail = e.trails.get(tick.mint) ?? [];
    // A held coin priced through another token: one absurd upward tick is held back until the next tick agrees
    // (within 2x of it), so a bad read cannot set a fake peak that arms the trail or hold. Drops always go through.
    const held = e.positions.get(tick.mint);
    if (held && quotedInOther(tick.mint)) {
      const last = trail.at(-1);
      if (fakeJump(last?.sol, tick.marketCapSol, now - (last?.t ?? 0))) {
        const confirmed = held.suspectSol != null && tick.marketCapSol < held.suspectSol * 2 && tick.marketCapSol > held.suspectSol / 2;
        if (!confirmed) {
          held.suspectSol = tick.marketCapSol;
          return;
        }
      }
      held.suspectSol = undefined;
    }
    trail.push({ t: now, sol: tick.marketCapSol });
    while (trail.length > 0 && trail[0]!.t < now - TRAIL_MS) trail.shift();
    e.trails.set(tick.mint, trail);
    const rec = e.rec.get(tick.mint);
    if (rec) addPoint(rec.points, now - rec.at, tick.marketCapSol);
    const pos = e.positions.get(tick.mint);
    if (pos) {
      pos.pct = changePct(pos.entry, tick.marketCapSol);
      pos.ticks = (pos.ticks ?? 0) + 1;
      if (pos.pct != null && (pos.peakPct == null || pos.pct > pos.peakPct)) {
        pos.peakPct = pos.pct;
        pos.peakAt = now;
      }
      void check(e, pos);
      maybeAddCopy(e, pos, tick.marketCapSol);
    }
  });
  e.timer = setInterval(() => {
    void sync(e);
    flushRecordings(e);
  }, SYNC_MS);
  // Copied wallets' txs pushed whole (COPY_TX_STREAM); the list follows the Wallets panel.
  setInterval(() => syncTxStream(e), STREAM_SYNC_MS).unref?.();
  setTimeout(() => syncTxStream(e), 1_000).unref?.();
  // After the log replay: a half-read book lacks the last switch and would count results from before it.
  void e.bookReady?.then(() => setInterval(() => autoCopyCheck(e), AUTO_COPY_CHECK_MS).unref?.());
  setInterval(() => void sweepIdle(e).catch(() => undefined), WATCH_ALL_SWEEP_MS).unref?.();
  // Wallets to try ranks from data/kol-trades.jsonl: this poll is all that writes it.
  // Age check a little under the interval: held.at is set when a poll ends, so a full KOL_FEED_MS skipped every other tick.
  if (process.env.GMGN_API_KEY?.trim()) setInterval(() => void kolFeed(KOL_FEED_MS - 5_000).catch(() => undefined), KOL_FEED_MS).unref?.();
  try {
    startCopy(e, saved, moved);
    void catchUpCopies(e).catch((err) => console.error("copy catch-up failed:", err instanceof Error ? err.message : err));
  } catch (err) {
    console.error("copy trading did not start:", err instanceof Error ? err.message : err);
  }
  // Price ticks drive take profit and stop loss; this clock drives the time stop on quiet coins.
  setInterval(() => {
    for (const pos of e.positions.values()) void check(e, pos);
  }, 1_000).unref?.();
  void sync(e);
}

export const BUY_MAY_LAND_MS = 120_000;
// An exit before the buy's real fill is read sells up to this much over the quoted tokens.
export const SETTLE_SLACK = 1.05;

/**
 * Swap a landed buy's quoted tokens and cost for what the tx really did, so exits sell exactly the
 * bot's tokens (Jupiter and multi-hop buys can get more or fewer than quoted). Logged for restarts.
 */
async function settleOwn(e: Engine, mint: string, signature: string, quotedTokens: number, quotedSol: number, epoch: number): Promise<void> {
  try {
    const tx = await rpcConnection().getParsedTransaction(signature, { maxSupportedTransactionVersion: 1, commitment: "confirmed" });
    if (!tx?.meta) return;
    const me = walletAddress();
    // The same fill math the desk's entry price uses (buyFill: token delta, SOL out minus the token
    // account's rent, which is a deposit).
    const view = txView(tx.transaction.message, tx.meta);
    const ataIndex = (tx.meta.postTokenBalances ?? []).find((b) => b.owner === me && b.mint === mint)?.accountIndex;
    const fill = buyFill(view, me, mint, ataIndex != null ? (view.keys[ataIndex] ?? "") : "");
    // Closed meanwhile (the copied wallet sold fast, a stop loss): nothing to correct. Also when it was closed
    // and bought again within the 2 s: this fill belongs to the closed position, not the new one.
    // A fill paid partly in a stablecoin (a route that drew on the wallet's USDC) has no SOL cost to book: keep the quote.
    if (!fill || fill.usd || !(fill.tokens > 0) || !e.own?.has(mint) || (e.ownEpoch?.get(mint) ?? 0) !== epoch) return;
    // How much worse our copy bought than the wallet it copied: our spend (no tip) per token over its price.
    const their = e.theirEntry?.get(mint);
    if (their) {
      e.theirEntry!.delete(mint);
      // The real spend from the fill, less the tip: AUTO_BUY_SOL overstates a pool buy by its slippage room.
      // The tip the buy sent; without one (an older buy), sized from the fill as feeFor would have.
      const tip = their.tipLamports ?? feeFor(fill.lamports / 1e9, false, DEFAULT_CU_LIMIT, settings()).tipLamports;
      const ours = Math.max(0, fill.lamports / 1e9 - tip / 1e9) / fill.tokens;
      const row = { kind: "entryGap", at: Date.now(), wallet: their.wallet, mint, gapPct: Number(((ours / their.solPerToken - 1) * 100).toFixed(2)) };
      appendLog(row);
      bookRow(e, { ...row, day: today() });
      setFillCap(e, mint, row.gapPct);
    }
    const dTokens = fill.tokens - quotedTokens;
    const dSol = fill.lamports / 1e9 - quotedSol;
    if (Math.abs(dTokens) < 1e-9 && Math.abs(dSol) < 1e-12) return;
    addOwn(e, mint, dTokens, dSol);
    appendLog({ kind: "own", at: Date.now(), mint, tokens: dTokens, sol: dSol });
  } catch {
    // keep the quote: close enough, and the next sync still caps at what the wallet holds
  }
}

export function addOwn(e: Engine, mint: string, tokens: number, sol: number): void {
  const own = e.own ??= new Map();
  const prev = own.get(mint) ?? { tokens: 0, sol: 0 };
  own.set(mint, { tokens: prev.tokens + tokens, sol: prev.sol + sol });
}

export function trimOwn(e: Engine, mint: string, sold: number): void {
  const prev = e.own?.get(mint);
  if (!prev || !(sold > 0)) return;
  const left = Math.max(0, prev.tokens - sold);
  e.own!.set(mint, { tokens: left, sol: prev.tokens > 0 ? (prev.sol * left) / prev.tokens : 0 });
}

/**
 * The bot no longer owns any of this coin (its position closed, or the coin left the wallet). A later
 * hand buy of it is then yours alone. log: written so a restart knows too.
 */
export function disown(e: Engine, mint: string, log = true): void {
  if (!e.ownBuys.has(mint) && !e.own?.has(mint)) return;
  e.ownBuys.delete(mint);
  e.own?.delete(mint);
  (e.ownEpoch ??= new Map()).set(mint, (e.ownEpoch.get(mint) ?? 0) + 1);
  if (log) {
    const row = { kind: "closed", at: Date.now(), mint };
    appendLog(row);
    // Live too, not only at the boot replay: a copy whose last sell was booked partial is whole now.
    bookRow(e, { ...row, day: today() });
  }
}

/** The bot's own coins (ownBuys) still in the wallet become positions; coins no longer held drop out. */
// Above the buy and its tip: the coin's token account rent (~0.002 SOL) and network fees.
const BUY_HEADROOM_SOL = 0.003;
// A missed wallet notification (socket reconnecting) must not leave a stale balance for long.
const SOL_STALE_MS = 5 * 60_000;

function refreshSol(e: Engine): void {
  // A read started before a rotation must not land as the new wallet's balance.
  let from: string;
  try {
    from = walletAddress();
  } catch {
    return;
  }
  void solBalance()
    .then((sol) => {
      if (walletAddress() === from) e.solBal = { sol, at: Date.now() };
    })
    .catch(() => undefined);
}

async function sync(e: Engine): Promise<void> {
  if (settings().autoBuy && (!e.solBal || Date.now() - e.solBal.at > SOL_STALE_MS)) refreshSol(e);
  if (e.syncing) return;
  e.syncing = true;
  try {
    const syncStart = Date.now();
    if (settings().live && (e.positions.size > 0 || e.copy.length > 0 || settings().autoBuy)) warmTrade();
    const list = await holdings();
    // Held = still in the wallet. A failed entry lookup must not drop a live position.
    const held = new Set(list.filter((h) => h.tokens > 0).map((h) => h.mint));
    e.walletMints = held;
    e.walletMintsAt = syncStart;
    // Unconfirmed buys from before the restart: not held and no position, so they never landed. Open to copies again.
    for (const m of e.bootUnconfirmed ?? []) if (!held.has(m) && !e.positions.has(m)) e.boughtMints?.delete(m);
    e.bootUnconfirmed = undefined;
    // Coin maps and the skip book: pruned once a minute, here only.
    if (syncStart - (e.coinsPrunedAt ?? 0) > 60_000) {
      e.coinsPrunedAt = syncStart;
      pruneCoinMaps(e, syncStart);
    }
    // Coins held that no bot buy explains: bought by hand (desk or any app). Stamped when one first shows up, so copies
    // leave it alone for HAND_SKIP_MS from then (a coin held for weeks is not re-stamped each sync). ponytail: a hand buy
    // and sell between two syncs is missed; desk buys are stamped at once (markHandTraded).
    const handNow = new Set(list.filter((h) => h.tokens > 0 && !e.ownBuys.has(h.mint) && !e.boughtMints?.has(h.mint) && !e.pending.has(h.mint) && !e.positions.has(h.mint)).map((h) => h.mint));
    for (const m of handNow) if (!e.handHeldPrev?.has(m)) markHandTraded(m, e);
    e.handHeldPrev = handNow;
    for (const h of list) {
      // Only coins the bot bought itself. A coin bought by hand with this wallet is never auto-sold (CJYe,
      // bought by hand, was time-stopped the moment its price became readable). The bot's own share when
      // known: its tokens (never more than the wallet holds) at its own cost.
      const own = e.own?.get(h.mint);
      if ((!h.entry && !(own && own.tokens > 0)) || h.tokens <= 0 || !e.ownBuys.has(h.mint)) continue;
      // Sold while this sync was reading the wallet: its list is stale for this coin.
      if ((e.closedAt.get(h.mint) ?? 0) >= syncStart) continue;
      if (own && !(own.tokens > 0)) {
        // Trimmed or sold down to nothing: what is left in the wallet is yours. A full exit that went
        // pending is booked now, as the coin leaving the wallet would have booked it.
        closePosition(e, h.mint);
        continue;
      }
      const tokens = own ? Math.min(h.tokens, own.tokens) : h.tokens;
      const entry = own && own.tokens > 0 ? own.sol / own.tokens : h.entry!;
      const pos = e.positions.get(h.mint);
      if (pos) {
        pos.entry = entry;
        pos.tokens = tokens;
        // The buy time found late (history lag at boot): the real clock from now on.
        if (pos.openedGuess && h.lastBuyAt) {
          pos.openedAt = h.lastBuyAt;
          delete pos.openedGuess;
        }
      } else {
        e.positions.set(h.mint, {
          mint: h.mint,
          symbol: h.symbol,
          entry,
          tokens,
          pct: null,
          peakPct: null,
          selling: false,
          retryAt: 0,
          // The real buy time, so a restart does not reset the time stop.
          openedAt: h.lastBuyAt || Date.now(),
          ...(h.lastBuyAt ? {} : { openedGuess: true }),
          loadedAt: Date.now(),
          rule: e.ruleOf.get(h.mint),
          copiedFrom: e.copiedFromOf.get(h.mint),
          pendingExit: e.bootPending?.get(h.mint),
        });
        e.bootPending?.delete(h.mint);
      }
    }
    const now = Date.now();
    for (const [mint, pos] of e.positions) {
      if (held.has(mint)) {
        pos.missingAt = undefined;
        continue;
      }
      if (pos.openedAt >= now - FRESH_MS) continue;
      // One wallet read without the coin can be RPC lag: it must be gone on two reads, MISSING_MS apart,
      // before it is booked and closed (a made-up loss could trip MAX_DAILY_LOSS_SOL).
      if (!pos.missingAt) {
        pos.missingAt = now;
        // Read again as soon as it can count, not at the next SYNC_MS: exits on a sold coin only fail.
        // One timer for every coin missing on this read; a sync still running then runs it right after.
        if (!e.recheckQueued) {
          e.recheckQueued = true;
          setTimeout(() => {
            e.recheckQueued = false;
            if (e.syncing) e.syncAgain = true;
            else void sync(e);
          }, MISSING_MS + 500).unref?.();
        }
        continue;
      }
      if (now - pos.missingAt < MISSING_MS) continue;
      // Gone with no exit of the bot's going out: booked from the last price, so today's P/L and the
      // daily loss limit count it. If a bot exit fired on it (its sell went out but the report failed),
      // it is that exit; otherwise it was sold by hand (pump.fun, Axiom, a desk sell not confirmed in
      // time). A confirmed desk sell closed its position already (bookManualSell).
      if (!pos.selling && !pos.pendingExit) {
        // ponytail: last tick, not the sale's price; read the sell tx when exact P/L matters.
        const known = pctKnown(e, pos);
        const pct = known ?? 0;
        // A bot exit only if its sell may have gone out: one that failed (a 429, no route) sold nothing, so
        // the coin leaving the wallet then is your sale.
        const bot = pos.exitFired && pos.exitFired !== "manual sell" && pos.exitMaybeSent;
        settle(e, pos, {
          reason: bot ? pos.exitFired! : "manual sell",
          pct,
          pnlSol: known == null ? null : (pos.entry * pos.tokens * pct) / 100,
          ok: true,
          note: bot ? "sold (the sell's own report failed): P/L estimated from the last price" : "sold outside the bot: P/L estimated from the last price",
        });
      }
      closePosition(e, mint);
    }
    for (const mint of e.pending.keys()) if (e.positions.has(mint)) e.pending.delete(mint);
    // A full exit pending at a restart whose coin has left the wallet landed: book it, so the daily
    // loss limit sees it. (One still held was handed to its rebuilt position above.)
    for (const [mint, p] of e.bootPending ?? []) {
      if (held.has(mint) || e.positions.has(mint)) continue;
      e.bootPending!.delete(mint);
      settle(e, { mint, symbol: p.symbol ?? mint.slice(0, 6) }, { ...p, ok: true, note: "sold, landed after the confirm timeout" });
      disown(e, mint);
    }
    // A bot coin no longer in the wallet (sold, or left without an exit record) is not the bot's any
    // more: buying it by hand later must not hand it to the auto exits. Buys still landing are kept.
    for (const mint of [...e.ownBuys]) {
      // A buy sent in the last ~2 minutes may still land (its blockhash lives ~90s): not gone yet.
      const landing = Date.now() - (e.sentAt?.get(mint) ?? 0) < BUY_MAY_LAND_MS;
      if (!held.has(mint) && !landing && !e.positions.has(mint) && !e.pending.has(mint) && !e.copyInFlight.has(mint)) disown(e, mint);
    }
    refreshHold(e);
  } catch {
    // RPC hiccup: keep the positions we have, try again next tick
  } finally {
    e.syncing = false;
    if (e.syncAgain) {
      e.syncAgain = false;
      void sync(e);
    }
  }
}

/**
 * When a coin launched: the earlier of when its create message arrived and DexScreener's pair
 * creation. PumpPortal can resend a create long after launch (XShop: launched 16:49, "created"
 * again at 17:33), which made a 45-minute-old coin look new.
 */
/** Why a copy of this name is skipped (COPY_NAME_WAVE_MAX), or null. A scan of the 6h archive in memory: no read. */
export function cloneWave(mint: string, symbol: string): string | null {
  const s = settings();
  if (!(s.copyNameWaveMax > 0)) return null;
  const count = nameWave(archiveRows(), mint, symbol, Date.now(), s.copyNameWaveMin * 60_000);
  return count >= s.copyNameWaveMax ? `${count} other ${symbol} coins in ${s.copyNameWaveMin} min (COPY_NAME_WAVE_MAX ${s.copyNameWaveMax})` : null;
}

export function launchedAt(row: { mint: string; ts: number }): number {
  return Math.min(row.ts, flowOf(row.mint)?.createdAt ?? Infinity);
}

/** Coins the tape must keep pricing: open positions and coins whose path is being recorded. */
export function refreshHold(e: Engine): void {
  const mints = [...new Set([...e.positions.keys(), ...e.rec.keys()])];
  holdMints(mints);
  if (!process.env.PUMPPORTAL_API_KEY?.trim()) return;
  const now = new Set(mints);
  for (const m of bigHeld.keys()) if (!now.has(m)) bigHeld.delete(m);
  let self: string[] = [];
  try {
    self = [walletAddress()];
  } catch {}
  for (const m of mints) {
    if (bigHeld.has(m)) continue;
    bigHeld.set(m, new Map());
    void bigHolders(m, self).then((h) => bigHeld.has(m) && bigHeld.set(m, h)).catch(() => undefined);
  }
}

/** Start recording a signalled coin's price for RECORD_MS (once per coin). */
export function startRecording(
  e: Engine,
  r: { mint: string; symbol: string; rule: Rule; capUsd: number; solUsd: number; wallet?: string },
): void {
  if (e.rec.has(r.mint) || e.rec.size >= RECORD_MAX) return;
  const now = Date.now();
  e.rec.set(r.mint, {
    mint: r.mint,
    symbol: r.symbol,
    rule: r.rule,
    at: now,
    capUsdAtSignal: Math.round(r.capUsd),
    solUsd: r.solUsd,
    bought: false,
    why: null,
    until: now + RECORD_MS,
    sampleMs: POINT_MS,
    points: [],
    ...(r.wallet ? { wallet: r.wallet } : {}),
  });
  refreshHold(e);
}


const KOL_FEED_MS = 60_000;
/** Write finished recordings to data/paths.jsonl (one line each) and stop pricing them. */
function flushRecordings(e: Engine): void {
  const now = Date.now();
  const done = [...e.rec.values()].filter((r) => now >= r.until);
  if (done.length === 0) return;
  const paths = e.paths ?? (e.paths = { written: 0, error: null });
  // A path ends on its coin's latest price, which a window's low/high can leave out.
  for (const r of done) {
    const tick = e.trails.get(r.mint)?.at(-1);
    const last = r.points.at(-1);
    if (tick && last && tick.t - r.at > last[0]) r.points.push([tick.t - r.at, tick.sol]);
  }
  let text: string;
  try {
    text = done.map((r) => JSON.stringify({ ...r, day: today() })).join("\n") + "\n";
  } catch (err) {
    text = "";
    paths.error = `could not serialize: ${err instanceof Error ? err.message : err}`;
  }
  for (const r of done) e.rec.delete(r.mint);
  if (text) {
    void appendText(PATHS, text).then((error) => {
      if (error) {
        paths.error = error;
        return;
      }
      paths.written += done.length;
      paths.error = null;
      paths.at = Date.now();
    });
  }
  try {
    refreshHold(e);
  } catch (err) {
    console.error("refreshHold failed:", err instanceof Error ? err.message : err);
  }
}



/** A held coin's market cap in USD from its last price tick (0 before the first). */
export function heldCapUsd(e: Engine, mint: string): number {
  return (e.trails.get(mint)?.at(-1)?.sol ?? 0) * solUsdNow();
}




// Sends per snipe add before giving up (each failed send can cost the fee and tip).
export const ADD_TRIES = 3;

export function addBook(e: Engine, mint: string): AddBook {
  const books = (e.snipeAddBook ??= new Map());
  let b = books.get(mint);
  if (!b) books.set(mint, (b = { landed: 0, tries: 0, inFlight: false }));
  return b;
}
// Skip reasons ("why did we miss X") are kept this long in memory.
const SKIP_KEEP_MS = 24 * 60 * 60_000;

// Per-coin bookkeeping outlives its position this long (late adds and fills land within seconds).
const COIN_KEEP_MS = 30 * 60_000;

/**
 * Drops per-coin entries the engine no longer needs, so a server running for days does not grow without
 * bound: add books, last exits and fill counts of coins closed over COIN_KEEP_MS ago, skip reasons older
 * than SKIP_KEEP_MS, and the quote-label cache once it is large. Run once a minute from sync().
 */
/**
 * A coin traded by hand from the main wallet: copies skip it for HAND_SKIP_MS (desk buys call this at once).
 */
export function markHandTraded(mint: string, e = engine(), log = true): void {
  if (!e) return;
  const prev = e.handTraded?.get(mint);
  (e.handTraded ??= new Map()).set(mint, Date.now());
  if (log && !(prev != null && Date.now() - prev < HAND_SKIP_MS)) appendLog({ kind: "hand", at: Date.now(), mint });
}

function pruneCoinMaps(e: Engine, now: number): void {
  for (const [m, at] of e.handTraded ?? []) if (now - at > HAND_SKIP_MS) e.handTraded!.delete(m);
  for (const [k, at] of e.heldEarlier ?? []) if (now - at > HAND_SKIP_MS) e.heldEarlier!.delete(k);
  // Not in the first minutes after a boot: the log replay restored these books before sync() rebuilt the
  // positions, and a coin still held must not lose its add count (COPY_MAX_ADDS) to an early prune.
  const booted = now - e.started > COIN_KEEP_MS;
  // Bought marks last a day: copies only take young coins (COPY_MAX_AGE_MIN), and boot rebuilds today's anyway.
  // COPY_MAX_AGE_MIN=0 (any age): kept while the server runs. ponytail: a restart still forgets days before today.
  for (const [m, at] of e.boughtMints ?? []) if (copyMaxAge(e) > 0 && now - at > 24 * 60 * 60_000) e.boughtMints!.delete(m);
  // Only pending buys need it: one that became a position, closed or failed leaves its entry behind.
  for (const m of e.landedBuys ?? []) if (!e.pending.has(m)) e.landedBuys!.delete(m);
  // An entry time only matters for SPLIT_ENTRY_MS (a missing one reads as an add); a sell-out for COPY_REENTRY_MIN.
  for (const [k, at] of e.copyEntryAt ?? []) if (now - at > SPLIT_ENTRY_MS) e.copyEntryAt!.delete(k);
  // COPY_FIRST_BUY_ONLY (no time limit): kept a day, then the history read (or copyBought) still finds the trade.
  // Probe-only holdings: a day, as the bought marks (copies take only young coins); a bait wallet never sells them.
  for (const [k, at] of e.copySmallOnly ?? []) if (now - at > 24 * 60 * 60_000) e.copySmallOnly!.delete(k);
  for (const [k, at] of e.copySoldOutAt ?? []) if (now - at > Math.min(settings().copyReentryMin, 24 * 60) * 60_000) e.copySoldOutAt!.delete(k);
  const gone = (m: string) => booted && !e.positions.has(m) && now - (e.closedAt.get(m) ?? 0) > COIN_KEEP_MS;
  for (const map of [e.snipeAddBook, e.lastExit, e.settling, addSkipNoted, e.runners]) for (const m of map?.keys() ?? []) if (gone(m)) map!.delete(m);
  for (const m of e.walletLeaving ?? []) if (gone(m)) e.walletLeaving!.delete(m);
  for (const [m, at] of e.closedAt) if (now - at > COIN_KEEP_MS && !e.positions.has(m)) e.closedAt.delete(m);
  if (quoteLabels.size > 1_000) quoteLabels.clear();
  for (const [m, at] of quoteTriedAt) if (now - at > QUOTE_RETRY_MS) quoteTriedAt.delete(m);
  for (const [m, v] of e.buySkips ?? []) if (now - (v.reasons.at(-1)?.at ?? v.created) > SKIP_KEEP_MS) e.buySkips!.delete(m);
}

/**
 * Copy adds: a copy at +COPY_ADD_PCT or more, at a new high, buys COPY_ADD_SOL more, up to COPY_MAX_ADDS
 * times: our own add to a copy that runs.
 */
function maybeAddCopy(e: Engine, pos: Position, capSol: number): void {
  const s = settings();
  // Copy adds off (COPY_ADD_PCT=0, the default): nothing to check on each tick.
  if (pos.rule !== "copy" || !s.autoBuy || !s.live || !(s.copyAddPct > 0 && s.copyMaxAdds > 0)) return;
  const [addPct, maxAdds, afterSec, gapSec] = [s.copyAddPct, s.copyMaxAdds, s.copyAddAfterSec, s.copyAddGapSec];
  const book = addBook(e, pos.mint);
  const since = book.lastAt != null ? Date.now() - book.lastAt : undefined;
  // The cheap gate first: almost every tick is not an add, and the wallet checks below scan the copy list.
  if (!snipeAddDue({ pct: pos.pct, peakPct: pos.peakPct, adds: book.landed, heldMs: Date.now() - pos.openedAt, sinceAddMs: since }, addPct, maxAdds, afterSec * 1000, gapSec * 1000)) return;
  // Never into a coin the copied wallet has started selling, or for a paused wallet (gateAndBuy would turn
  // each try away silently, on every new high).
  // Nor for a wallet you stopped copying (watch-only or removed) while its copy is open.
  if (!e.copy.some((c) => c.wallet === pos.copiedFrom && c.copy)) return;
  // Nor into a runner (or one being trimmed to): its exits are for the share kept, not new size.
  if ((e.runners?.has(pos.mint) || pos.runner?.state === "trimming" || e.walletLeaving?.has(pos.mint) || (pos.copiedFrom && copyPaused(e.copyBook, pos.copiedFrom, { lossSol: s.copyPauseLossSol, streak: s.copyPauseStreak }, today())))) return;
  const exit = pos.exitWanted ?? pos.pendingExit?.reason ?? pos.exitFired;
  const busy = pos.selling ? "a sell is going out" : pos.trimming ? "a trim is going out" : exit ? `an exit fired (${exit})` : e.buying ? "another buy is going out" : null;
  if (busy) return noteAddSkip(e, pos, capSol, busy);
  // At most COPY_MAX_ADDS landed adds, ADD_TRIES sends, and one in flight at a time (ticks arrive every
  // second).
  if (!addStart(book, maxAdds, ADD_TRIES)) return;
  // Going out: a later skip for the same reason is a new one, logged again.
  addSkipNoted.delete(pos.mint);
  void gateAndBuy(e, { mint: pos.mint, symbol: pos.symbol, warnings: [] }, { capUsd: capSol * solUsdNow(), change: pos.pct ?? 0, rule: "copy", devBuySol: 0, add: true, ...(s.copyAddSol > 0 ? { sol: String(s.copyAddSol) } : {}), ...(pos.copiedFrom ? { copiedFrom: pos.copiedFrom } : {}) }).then(
    (outcome) => {
      addEnd(book, outcome);
      // Turned away before the buy step (no log line of its own): say why, or "why no add" has no answer.
      if (outcome === false) noteAddSkip(e, pos, capSol, buyBlocked(pos.mint) ?? autoSizeProblem() ?? "another buy or check was going out, or SOL too low");
    },
    (err: unknown) => {
      addEnd(book, "failed"); // unknown: counted as a try, never as a landed add
      console.error(`${pos.rule} add failed:`, err instanceof Error ? err.message : err);
    },
  );
}

// Last add skip reason per coin: ticks come every second, so each reason is logged once, not per tick.
const addSkipNoted = new Map<string, string>();

/** A snipe add that was due and not sent, in the buy list and the log (as a skip: a restart counts no add from it). */
function noteAddSkip(e: Engine, pos: Position, capSol: number, why: string): void {
  if (addSkipNoted.get(pos.mint) === why) return;
  addSkipNoted.set(pos.mint, why);
  const skip: AutoBuy = { at: Date.now(), mint: pos.mint, symbol: pos.symbol, capUsd: capSol * solUsdNow(), change1m: pos.pct ?? 0, rule: pos.rule ?? "copy", copy: false, ok: false, note: `skipped: add due at +${Math.round(pos.pct ?? 0)}%, not sent: ${why}`, skip: true };
  e.buys = [skip, ...e.buys].slice(0, 20);
  appendLog({ kind: "buy", ...skip });
}

// A quote coin whose symbol lookup failed (or is going out) is not asked again for this long: every paired
// snipe considered asks, and each failed call would take a slot of GMGN's display budget from the page.
const QUOTE_RETRY_MS = 5 * 60_000;
const quoteTriedAt = new Map<string, number>();
// Quote mint -> its symbol, once GMGN has told us.
const quoteLabels = new Map<string, string>();

/**
 * Shared by both buy rules: limits, the holder gate (fails closed), the buy, the log line, and an
 * immediate position so exits protect it from the first tick. devBuySol 0 skips the "dev already
 * sold" check, which only means danger on a young coin.
 */
export async function gateAndBuy(
  e: Engine,
  row: { mint: string; symbol: string; warnings: string[] },
  info: {
    capUsd: number;
    change: number;
    rule: Rule;
    devBuySol: number;
    copiedAt?: number;
    /** For copies: the slot the copied trade was seen in, and where the gate's time went (age check, history read). */
    copySlot?: number;
    gateParts?: { ageMs: number; reentryMs: number };
    /** For copies: when our websocket told us about the copied trade (Date.now()). */
    seenAt?: number;
    /** For copies: the wallet copied, so only its sells and adds exit the position. */
    copiedFrom?: string;
    /** A snipe add: buys more of a coin the bot holds (it is already in `tried`). */
    add?: boolean;
    /** capUsd is DexScreener's (can lag): never judged low-cap. */
    capUnsure?: boolean;
    /** For snipes: the GMGN list the coin came from, logged with the buy. */
    source?: string;
    /** For snipes priced in another coin: its symbol, logged with the buy. */
    quote?: string;
    /** Buy size in SOL when it is not AUTO_BUY_SOL (the trend rule's TREND_BUY_SOL). */
    sol?: string;
  },
): Promise<false | "ok" | "failed"> {
  const mint = row.mint;
  const { capUsd } = info;
  const change1m = info.change;
  // Copies only wait for a buy being prepared, never for another rule's holder check. Copies and snipes do
  // not wait for another rule's holder check: neither has one, and a snipe skipped here waits a whole poll
  // (SNIPE_POLL_MS) on a coin seconds old. e.buying still keeps buys one at a time.
  if (buyBlocked(mint) || e.buying || (e.checking && info.rule !== "copy") || (!info.add && (info.rule === "copy" ? e.boughtMints?.has(mint) : e.tried.has(mint)))) return false;
  // AUTO_BUY_SOL above MAX_BUY_SOL: buy() would refuse every coin and mark each one tried. Stop here
  // instead (the page shows the hint). Manual buys are not affected. Rules with their own size (trend:
  // capped at MAX_BUY_SOL) pass their own size.
  if (info.sol == null && autoSizeProblem()) return false;
  // Last gate, only for coins that pass everything else: who holds it. Fails closed.
  // Copies skip it: the copied wallet already chose the coin, and every second of delay costs.
  const seen = e.risk.get(mint);
  if (info.rule === "copy") {
    // no holder gate. Right after a restart, wait for the log replay (milliseconds), or a paused wallet would
    // buy.
    await e.bookReady;
    // The await let other buys run: check again what the sync checks above checked, or two could both buy.
    if (buyBlocked(mint) || e.buying || (!info.add && e.boughtMints?.has(mint))) return false;
    const paused = info.copiedFrom ? copyPaused(e.copyBook, info.copiedFrom, { lossSol: settings().copyPauseLossSol, streak: settings().copyPauseStreak }, today()) : null;
    if (paused) {
      // Shown on the wallet's own line, not in the buy list or the file: a busy paused wallet would push out everything else.
      const c = e.copy.find((x) => x.wallet === info.copiedFrom);
      if (c) c.last = `paused, skipped ${row.symbol}`;
      appendJsonl(COPY_SKIPS, { at: Date.now(), day: today(), wallet: info.copiedFrom, mint, symbol: row.symbol, reason: `skipped ${row.symbol}: wallet paused (${paused})`, paused: true });
      const pauseKey = `${info.copiedFrom}:${today()}`;
      if (!(e.pauseLogged ??= new Set()).has(pauseKey)) {
        e.pauseLogged.add(pauseKey);
        appendLog({ kind: "copyPaused", at: Date.now(), wallet: info.copiedFrom, why: paused, mint });
      }
      return false;
    }
  } else if (seen && Date.now() - seen.at < HOLDER_TTL_MS) {
    if (seen.why !== "ok") return false;
  } else {
    e.checking = (e.checking ?? 0) + 1; // hold the slot while checking, so two ticks do not check (or buy) twice
    let why: string | null;
    let snap: HolderSnapshot | undefined;
    try {
      snap = await holderSnapshot(mint);
      why = holderMiss({ ...snap, devBuySol: info.devBuySol });
    } catch {
      why = "holder check unavailable";
    } finally {
      e.checking = Math.max(0, (e.checking ?? 1) - 1);
    }
    e.risk.set(mint, { why: why ?? "ok", at: Date.now(), snap });
    const rec = e.rec.get(mint);
    if (rec && why) rec.why = why;
    if (why || buyBlocked(mint) || (!info.add && e.tried.has(mint)) || e.buying) return false;
  }
  // What a buy costs: the spend plus the Sender tip (the entry the exits measure against).
  // A copy's size by its entry cap (COPY_LOW_CAP_*, COPY_SIZE_DOWN_*, see capSizedSol). Here, not in copySol: rechecks
  // and late copies pass through too.
  const s = settings();
  const base = info.sol ?? s.autoBuySol;
  const sized =
    info.rule === "copy"
      ? capSizedSol(Number(base), capUsd, { downAtUsd: s.copySizeDownAtUsd, downPct: s.copySizeDownPct, lowAtUsd: s.copyLowCapUsd, lowSol: s.copyLowCapSol }, { add: info.add, entry: e.entryRatio?.get(mint), capUnknowable: !!info.capUnsure || !mint.endsWith("pump") || quotedInOther(mint), solPriced: solUsdNow() > 0 })
      : { sol: Number(base) };
  const buySol = sized.by ? sized.sol.toFixed(3) : base;
  const sizedFrom = sized.by ? Number(base) : undefined;
  // Tip plus priority fee (Jupiter routes use more CU).
  const buyFee = feeFor(Number(buySol), false, DEFAULT_CU_LIMIT, s);
  const spentSol = spentFor(buySol, s);
  // Not enough SOL: skip it here. Sent, it fails on chain (fee paid) and marks the coin tried.
  // Balance unknown (not read yet): send as before.
  if (e.solBal && e.solBal.sol < spentSol + BUY_HEADROOM_SOL) {
    const note = `skipped: not enough SOL (${e.solBal.sol.toFixed(3)} in the wallet, a buy needs ${(spentSol + BUY_HEADROOM_SOL).toFixed(3)})`;
    const skip: AutoBuy = { at: Date.now(), mint, symbol: row.symbol, capUsd, change1m, rule: info.rule, ...(info.copiedFrom ? { copiedFrom: info.copiedFrom } : {}), copy: false, ok: false, note };
    // One line for a run of these, not twenty: the list keeps the buys that did happen.
    e.buys = [skip, ...(e.buys[0]?.note.startsWith("skipped: not enough SOL") ? e.buys.slice(1) : e.buys)].slice(0, 20);
    const c = info.copiedFrom ? e.copy.find((x) => x.wallet === info.copiedFrom) : undefined;
    if (c) c.last = `skipped ${row.symbol}: not enough SOL`;
    return false;
  }
  // A ticked desk buy of it is going out: that one takes the coin (copies skip it once it is sent).
  if (!info.add && deskOwning.has(mint)) return false;
  // A rotation started during the awaits above: its flat check counts on no buy starting after it (lib/rotate.ts).
  if (e.rotating) return false;
  e.buying = true;
  e.tried.add(mint);
  // A new entry starts with no adds used.
  if (!info.add) {
    e.snipeAddBook?.delete(mint);
    e.walletLeaving?.delete(mint);
    e.runners?.delete(mint);
  }
  // Already in the wallet and not the bot's: yours, held by hand. Exits then never sell beyond the bot's share.
  if (e.walletMints?.has(mint) && !e.ownBuys.has(mint)) (e.handHeld ??= new Set()).add(mint);
  // Whether the buy landed (or may still land): an add that bought nothing may try again.
  let landed = false;
  // The slot is freed once the tx is out, not after it lands (~0.5s, up to 20s): a second copy arriving
  // meanwhile is bought, not dropped. The coin counts as pending from then, so MAX_OPEN still holds.
  let holding = true;
  const release = () => {
    if (!holding) return;
    holding = false;
    e.buying = false;
  };
  // When this buy marked the coin bought (onSent): undone only if still ours.
  let boughtMark: number | undefined;
  const onSent = () => {
    // Spent now; the wallet notification re-reads the real balance once it lands.
    if (e.solBal) e.solBal.sol -= spentSol;
    if (!info.add) {
      // One time for both: the pending expiry clears only a bought mark set by this buy (at or before it).
      boughtMark = Date.now();
      e.pending.set(mint, boughtMark);
      (e.boughtMints ??= new Map()).set(mint, boughtMark);
    }
    e.sentAt?.set(mint, Date.now());
    release();
  };
  const buyStart = Date.now();
  botBuying.add(mint);
  try {
    // Mark the rule before buying: buy() can wait up to 20 s for confirmation, and a sync() during that
    // wait must create the position as a copy (or breakout...) with the right exits, not a plain one.
    e.ruleOf.set(mint, info.rule);
    if (info.copiedFrom) e.copiedFromOf.set(mint, info.copiedFrom);
    if (info.rule === "copy" && !info.add) setCopyCap(e, mint, capUsd);
    // Copies skip a coin whose price already ran COPY_MAX_GAP_PCT past what the copied wallet paid.
    // Not for our adds: they go out at +COPY_ADD_PCT, past that cap by design. Dropped too, or the add's
    // fill would be booked as the wallet's entry gap.
    if (info.add) e.theirEntry?.delete(mint);
    const their = info.copiedFrom && !info.add ? e.theirEntry?.get(mint) : undefined;
    const gap = (info.copiedFrom ? e.walletExits?.[info.copiedFrom]?.maxGapPct : undefined) ?? s.copyMaxGapPct;
    const maxPrice = their && their.wallet === info.copiedFrom ? copyMaxPrice(their, gap, s.copyGapFrom) : undefined;
    // An early read under it is closer to the price before the trade, so it was taken before that trade
    // showed on our RPC, and is read again; one above it (a sell behind the wallet, or a small buy that
    // barely moved the curve) is current, and used. Its price is the event's solAmount, already fee-free: no
    // fee taken off, or a read from before a buy that moved the curve under ~2.5% passes as current.
    const minPrice = their && their.wallet === info.copiedFrom ? their.solPerToken : undefined;
    // The tip feeFor will send, set before the buy: settleOwn can read the fill before buy() returns.
    if (their) their.tipLamports = buyFee.tipLamports;
    // COPY_MAX_LATE_MS: a copy whose gates (the tx read of an off-pump buy, the history read) ran this long
    // after we saw the wallet's trade is not sent. One comparison, nothing added to the buy path.
    const lateMs = info.copiedFrom && !info.add && info.seenAt ? buyStart - info.seenAt : 0;
    // Before the send: an add can fire while this entry is still confirming (onSent frees the buy slot). Undone in the
    // finally if it does not land, or at the pending expiry (buyBlocked) if it never confirms.
    if (!info.add && sized.rule) (e.entryRatio ??= new Map()).set(mint, { ratio: sized.sol / Number(base), by: sized.rule });
    else if (!info.add) e.entryRatio?.delete(mint);
    const lateLimit = s.copyMaxLateMs;
    let result: TradeResult =
      lateLimit > 0 && lateMs > lateLimit
        ? { ok: false, live: s.live, sent: false, error: `too late: ${lateMs}ms after we saw the wallet's trade (COPY_MAX_LATE_MS ${lateLimit}): not sent` }
        : await buy(mint, buySol, onSent, maxPrice, minPrice);
    if (their && result.tipLamports != null) their.tipLamports = result.tipLamports;
    // A late retry cannot overpay: COPY_MAX_GAP_PCT still caps the price. Not Jupiter's 429: its keyless
    // limit (0.5 RPS) is still shut this soon.
    for (const wait of [300, 700]) {
      if (result.sent || /^too late/.test(result.error ?? "") || !/\b429\b/.test(result.error ?? "") || /Jupiter/.test(result.error ?? "")) break;
      await new Promise((done) => setTimeout(done, wait));
      result = await buy(mint, buySol, onSent, maxPrice, minPrice);
    }
    // A copy that landed but failed on the price moving past the slippage allowed (result.slippage): one
    // retry at once, on a fresh read. Only with a price cap (COPY_MAX_GAP_PCT through maxPrice), so it cannot
    // chase, and only while still inside COPY_MAX_LATE_MS of the wallet's trade. Only after a failure: a buy
    // that lands is not slowed.
    const retryLate = lateLimit > 0 && info.seenAt ? Date.now() - info.seenAt > lateLimit : false;
    if (info.rule === "copy" && !info.add && result.sent && !result.ok && result.slippage && maxPrice != null && !retryLate) {
      const first = result.error;
      result = await buy(mint, buySol, undefined, maxPrice, minPrice);
      if (!result.ok) result = { ...result, error: `${result.error ?? "failed"} (retried once after: ${first})` };
    }
    // A pool buy, or a cashback curve buy (v2), spends its quote, under AUTO_BUY_SOL (the rest is slippage
    // room): the entry is built from what it spends, or the position starts down by the slippage until
    // settleOwn reads the fill (BULLY: 13%). A v3 curve buy reports the whole spend, as before.
    const paidSol = paidOf(result, spentSol, buySol);
    // Where a copy's time went: chain time to our websocket (chain time is whole seconds), our gates,
    // building the tx, Sender's ack, landing.
    const timing = info.seenAt
      ? {
          seenMs: info.copiedAt ? info.seenAt - info.copiedAt : null,
          gateMs: buyStart - info.seenAt,
          prepMs: result.prepMs ?? null,
          sendMs: result.prepMs != null && result.sendMs != null ? result.sendMs - result.prepMs : null,
          landMs: result.sendMs != null && result.landMs != null ? result.landMs - result.sendMs : null,
          // Slots from the copied trade to our confirmed buy: exact, where seenMs rounds chain time to the second.
          ...(info.copySlot && result.landSlot ? { slotsAfter: result.landSlot - info.copySlot } : {}),
          ...(info.gateParts ?? {}),
        }
      : undefined;
    const ms = (v: number | null | undefined) => (v == null ? "?" : `${Math.round(v)}ms`);
    const entry: AutoBuy = {
      at: Date.now(),
      ...(info.add ? {} : { startedAt: buyStart }),
      mint,
      symbol: row.symbol,
      capUsd,
      change1m,
      rule: info.rule,
      ...(info.add ? { add: true } : {}),
      ...(info.source ? { source: info.source } : {}),
      ...(info.quote ? { quote: info.quote } : {}),
      ...(info.copiedFrom ? { copiedFrom: info.copiedFrom } : {}),
      copy: row.warnings.includes("name reused"),
      ok: result.ok && result.sent,
      ...(result.sent && Number(result.tokens) > 0 ? { tokens: Number(result.tokens), spentSol: paidSol } : {}),
      note:
        (result.sent
          ? result.pending
            ? "sent, not confirmed yet"
            : result.ok
              ? `bought, landed in ${result.landMs}ms`
              : (result.error ?? "failed on chain")
          : (result.error ?? "not sent")) +
        (sizedFrom != null ? ` · size ${sizedFrom} to ${buySol} SOL (${sized.why})` : "") +
        (info.copiedAt ? ` (${((Date.now() - info.copiedAt) / 1000).toFixed(1)}s after ${"the copied wallet"}${timing && "slotsAfter" in timing ? `, ${timing.slotsAfter} slots` : ""})` : "") +
        (timing
          ? ` · seen ${timing.seenMs == null ? "?" : `${(timing.seenMs / 1000).toFixed(1)}s`} · gate ${ms(timing.gateMs)} · prep ${ms(timing.prepMs)} · send ${ms(timing.sendMs)} · land ${ms(timing.landMs)}`
          : ""),
      ...(timing ? { timing } : {}),
      ...(result.jupNoImpact ? { jupNoImpact: true } : {}),
      // The uncut size; named when only COPY_SIZE_DOWN resized (7d07980).
      ...(sizedFrom != null ? { sizedDownFrom: sizedFrom, sizedSol: sized.sol, sizedBy: sized.by } : sized.rule && !info.add ? { sizedBy: sized.rule } : {}),
      ...(their && result.solPerToken
        ? {
            gapAvgPct: Math.round((result.solPerToken / their.solPerToken - 1) * 1000) / 10,
            ...(their.postSolPerToken ? { gapPostPct: Math.round((result.solPerToken / their.postSolPerToken - 1) * 1000) / 10 } : {}),
          }
        : {}),
    };
    e.buys = [entry, ...e.buys].slice(0, 20);
    landed = result.sent && result.ok;
    // Failed on chain: not bought, so a later copy may still buy it.
    // Our own mark only: one set meanwhile by another buy of it stays.
    if (!info.add && !landed && !result.pending && e.boughtMints?.get(mint) === boughtMark) e.boughtMints?.delete(mint);
    // Graduated or foreign-quote coins will never buy here: remember, so the copied wallet's later
    // buys of the same coin do not retry (and log) every time.
    // Mayhem never changes: skip the coin for good. No route is often a coin too new to be indexed: skip it
    // for NO_ROUTE_WAIT_MS only, so the wallet's later buys of it are copied once Jupiter has it.
    if (!result.sent && /mayhem-mode (pool|coin)/.test(result.error ?? "")) e.cantBuy.add(mint);
    // A Jupiter route refused for impact or hops is as good as none for a while: asking again on every copy
    // signal would use up Jupiter's keyless limit that sells may need.
    else if (!result.sent && /no Jupiter route|Jupiter route moves the price|Jupiter route has/.test(result.error ?? "")) e.noRouteAt?.set(mint, Date.now());
    // Failed on chain: nothing was bought, so it is not pending (no MAX_OPEN slot, not "already held").
    // An add's own failure leaves the coin's pending entry alone: it belongs to the first buy (MAX_OPEN).
    if (result.sent && !result.ok && !result.pending && !info.add) e.pending.delete(mint);
    // Quote-only (PUMP_LIVE off) buys log as "paper", so going live later does not treat those coins
    // as already bought (restart reads "buy" rows into tried/ownBuys).
    appendLog({ kind: settings().live ? "buy" : "paper", ...entry, signature: result.signature });
    bookRow(e, { kind: settings().live ? "buy" : "paper", ...entry });
    if (result.sent) takeBuy(e, mint, row.symbol, result, paidSol, info);
  } finally {
    botBuying.delete(mint);
    release();
    // The one cleanup for this entry's resize: not landed (failed, refused or thrown; a pending send counts as landed)
    // and no position of the coin.
    if (!info.add && !landed && !e.positions.has(mint)) e.entryRatio?.delete(mint);
  }
  return landed ? "ok" : "failed";
}

/**
 * A desk buy with its stop loss box ticked: once it lands the bot owns it, with HAND_STOP_LOSS_PCT as its only exit.
 * Tokens you held before stay yours. A coin the bot already holds, or a buy not confirmed, is left to you as before.
 */
export async function ownDeskBuy(mint: string, symbol: string, sol: string, run: () => Promise<TradeResult>): Promise<TradeResult> {
  const e = engine();
  const noStop = (r: TradeResult, why: string) => (r.sent || !r.live ? { ...r, note: [r.note, `no stop loss: ${why}`].filter(Boolean).join(" · ") } : r);
  // Copies skip the coin from the click (their skip is logged, before any paid read); a buy never sent takes the
  // stamp back, so a refusal does not keep copies off it for a day.
  const go = async () => {
    const before = e?.handTraded?.get(mint);
    markHandTraded(mint, e, false);
    const r = await run();
    if (r.sent) appendLog({ kind: "hand", at: Date.now(), mint });
    else if (e?.handTraded) {
      if (before == null) e.handTraded.delete(mint);
      else e.handTraded.set(mint, before);
    }
    return r;
  };
  if (!e) return noStop(await go(), "the bot is off");
  // The bot holds it, or a buy of it (a copy, another desk buy) is still going out: this one stays yours.
  const busy = () => botHolds(e, mint);
  if (busy()) return noStop(await go(), "the bot already holds or is buying this coin");
  deskOwning.add(mint);
  const startedAt = Date.now();
  let result: TradeResult;
  try {
    result = await go();
  } finally {
    deskOwning.delete(mint);
  }
  if (!result.live) return noStop(result, "quote only (PUMP_LIVE off)");
  if (!result.sent || !result.ok) return result;
  if (!(Number(result.tokens) > 0)) return noStop(result, "no token count in the result");
  // Cost as gateAndBuy counts it, so the stop measures from the same entry a bot buy would.
  const paidSol = paidOf(result, spentFor(sol), sol);
  const take = (r: TradeResult) => {
    // Always: the wallet list may predate a buy made elsewhere seconds ago. Exits then never sell past this buy's share.
    (e.handHeld ??= new Set()).add(mint);
    e.ruleOf.set(mint, "hand");
    // Logged as a buy so a restart owns it again (boot reads rule and share from this row).
    const row: AutoBuy = { at: Date.now(), startedAt, mint, symbol, capUsd: 0, change1m: 0, rule: "hand", copy: false, ok: true, tokens: Number(r.tokens), spentSol: paidSol, note: `desk buy with a ${settings().handStopLossPct}% stop, ${r.landMs != null ? `landed in ${r.landMs}ms` : "landed after the confirm timeout"}` };
    e.buys = [row, ...e.buys].slice(0, 20);
    appendLog({ kind: "buy", ...row, signature: r.signature });
    takeBuy(e, mint, symbol, r, paidSol, { rule: "hand" });
  };
  if (!result.pending) {
    take(result);
    return result;
  }
  // Not confirmed in time: watch it, and take it once it lands (settleOwn then reads the real fill).
  const watch = async () => {
    const fate = await exitFate({ reason: "manual sell", pct: 0, pnlSol: null, signature: result.signature, at: startedAt });
    if (fate === "waiting") return void setTimeout(() => void watch(), 5_000).unref?.();
    if (fate === "landed" && !busy()) return take({ ...result, pending: false });
    // Said where the stop was promised: the desk's buy list.
    const why = fate === "landed" ? "landed, but the bot holds or is buying this coin now" : "the buy did not land";
    e.buys = [{ at: Date.now(), mint, symbol, capUsd: 0, change1m: 0, rule: "hand" as const, copy: false, ok: false, note: `stop loss not set: ${why}` }, ...e.buys].slice(0, 20);
  };
  void watch();
  return { ...result, note: [result.note, "stop loss set once it lands"].filter(Boolean).join(" · ") };
}

/** No entry found: refused, not guessed. Tokens bought after stay yours. */
export async function stopHeld(mint: string): Promise<string | null> {
  const e = engine();
  if (!e) return "auto mode is off (AUTO_EXIT=1 needed)";
  const busy = () => botHolds(e, mint);
  if (busy()) return "the bot already holds or is buying this coin";
  const h = (await holdings()).find((x) => x.mint === mint);
  if (!h || !(h.tokens > 0)) return "not in the wallet";
  if (!(h.entry != null && h.entry > 0)) return "no entry price found on chain, so no stop to measure from";
  // A copy may have started while the wallet was read.
  if (busy()) return "the bot already holds or is buying this coin";
  const spentSol = h.tokens * h.entry;
  e.ruleOf.set(mint, "hand");
  e.ownBuys.add(mint);
  addOwn(e, mint, h.tokens, spentSol);
  markHandTraded(mint, e);
  // Logged as a buy so a restart owns it again, as a ticked desk buy is.
  const row: AutoBuy = { at: Date.now(), mint, symbol: h.symbol, capUsd: 0, change1m: 0, rule: "hand", copy: false, ok: true, tokens: h.tokens, spentSol, note: `stop set on a coin bought elsewhere: the whole balance at the chain's entry, ${settings().handStopLossPct}% stop` };
  e.buys = [row, ...e.buys].slice(0, 20);
  appendLog({ kind: "buy", ...row });
  void sync(e);
  return null;
}

/** A buy's cost (tip included): a pool or curve buy's quote spend when it reports one, else the whole spend. */
function paidOf(result: TradeResult, spentSol: number, buySol: string): number {
  return (result.venue === "pool" || result.venue === "curve") && Number(result.sol) > 0 ? Number(result.sol) + (result.tipLamports != null ? result.tipLamports / 1e9 : spentSol - Number(buySol)) : spentSol;
}

/** Desk buys with the stop box ticked that are still going out: a second one, or a copy, must not take the coin meanwhile. */
const deskOwning = new Set<string>();
/** Coins a bot buy (gateAndBuy) is sending: not in e.pending until it is out, so a ticked desk buy checks this too. */
const botBuying = new Set<string>();

/** The bot holds the coin or a buy of it is going out: a desk stop must not take it. */
function botHolds(e: Engine, mint: string): boolean {
  return e.ownBuys.has(mint) || e.positions.has(mint) || e.pending.has(mint) || deskOwning.has(mint) || botBuying.has(mint);
}

/** A buy's whole spend: size, tip and priority fee (CU price is µlamports per CU, at the default limit). */
function spentFor(sol: string, s = settings()): number {
  const fee = feeFor(Number(sol), false, DEFAULT_CU_LIMIT, s);
  return Number(sol) + (fee.tipLamports + (fee.cuPrice * DEFAULT_CU_LIMIT) / 1e6) / 1e9;
}

/** A sent buy: the coin becomes the bot's (own share, settle, position) once it landed. */
function takeBuy(e: Engine, mint: string, symbol: string, result: TradeResult, paidSol: number, info: { rule: Rule; add?: boolean; copiedFrom?: string }): void {
  const rec = e.rec.get(mint);
  if (rec) rec.bought = true;
  // Only a buy that landed (or may still land) makes the coin the bot's. One that failed on chain
  // bought nothing: owning it would let exits sell tokens you bought by hand.
  // A pending add on a position that closed meanwhile owns nothing: re-owning the coin with no own share
  // would let sync() take the whole wallet balance, your hand-bought tokens too, as the bot's.
  const orphanAdd = Boolean(info.add && result.pending && !e.ownBuys.has(mint));
  if (result.ok && !orphanAdd) e.ownBuys.add(mint);
  // An add not confirmed yet changes nothing: if it is dropped, a raised entry and share would be made up.
  // (If it lands after all, its tokens count as yours: never sold by the bot. The safe side.)
  if (result.ok && Number(result.tokens) > 0 && !(info.add && result.pending)) {
    addOwn(e, mint, Number(result.tokens), paidSol);
    // Once it has landed, replace the quote with what really arrived.
    // 2 s later: right after a buy the RPC is busiest (sync, subscriptions), and a stop loss sell may
    // need it at once (ANTH's first sell hit a 429 0.2 s after the buy). The quote is close until then;
    // an exit before it lands sells with SETTLE_SLACK (see check()).
    if (result.signature && result.ok && !result.pending) {
      const sig = result.signature;
      // Quoted tokens per coin whose fill is not read yet: a snipe and its add each count their own, and
      // an exit's slack covers only these, not tokens whose fill is already known.
      const settling = (e.settling ??= new Map());
      const quoted = Number(result.tokens);
      settling.set(mint, (settling.get(mint) ?? 0) + quoted);
      const done = () => {
        const left = (settling.get(mint) ?? 0) - quoted;
        if (left > 1e-6) settling.set(mint, left);
        else settling.delete(mint);
      };
      const epoch = e.ownEpoch?.get(mint) ?? 0;
      setTimeout(() => void settleOwn(e, mint, sig, Number(result.tokens), paidSol, epoch).finally(done), 2_000).unref?.();
    }
  }
  if (result.ok && !info.add) {
    e.pending.set(mint, Date.now());
    if (result.pending) e.landedBuys?.delete(mint);
    else (e.landedBuys ??= new Set()).add(mint);
  }
  // Protect it now: entry from the quote (spend plus tip over tokens); sync() swaps in the chain figure.
  const tokens = Number(result.tokens);
  const held = e.positions.get(mint);
  if (info.add && held && result.ok && !result.pending) {
    // Only adds that land while an exit sell is out are left behind as their own share (leaveForAdd),
    // summed when two do. An add before the exit leaves with the rest: no cost kept, nothing stale later.
    const duringExit = held.selling || held.pendingExit != null;
    const prior = duringExit && held.addAfterExit ? held.addCost : undefined;
    held.addCost = duringExit ? { tokens: (prior?.tokens ?? 0) + Number(result.tokens), sol: (prior?.sol ?? 0) + paidSol } : undefined;
    // The peak price stays what it was, re-measured from the new entry: the old peak % against the new entry
    // would make the trail sell at once, and clearing it let a drop right after the add ride down to the stop
    // loss. The time stop starts over, or one already past its window would sell on the first tick under
    // +TIME_STOP_MIN_PCT.
    const peakPrice = held.peakPct != null ? held.entry * (1 + held.peakPct / 100) : null;
    const own = e.own?.get(mint);
    if (own && own.tokens > 0) {
      held.entry = own.sol / own.tokens;
      held.tokens = own.tokens;
    }
    held.pct = null;
    held.peakPct = peakPrice != null && held.entry > 0 ? (peakPrice / held.entry - 1) * 100 : null;
    // openedAt stays; only the time stop restarts.
    held.timeStopFrom = Date.now();
    if (held.exitFired) {
      // An exit fired while the add was landing: the add's tokens leave with the rest.
      held.addAfterExit = held.selling || held.pendingExit != null;
      held.exitWanted ??= held.exitFired;
    }
    refreshHold(e);
  } else if (result.ok && !result.pending && tokens > 0) {
    e.positions.set(mint, {
      mint,
      symbol,
      // What it spent (a pool buy spends its quote, under AUTO_BUY_SOL), or it opens ~13% down (BULLY).
      entry: paidSol / tokens,
      tokens,
      pct: null,
      peakPct: null,
      selling: false,
      retryAt: 0,
      openedAt: Date.now(),
      // Only a SOL curve coin is priced on every trade; a paired (hop, Jupiter) or pool coin by a poll.
      slowPrice: result.venue !== "curve",
      rule: info.rule,
      copiedFrom: info.copiedFrom,
      // An add whose position closed while it landed: its tokens leave the way the position did.
      // Its exit is unknown after a restart (lastExit is in memory only): "late add", not a made-up stop loss.
      exitWanted: info.add ? (e.lastExit?.get(mint) ?? "late add") : undefined,
    });
    refreshHold(e);
  }
  void sync(e);
}




export function exitOnSignal(): void {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => setTimeout(() => process.exit(0), 1_500));
  }
}

/** Starts the engine when AUTO_EXIT=1. Safe to call on every request. */
export function startAuto(): void {
  engine();
}

/** Look again now, so a fresh buy becomes a position within a second instead of up to SYNC_MS. */
export function resync(): void {
  const e = engine();
  if (e) void sync(e);
}

/** Why Main must not send this coin now: a bot sell of it is going out or pending, and the send would race it. */
export function handOffBlocked(mint: string): string | null {
  const pos = engine()?.positions.get(mint);
  return pos && (pos.selling || pos.trimming || pos.pendingExit) ? "the bot is selling this coin: send it once that sell settles" : null;
}

/**
 * Main sent `sent` tokens of this coin to one of our extra wallets (confirmed). All of the bot's share: its position
 * closes without a sale booked (nothing was sold, so no P/L and no daily loss), the bot stops owning it (sent back it
 * is a hand coin) and copies skip it. Part of it: the bot's share shrinks by that much and the rest keeps its exits.
 */
export function handOff(mint: string, sent: number): void {
  const e = engine();
  if (!e) return;
  const pos = e.positions.get(mint);
  const share = e.own?.get(mint)?.tokens ?? pos?.tokens ?? 0;
  if (pos && sent < share * 0.999) {
    trimOwn(e, mint, sent);
    void sync(e);
    return;
  }
  // handOffBlocked kept a pending exit out, so closePosition books nothing.
  closePosition(e, mint);
  markHandTraded(mint, e);
}

/** AUTO_BUY_SOL above MAX_BUY_SOL makes every auto buy fail. Null when the sizes fit. */
export function autoSizeProblem(): string | null {
  const s = settings();
  // buy() takes digits only: ".25" would throw on every coin and mark each one tried.
  if (!/^\d+(\.\d+)?$/.test(s.autoBuySol)) return `AUTO_BUY_SOL (${s.autoBuySol}) must be written like 0.25, so every auto buy would be refused`;
  return Number(s.autoBuySol) > Number(s.maxBuySol)
    ? `AUTO_BUY_SOL (${s.autoBuySol}) is above MAX_BUY_SOL (${s.maxBuySol}), so every auto buy would be refused`
    : null;
}

/** Why a new buy is refused under the limits, or null. */
/** What MAX_OPEN counts: positions plus buys still going out. Read-only: buyBlocked clears the stale marks. */
function openCount(e: Engine): number {
  const after = Date.now() - PENDING_BUY_MS;
  // Desk buys with a stop loss are yours: they do not use up the bot's slots.
  const bots = [...e.positions.values()].filter((p) => p.rule !== "hand").length;
  return bots + [...e.pending].filter(([m, at]) => at >= after && !e.positions.has(m) && e.ruleOf.get(m) !== "hand").length;
}

export function buyBlocked(mint: string): string | null {
  const e = engine();
  if (!e) return null;
  const s = settings();
  if (e.day !== today()) {
    e.day = today();
    e.lossToday = 0;
    e.pnlToday = 0;
  }
  if (e.rotating) return "auto: moving the bot to a new wallet: new buys resume once open positions close and it is done";
  if (e.lossToday >= s.maxDailyLossSol) {
    return `auto: daily loss limit hit (${e.lossToday.toFixed(3)} of ${s.maxDailyLossSol} SOL). Buying resumes tomorrow`;
  }
  const now = Date.now();
  for (const [m, at] of e.pending) {
    if (at >= now - PENDING_BUY_MS) continue;
    e.pending.delete(m);
    // A confirmed buy keeps its mark: sold by hand before sync made it a position (.dog, 9 s), it was still bought,
    // and a copy of another wallet must not buy it again.
    if (e.landedBuys?.delete(m)) continue;
    // Never became a position and the wallet holds none: it did not land, so a later copy may still buy it.
    // Held but no position yet (a slow land, sync not caught up): still bought.
    // Only a wallet read started after the send can say so: a stale one (sync slow or failing) keeps the mark.
    // Only a mark set by this buy or before it: a later one (a newer buy) stays.
    if (!e.positions.has(m) && (e.walletMintsAt ?? 0) > at + 5_000 && !e.walletMints?.has(m) && (e.boughtMints?.get(m) ?? Infinity) <= at) e.boughtMints?.delete(m);
    // Its resize too, once no position came of it.
    if (!e.positions.has(m)) e.entryRatio?.delete(m);
  }
  const open = openCount(e);
  if (open >= s.maxOpen && !e.positions.has(mint)) {
    return `auto: ${open} positions open, the limit is ${s.maxOpen}`;
  }
  return null;
}

/** The stop a position sells at, % down, for the desk's chart. Null: at 100 or wider it never fires. */
function positionStopPct(e: Engine, p: Position): number | null {
  const s = settings();
  const pct = e.runners?.has(p.mint) ? RUNNER_STOP_PCT : p.rule === "copy" ? s.copyStopLossPct : p.rule === "hand" ? s.handStopLossPct : s.stopLossPct;
  return pct < 100 ? pct : null;
}

export function autoStatus() {
  const s = settings();
  const e = engine();
  return {
    on: Boolean(e),
    autoBuy: Boolean(e) && s.autoBuy,
    autoBuySol: s.autoBuySol,
    buys: e?.buys ?? [],
    watching: e?.watching ?? null,
    copy: (e?.copy ?? []).map(({ sub: _sub, ...c }) => ({
      ...c,
      name: pumpName(c.wallet) ?? null,
      x: walletX(c.wallet),
      book: e?.copyBook.wallets.get(c.wallet) ?? null,
      paused: e ? copyPaused(e.copyBook, c.wallet, { lossSol: s.copyPauseLossSol, streak: s.copyPauseStreak }, today()) : null,
      timeStopSec: e ? (walletTimeStop(e, c.wallet) ?? null) : null,
      // The desk's own value (0 = off on purpose), for the prompt: null = none set there (the .env one, if any, applies).
      deskTimeStopSec: e?.walletExits?.[c.wallet]?.timeStopSec ?? null,
      // Its own trail (desk), or null = COPY_TRAIL's.
      trailStartPct: e?.walletExits?.[c.wallet]?.trailStartPct ?? null,
      trailGivebackPct: e?.walletExits?.[c.wallet]?.trailGivebackPct ?? null,
      runnerPct: e?.walletExits?.[c.wallet]?.runnerPct ?? 0,
      // What really sells its copies, and its price gap limit: for the setup deck.
      exits: e ? resolvedCopyExits(s, e.walletExits?.[c.wallet], walletTimeStop(e, c.wallet)) : null,
      maxGapPct: e?.walletExits?.[c.wallet]?.maxGapPct ?? s.copyMaxGapPct,
      // The desk's own values: null = none set there (the .env one applies).
      deskMaxGapPct: e?.walletExits?.[c.wallet]?.maxGapPct ?? null,
      deskMinAgeSec: e?.walletExits?.[c.wallet]?.minAgeSec ?? null,
      deskMinWalletSol: e?.walletExits?.[c.wallet]?.minWalletSol ?? null,
      autoCopy: Boolean(e?.walletExits?.[c.wallet]?.autoCopy),
      // Its paper round trips of the last 24 h: the Live feed's wallet form.
      paperDay: e?.copyBook ? paperDayAvg(e.copyBook, c.wallet, Date.now()) : null,
    })),
    copyErrors: e?.copyErrors ?? [],
    // Null when it is not in use, or nothing is copied for it to follow.
    txStream: s.copyTxStream && s.heliusKey && e?.copy.some((c) => c.copy && !c.disabled) ? streamUp() : null,
    txStreamDrops: streamDrops(),
    copyStopLossPct: s.copyStopLossPct,
    copyDeck: { holdPct: s.copyHoldPct, holdGivebackPct: s.copyHoldGivebackPct, heldTrailPct: s.copyTrail ? heldTrailPct(s.copyHoldPct) : null, minWalletSol: s.copyMinWalletSol, timeStopMaxCapUsd: s.copyTimeStopMaxCapUsd },
    copyMinCapUsd: s.copyMinCapUsd,
    copyMaxCapUsd: s.copyMaxCapUsd,
    copyMinAgeSec: s.copyMinAgeSec,
    copyTrail: s.copyTrail,
    copyTimeStopMaxCapUsd: s.copyTimeStopMaxCapUsd,
    copyRecheckSec: e?.copyRecheckSec ?? 0,
    copyMaxAgeMin: copyMaxAge(e),
    recording: e?.rec.size ?? 0,
    paths: e?.paths ?? null,
    rpc: rpcCounts(),
    setup: describeSettings({ ...s, copyMaxAgeMin: copyMaxAge(e) }, Boolean(e?.copy.some((c) => c.copy))),
    sizeProblem: autoSizeProblem(),
    copyOn: Boolean(e?.copy.some((c) => c.copy)),
    takeProfitPct: s.takeProfitPct,
    stopLossPct: s.stopLossPct,
    handStopLossPct: s.handStopLossPct,
    trailStartPct: s.trailStartPct,
    trailGivebackPct: s.trailGivebackPct,
    timeStopSec: s.timeStopSec,
    timeStopMinPct: s.timeStopMinPct,
    maxOpen: s.maxOpen,
    maxDailyLossSol: s.maxDailyLossSol,
    lossToday: e?.lossToday ?? 0,
    // Booked today plus what the open positions are up or down at their live P/L (before sell fees).
    pnl: {
      today: e && e.day === today() ? (e.pnlToday ?? 0) : 0,
      open: e ? [...e.positions.values()].reduce((sum, p) => sum + (p.pct == null ? 0 : (p.entry * p.tokens * p.pct) / 100), 0) : 0,
    },
    positions: e
      ? [...e.positions.values()].map((p) => ({
          ...p,
          // Never priced since this process took it on: its stop loss is blind. An add resets pct, not ticks.
          // ponytail: a feed that dies after one tick is not caught (ticks only come on a change); add a priced-at heartbeat if one does.
          unpricedMs: p.ticks ? 0 : Date.now() - (p.loadedAt ?? p.openedAt),
          adds: e.snipeAddBook?.get(p.mint)?.landed ?? 0,
          held: Boolean(e.timeHeld?.has(p.mint)),
          stopPct: positionStopPct(e, p),
          capUsd: heldCapUsd(e, p.mint),
          // j7tracker launch, vamp of an older coin: empty until read.
          tags: coinTags(p.mint, p.symbol) ?? [],
        }))
      : [],
    exits: e?.exits ?? [],
    // Desk switches (Settings tab): each rule as .env has it, and whether the desk turned it off.
    switches: switchStates(),
    senderRegion: senderRegion(),
    // Reads (and websockets) move only on a restart, sends at once: the Settings tab says when a restart would move them.
    restartMovesReads: restartMovesReads(),
    buying: deckBuying({
      autoBuy: Boolean(e) && s.autoBuy,
      live: s.live,
      // As buyBlocked: a new UTC day starts at 0, before the first buy or exit resets it.
      lossToday: e?.day === today() ? e.lossToday : 0,
      maxDailyLossSol: s.maxDailyLossSol,
      sizeProblem: autoSizeProblem(),
      open: e ? openCount(e) : 0,
      maxOpen: s.maxOpen,
      copyAdds: s.copyAddPct > 0 && s.copyMaxAdds > 0,
    }),
  };
}
