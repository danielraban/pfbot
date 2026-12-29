// Exits: the per-tick exit check, copy trims and runners, settling a sell, and booking desk sells against the bot's share.
import { appendLog, engine, type Engine, logExit, type PendingExit, type Position, today } from "./auto-engine";
import { settings } from "./env";
import { addOwn, bookRow, BUY_MAY_LAND_MS, disown, MANUAL_LEFT_MS, PENDING_MS, PENDING_NOTE, refreshHold, RETRY_MS, SETTLE_SLACK, trimOwn } from "./auto";
import { heldAfterSell, rpcConnection, sell } from "./trade";
import { deskShare, EXIT_SLIP_STEPS, exitSlippage, pctKnown, pctNow, ruleExits } from "./auto-pure";
import { exitReason, type ExitReason, graceStop, redExitDue, heldExits, heldFloorHit, ownTrailExits, freeTrimDue, peakLogDue, type RunnerState, runnerStep, sellFate } from "./cost";
import { walletRunner } from "./auto-wallets";
import { coinTags } from "./tape";
import { J7_TAG } from "./launches";

export const TRIM_RETRY_MS = 5_000;


/** The runner trim sold nothing for good: this position takes its normal exits (a full sell), never a runner. */
export function runnerFail(pos: Position): void {
  pos.runner = { state: "failed", at: Date.now() };
}

/** The runner trim sold its share: what is left of the copy now takes only the runner exits. */
export function runnerOn(e: Engine, pos: Position): void {
  pos.runner = undefined;
  (e.runners ??= new Map()).set(pos.mint, Date.now());
}

/** The free trim sold nothing: this copy keeps its exits, and is not trimmed again (until a restart). Slippage fails
 * are sent again first, FREE_SLIP_TRIES in all (trim). */
export function freeFail(pos: Position): void {
  pos.free = { state: "failed", at: Date.now() };
}

/** The free trim sold its share: what is left is held (trail from its peak, back at entry, stop loss). */
function freeOn(e: Engine, pos: Position): void {
  pos.free = undefined;
  // Closed while the trim was out: no hold row, or a later rebuy of the coin would start held.
  if (e.positions.get(pos.mint) !== pos) return;
  (e.freed ??= new Set()).add(pos.mint);
  timeHold(e, pos.mint, Math.max(pos.peakPct ?? 0, e.timeHeld?.get(pos.mint) ?? 0), "free");
}

/** A trim that sold nothing, a retry included (whose result no caller sees). */
function trimFailed(pos: Position, reason: "stall trim" | "runner trim" | "free trim"): void {
  if (reason === "runner trim") runnerFail(pos);
  if (reason === "free trim") freeFail(pos);
}

// COPY_RED_EXIT: a wallet sell seen this long before our copy opened still counts (a copy lands in ~1-2 s, a slow one in ~90).
const RED_PENDING_MS = 120_000;

// A copy's runner: sold at this % down from the entry, or this long after the rest was sold, if the wallet has not sold.
// ponytail: fixed for every wallet; per-wallet knobs if a second wallet's runner needs other numbers.
export const RUNNER_STOP_PCT = 30;

export const RUNNER_MAX_SEC = 600;

export const RUNNER_TRIM_STUCK_MS = 30_000;

// A free trim that fails on slippage is sent again on later checks, this many times in all (each costs a network fee).
const FREE_SLIP_TRIES = 3;

/** Sell `share` of a snipe position that stalled, keeping the rest open; its P/L is booked like an exit. */
export async function trim(e: Engine, pos: Position, share: number, reason: "stall trim" | "runner trim" | "free trim"): Promise<boolean> {
  const s = settings();
  // A full exit running, wanted or still landing sells everything anyway: a trim on top would only
  // be sized from a balance that is about to go, and fail on chain.
  if (!s.live || pos.selling || pos.exitWanted || pos.pendingExit) return false;
  // Closed while this trim was queued or waiting: the bot owns none of it, and with no own share the
  // sell would take `share` of your hand-bought tokens.
  if (e.positions.get(pos.mint) !== pos) return false;
  // A second partial sell while one is going out: run it right after, compounded (30% then 30% is 51%
  // of the start, so 30% of what is left), never dropped.
  if (pos.trimming) {
    pos.queuedShare = 1 - (1 - (pos.queuedShare ?? 0)) * (1 - share);
    return true;
  }
  pos.trimming = true;
  // Reserve the trim's tokens from the bot's share before it goes out: a full exit that starts while
  // it is landing then sells only what is left of the bot's, never into your hand-bought tokens.
  const own = e.own?.get(pos.mint);
  const reserved = own ? own.tokens * share : 0;
  if (own) trimOwn(e, pos.mint, reserved);
  let result: Awaited<ReturnType<typeof sell>>;
  try {
    // Not urgent (no full tip): nothing is leaving.
    // A free trim sent again after a slippage fail: one step wider (20%), never the 40% step a losing exit may take.
    const trimSlippageBps = reason === "free trim" ? exitSlippage(s.exitSlippageBps, Math.min(pos.freeSlipFails ?? 0, 1)) : s.exitSlippageBps;
    result = await sell(pos.mint, trimSlippageBps, own ? 1 : share, own ? reserved : undefined, true, false);
  } catch (err) {
    result = { ok: false, live: true, sent: false, error: err instanceof Error ? err.message : "sell threw" };
  } finally {
    pos.trimming = false;
  }
  // Nothing went out: the reserved tokens are the bot's again.
  // Not if a full exit closed the coin meanwhile: the bot owns none of it any more.
  const nothingSold = !result.sent || (!result.ok && !result.pending);
  if (nothingSold && own && reserved > 0 && e.own?.has(pos.mint)) {
    addOwn(e, pos.mint, reserved, own.tokens > 0 ? (own.sol * reserved) / own.tokens : 0);
  }
  // A free trim that failed on chain on slippage (a fast coin past EXIT_SLIPPAGE_BPS): logged, then tried again below,
  // wider (trimSlippageBps), FREE_SLIP_TRIES in all. Not on the next check: those come every tick and every second.
  const slipAgain = reason === "free trim" && result.sent && !result.ok && !result.pending && result.slippage === true && (pos.freeSlipFails ?? 0) + 1 < FREE_SLIP_TRIES;
  if (slipAgain) {
    pos.freeSlipFails = (pos.freeSlipFails ?? 0) + 1;
    logExit(e, { at: Date.now(), mint: pos.mint, symbol: pos.symbol, reason, pct: pctNow(e, pos), ok: false, pnlSol: null, note: `${result.error ?? "slippage"} (try ${pos.freeSlipFails} of ${FREE_SLIP_TRIES}, again in ${TRIM_RETRY_MS / 1000} s)` }, result.signature);
  }
  if ((!result.sent && /may still land|rate limit|429|Jupiter busy/i.test(result.error ?? "")) || slipAgain) {
    // Nothing went out for a passing reason: the last trim may still land (its key is held up to 90s),
    // or the RPC or Jupiter was busy. Try again shortly, compounded with any trim queued meanwhile, never dropped.
    pos.queuedShare = 1 - (1 - (pos.queuedShare ?? 0)) * (1 - share);
    setTimeout(() => {
      const q = pos.queuedShare;
      pos.queuedShare = undefined;
      // A retry refused before sending returns false to no caller: a runner trim must hear it, or it stays "going out".
      if (q) void trim(e, pos, q, reason).then((went) => !went && trimFailed(pos, reason));
    }, TRIM_RETRY_MS).unref?.();
    return true;
  }
  const pct = pctNow(e, pos);
  const soldTokens = Number(result.tokens ?? 0);
  const pnlSol = result.sent && result.sol ? Number(result.sol) - pos.entry * soldTokens : null;
  if (result.ok && result.sent && !result.pending) {
    // Logged partial: a restart lowers the share for it as for a copy trim.
    settle(e, pos, { reason, pct, pnlSol, signature: result.signature, ok: true, note: `sold ${Math.round(share * 100)}%, landed in ${result.landMs}ms`, tokens: soldTokens, partial: true });
    pos.tokens = Math.max(0, pos.tokens - soldTokens);
    if (reason === "runner trim") runnerOn(e, pos);
    if (reason === "free trim") freeOn(e, pos);
  } else if (result.pending) {
    // Booked now from the quote, as if it landed: nothing tells us later, and the daily loss limit must
    // not miss it. (If it never lands, the limit counts a loss that did not happen: the safe side; the
    // bot's share stays lowered, so its later exit leaves those tokens to you rather than sell yours.)
    settle(e, pos, { reason, pct, pnlSol, signature: result.signature, ok: false, note: `trim sent, not confirmed in time; booked from its quote`, tokens: soldTokens, partial: true });
    if (reason === "runner trim") runnerOn(e, pos);
    if (reason === "free trim") freeOn(e, pos);
  } else {
    logExit(e, { at: Date.now(), mint: pos.mint, symbol: pos.symbol, reason, pct, ok: false, pnlSol: null, note: result.error ?? "trim failed" }, result.signature);
    // A runner trim that sold nothing: the full normal exit next check. A free trim: its exits as before.
    trimFailed(pos, reason);
  }
  const queued = pos.queuedShare;
  pos.queuedShare = undefined;
  if (queued) void trim(e, pos, queued, reason).then((went) => !went && trimFailed(pos, reason));
  // true: it went out (landed or pending), or is queued to retry. false: nothing sold, nothing retried.
  return result.sent && (result.ok || Boolean(result.pending));
}

export async function check(e: Engine, pos: Position, forced?: ExitReason): Promise<void> {
  const s = settings();
  // PUMP_LIVE off: a sell only returns a quote, so the rule would fire and "fail" every 3s. Stay quiet.
  if (!s.live) return;
  // A forced exit that arrives mid-sell, or whose sell fails, is kept and retried, never dropped.
  if (forced) pos.exitWanted = forced;
  // A trim of a coin with no own share (bought before ownership tracking) is sized from the same wallet
  // balance: wait for it. With an own share the trim has reserved its tokens, so the exit goes now.
  if (pos.selling || (pos.trimming && !e.own?.has(pos.mint)) || (!forced && Date.now() < pos.retryAt)) return;
  // A full desk sell not confirmed yet: a bot exit now would sell the same tokens twice. Its signature is
  // read as a pending exit's is: landed, sync() books it as a manual sell; dropped, the exits and adds run
  // again at once (a stop loss is not held off for the 2 min it could have landed in).
  if (pos.manualSell) {
    // Not "selling": sync() leaves selling positions unbooked, and this sell is yours, booked by sync()
    // when the coin leaves the wallet. Its own flag keeps two checks from reading the signature at once.
    if (pos.checkingManual) return;
    pos.checkingManual = true;
    const fate = await exitFate({ reason: "manual sell", pct: 0, pnlSol: null, ...pos.manualSell }).finally(() => {
      pos.checkingManual = false;
    });
    if (fate === "waiting") {
      pos.retryAt = Date.now() + PENDING_MS;
      return;
    }
    if (fate === "landed") {
      const m = pos.manualSell;
      m.landedAt ??= Date.now();
      // sync() books it once the coin leaves the wallet, seconds after. Still held well after that: an add
      // landed behind the sell. Tokens still there right after the sell tx itself: an add landed before it,
      // so do not wait for sync().
      if (m.leftAfter == null && m.signature) {
        pos.checkingManual = true;
        m.leftAfter = await heldAfterSell(pos.mint, m.signature)
          .catch(() => null)
          .finally(() => {
            pos.checkingManual = false;
          });
      }
      if (!(m.leftAfter != null && m.leftAfter > 0) && Date.now() - m.landedAt < MANUAL_LEFT_MS) {
        pos.retryAt = Date.now() + PENDING_MS;
        return;
      }
      const sold = m.tokens ?? 0;
      settle(e, pos, { reason: "manual sell", pct: pctNow(e, pos), pnlSol: m.quotePnlSol ?? null, signature: m.signature, ok: true, note: "sold by hand, landed after the confirm timeout; booked from its quote. Tokens left (an add landed after it) stay with the exits", tokens: sold, partial: true });
      trimOwn(e, pos.mint, sold);
      pos.tokens = Math.max(0, pos.tokens - sold);
    }
    pos.manualSell = undefined;
    if (pos.exitFired === "manual sell") pos.exitFired = undefined;
    if (e.positions.get(pos.mint) !== pos) return;
  }
  if (pos.pendingExit) {
    pos.selling = true;
    const fate = await exitFate(pos.pendingExit).finally(() => {
      pos.selling = false;
    });
    // A desk sell closed it meanwhile (bookManualSell): booked there, the pending exit superseded.
    if (e.positions.get(pos.mint) !== pos) return;
    if (fate === "waiting") {
      pos.retryAt = Date.now() + PENDING_MS;
      return;
    }
    if (fate === "landed") {
      if (!pos.addAfterExit) {
        closePosition(e, pos.mint);
        return;
      }
      // An add landed while this sell was pending: book the sell, take its tokens off the bot's share, and
      // keep the position for the add's tokens (sold on the next check).
      settle(e, pos, { ...pos.pendingExit, ok: true, partial: true, addCost: pos.addCost, note: "sold, landed after the confirm timeout (an add landed meanwhile)" });
      leaveForAdd(e, pos, pos.pendingExit.tokens ?? 0);
      return;
    }
    // Dropped or failed on chain: nothing was sold, the bot's share is untouched. Sell it again, all of it
    // (an add that landed meanwhile included): no "add landed mid-sell" case for that sell.
    pos.addAfterExit = false;
    // A desk sell that was dropped is not sold again for you: only a bot exit is retried.
    if (!forced && !pos.exitWanted && pos.pendingExit.reason !== "manual sell") pos.exitWanted = pos.pendingExit.reason;
    if (pos.pendingExit.reason === "manual sell" && pos.exitFired === "manual sell") pos.exitFired = undefined;
    pos.pendingExit = undefined;
  }
  // Desk buys with the stop box ticked ("hand") have the stop loss only; a position with no rule takes the main exits.
  const rules = { ...s, ...ruleExits(s, pos.rule ?? "launch") };
  Object.assign(rules, ownTrailExits(pos.rule === "copy" && pos.copiedFrom ? e.walletExits?.[pos.copiedFrom] : undefined));
  // Copies: no stop loss for COPY_STOP_GRACE_SEC after our buy.
  if (pos.rule === "copy") rules.stopLossPct = graceStop(rules.stopLossPct, Date.now() - pos.openedAt, s.copyStopGraceSec, Infinity);
  // A copy's runner (its rest sold at the time stop or take profit): only RUNNER_STOP_PCT down from the
  // entry, the copied wallet's first sell, or RUNNER_MAX_SEC sell it.
  const runnerAt = pos.rule === "copy" ? e.runners?.get(pos.mint) : undefined;
  // A runner trim stuck "going out" past this (a retry refused with no one told) counts as failed: the position must
  // never sit with every exit held back.
  // Not while a trim is out or queued to retry (a "may still land" retry runs up to ~90 s): a full exit would race it.
  if (pos.runner?.state === "trimming" && !pos.trimming && pos.queuedShare == null && Date.now() - pos.runner.at > RUNNER_TRIM_STUCK_MS) runnerFail(pos);
  const runner: RunnerState = runnerAt != null ? "on" : (pos.runner?.state ?? "none");
  if (runner === "on") Object.assign(rules, { stopLossPct: RUNNER_STOP_PCT, takeProfitPct: Infinity, trailStartPct: 0, timeStopSec: 0 });
  // A held copy (timeHold): no time stop or take profit, so a runner is not sold at +50. A runner already on keeps its own exits.
  const canHold = pos.rule === "copy" && runner !== "on" && runner !== "trimming";
  const held = canHold && Boolean(e.timeHeld?.has(pos.mint));
  // Where a held copy's entry floor arms: its trail start, or the free trim's gain when its copies have no trail.
  let floorPct = 0;
  if (held) {
    const heldRules = heldExits(s, Boolean(e.freed?.has(pos.mint)), pos.copiedFrom ? e.walletExits?.[pos.copiedFrom]?.trailStartPct : undefined);
    Object.assign(rules, heldRules);
    floorPct = heldRules.floorPct ?? heldRules.trailStartPct;
    // A rebuilt position has no peak: the logged one keeps its trail level over a restart.
    const logged = e.timeHeld?.get(pos.mint) ?? 0;
    if ((pos.peakPct ?? -Infinity) < logged) pos.peakPct = logged;
    else if (peakLogDue(pos.peakPct ?? null, logged)) timeHold(e, pos.mint, pos.peakPct ?? 0, "peak");
  }
  // Hold on the coin turns it off. Tags are read in the background (coinTags). Read on every check, not only
  // at the gain: the tag must be known before the coin gets there.
  const j7 = s.j7TakeProfitPct > 0 && Boolean(coinTags(pos.mint, pos.symbol)?.includes(J7_TAG));
  const j7Hit = j7 && !forced && !held && pos.pct != null && pos.pct >= s.j7TakeProfitPct;
  // COPY_FREE_AT_PCT: once, sell COPY_FREE_SELL_PCT so the trade is paid back; once it sold, the rest is held (freeOn).
  // Before take profit, so COPY_TAKE_PROFIT_PCT cannot sell it all first. A trim stuck "going out" counts as failed.
  if (pos.free?.state === "trimming" && !pos.trimming && pos.queuedShare == null && Date.now() - pos.free.at > RUNNER_TRIM_STUCK_MS) freeFail(pos);
  if (canHold && pos.rule === "copy" && !pos.free && !forced && !j7Hit && !pos.exitWanted && !pos.selling && !pos.pendingExit && !pos.trimming && !(pos.copiedFrom && walletRunner(e, pos.copiedFrom) > 0) && freeTrimDue(pctKnown(e, pos), s.copyFreeAtPct, Boolean(e.freed?.has(pos.mint)))) {
    pos.free = { state: "trimming", at: Date.now() };
    void trim(e, pos, s.copyFreeSellPct / 100, "free trim").then((went) => !went && freeFail(pos));
    return;
  }
  // COPY_RED_EXIT for a wallet that sold while this copy was landing: decided once, on the first known price.
  // Only a mark from before this position opened (plus slack): one left by a buy that never landed must not sell a later,
  // unrelated copy of the same coin on its first (fee-red) price.
  const redAt = e.redPending?.get(pos.mint);
  if (redAt != null && pos.openedAt - redAt > RED_PENDING_MS) e.redPending!.delete(pos.mint);
  else if (!forced && redAt != null && pctKnown(e, pos) != null) {
    e.redPending!.delete(pos.mint);
    if (pos.rule === "copy" && pos.copiedFrom && redExitDue(s.copyRedExit, pos.copiedFrom, pctKnown(e, pos))) forced = pos.exitWanted = "copy exit";
  }
  let reason = forced ?? pos.exitWanted ?? (j7Hit ? "take profit" : null) ?? exitReason(pos.pct, Date.now() - (pos.timeStopFrom ?? pos.openedAt), rules, pos.peakPct);
  if (!reason && held && heldFloorHit(pos.pct, pos.peakPct ?? null, floorPct)) reason = "trailing stop";
  let keep = false;
  // A free trim going out: only the stop loss (or a desk sell) goes on top of it; the rest waits for its result.
  if (pos.free?.state === "trimming" && !forced && reason !== "stop loss") return;
  // The copy runner (runnerStep, lib/cost.ts): trim, wait, or which exit. Copies only; other rules pass straight through.
  if (pos.rule === "copy") {
    const share = pos.copiedFrom ? walletRunner(e, pos.copiedFrom) : 0;
    const step = runnerStep({ state: runner, share, reason, forced: Boolean(forced) || j7Hit, walletLeft: Boolean(e.walletLeaving?.has(pos.mint)), runnerAgeMs: runnerAt != null ? Date.now() - runnerAt : 0, maxMs: RUNNER_MAX_SEC * 1000 });
    if (step.act === "wait") return;
    if (step.act === "trim") {
      if (pos.trimming || pos.selling) return;
      pos.exitWanted = undefined;
      pos.runner = { state: "trimming", at: Date.now() };
      void trim(e, pos, 1 - share, "runner trim").then((went) => {
        // Refused before sending (not live, a sell pending): no runner on this one, the normal exit sells it all next check.
        if (!went) runnerFail(pos);
      });
      return;
    }
    if (step.act === "exit" && runner === "on" && step.reason !== reason) keep = true; // its wallet sold, or its time cap
    reason = step.act === "exit" ? step.reason : null;
  }
  if (reason && keep && !forced) pos.exitWanted = reason;
  if (!reason) {
    // An exit whose sell failed and whose rule no longer holds (a bounce) did not happen: adds may run again,
    // and a later sell outside the bot is booked as yours, not as this exit. No sell is out here. Not when
    // the last sell may have gone out (it threw after sending): if it lands, sync() must book it as this
    // exit, not as a sell outside the bot. A sell that threw and then nothing for BUY_MAY_LAND_MS: its
    // blockhash has expired, so it cannot land.
    if (pos.exitMaybeSent && pos.exitThrewAt != null && Date.now() - pos.exitThrewAt > BUY_MAY_LAND_MS) {
      pos.exitMaybeSent = false;
      pos.exitThrewAt = undefined;
    }
    if (pos.exitFired !== "manual sell" && !pos.exitMaybeSent) pos.exitFired = undefined;
    return;
  }
  // POH: its stop loss fired, the sell hit a 429, and 3 s later a bounce added to it.
  pos.exitFired = reason;
  pos.selling = true;
  const pct = pctNow(e, pos);
  const entryAtSell = pos.entry;
  let result: Awaited<ReturnType<typeof sell>>;
  try {
    // Only the bot's own tokens: your hand-bought share of the same coin stays.
    // A buy whose real fill is not read yet (the first 2 s): the quote can be under what arrived
    // (PREDICTOOR left 100k of 5.8M tokens). Allow a little over it; the sell never takes more than the
    // wallet holds, and a hand buy of the same coin within those 2 s is not a real case.
    const own = e.own?.get(pos.mint)?.tokens;
    // Never on a coin you already held by hand: the slack would come out of your tokens.
    const unread = own != null && !e.handHeld?.has(pos.mint) ? Math.min(e.settling?.get(pos.mint) ?? 0, own) : 0;
    // Urgent: a full exit pays the full tip and priority fee (FEE_PCT sizes only buys, trims and desk sells).
    // A losing exit, or one with no price read, may step up its Jupiter impact limit (sellJup) so it is never stuck; a
    // profitable one keeps SELL_MAX_IMPACT_PCT (holding beats handing most of the gain to a thin pool).
    // A losing exit that failed on slippage tries again wider (exitSlippage): getting out beats the last few percent.
    const losing = !(pct != null && pct >= 0);
    result = await sell(pos.mint, exitSlippage(s.exitSlippageBps, losing ? (pos.slipSteps ?? 0) : 0), 1, own == null ? own : own + unread * (SETTLE_SLACK - 1), false, losing ? "loss" : true);
    pos.exitMaybeSent = result.sent && result.ok;
    pos.exitThrewAt = undefined;
  } catch (err) {
    // Never leave a position stuck in "selling": that would stop every later exit for it.
    result = { ok: false, live: true, sent: false, error: err instanceof Error ? err.message : "sell threw" };
    pos.exitMaybeSent = true; // unknown: it may have gone out before the throw
    pos.exitThrewAt = Date.now();
  }
  const landed = result.ok && result.sent && !result.pending;
  // ponytail: P/L uses the sell quote, not the landed amount; read the tx for exact figures.
  // Cost of the tokens this sell took (the bot's own), not of pos.tokens, which can still include a pending trim.
  const soldTokens = Number(result.tokens ?? 0) || pos.tokens;
  const pnlSol = result.sent && result.sol ? Number(result.sol) - entryAtSell * soldTokens : null;
  if (e.positions.get(pos.mint) !== pos) {
    pos.selling = false;
    // A desk sell closed the position while this sell was out (bookManualSell booked the bot's share). What
    // this one sold was yours: logged, not booked, so today's P/L and loss do not count the coin twice.
    if (pos.closedByDesk) {
      if (result.sent) logExit(e, { at: Date.now(), mint: pos.mint, symbol: pos.symbol, reason, pct: pctNow(e, pos), ok: false, pnlSol: null, note: "sold after a desk sell closed the position: not booked" }, result.signature);
      return;
    }
    // sync() saw the coin gone while this sell was confirming and closed it unbooked (it leaves selling
    // positions to check()): this sell sold it. Booked here, once, so the daily loss limit sees it.
    // Not closed again: a rebuy of the same coin may hold the mint's slot by now.
    const est = pos.pct != null ? (pos.entry * pos.tokens * pos.pct) / 100 : null;
    // This sell sold nothing (not sent, or failed on chain): the coin left another way, by your hand.
    if (!(result.sent && result.ok)) {
      settle(e, pos, { reason: "manual sell", pct, pnlSol: est, ok: true, note: "sold outside the bot while its own sell failed: P/L estimated from the last price" });
      return;
    }
    settle(e, pos, { reason, pct, pnlSol: pnlSol ?? est, signature: result.signature, ok: true, note: "sold; the wallet showed the coin gone before the sell confirmed" });
    return;
  }
  if (landed) {
    // An add landed while this sell was going out: it sold the tokens from before the add. Logged as
    // partial (a restart lowers the share, not drops it); the rest (exitWanted is set) goes next check.
    // Sold well under the bot's share: the sell was sized from a balance read that missed an add landing just
    // before it. Keep the rest under the same exit (next check), or those tokens sit with no stop loss.
    // A share overstated by the quote only costs one sell that finds nothing and closes it.
    const left = pos.tokens - soldTokens;
    const short = !pos.addAfterExit && Number(result.tokens ?? 0) > 0 && left > pos.tokens * 0.02;
    if (!short) settle(e, pos, { reason, pct, pnlSol, signature: result.signature, ok: true, note: `sold, landed in ${result.landMs}ms`, ...(pos.addAfterExit ? { tokens: soldTokens, partial: true, addCost: pos.addCost } : {}) });
    if (pos.addAfterExit) {
      leaveForAdd(e, pos, soldTokens);
      return;
    }
    if (short) {
      settle(e, pos, { reason, pct, pnlSol, signature: result.signature, ok: true, note: `sold, landed in ${result.landMs}ms; ${Math.round((left / pos.tokens) * 100)}% of the bot's tokens left, sold next`, tokens: soldTokens, partial: true });
      trimOwn(e, pos.mint, soldTokens);
      pos.tokens = left;
      pos.exitWanted = reason;
      pos.selling = false;
      pos.retryAt = 0;
      return;
    }
    closePosition(e, pos.mint);
    return;
  }
  // Nothing of the bot's left to sell (sold by hand, trimmed to nothing, a stale wallet read): close it
  // now instead of retrying every 3 s.
  if (!result.sent && (result.error === "wallet holds none of this coin" || result.error === "the bot holds none of this coin")) {
    closePosition(e, pos.mint);
    return;
  }
  if (result.pending) {
    // The bot's share stays as it is: the next check reads this signature first, and books the exit
    // if it landed or sells again if it was dropped. Logged now without a P/L so it is not counted twice.
    pos.pendingExit = { reason, pct, pnlSol, signature: result.signature, at: Date.now(), tokens: soldTokens };
    // quotePnlSol: what a restart books if it lands (pnlSol stays null, so the replay does not count it too).
    logExit(e, { at: Date.now(), mint: pos.mint, symbol: pos.symbol, reason, pct, ok: false, pnlSol: null, note: PENDING_NOTE }, result.signature, { quotePnlSol: pnlSol });
  } else if (!/may still land/.test(result.error ?? "")) {
    // (A retry refused because an earlier sell may still land sends nothing: not worth a log line.)
    logExit(e, { at: Date.now(), mint: pos.mint, symbol: pos.symbol, reason, pct, ok: false, pnlSol: null, note: result.error ?? "sell failed" }, result.signature);
  }
  // Failed (slippage on a fast dump, RPC limit) or pending: look again shortly while the rule still holds.
  // A failed sell sold nothing: the next sends everything, an add that landed meanwhile included.
  if (!result.pending) pos.addAfterExit = false;
  pos.selling = false;
  // Jupiter with no route, or busy (429, 5xx): 10s, so several positions do not keep its 0.5 RPS keyless
  // limit used up. Not longer: a missing route is often brief, and this may be a stop loss.
  const err = result.sent ? "" : (result.error ?? "");
  // RPC rate limit (nothing sent): retry within a second, not 3 s. 0.4 s, 0.8 s, then the normal wait, so a
  // long outage does not hammer the RPC.
  const limited = !/Jupiter/.test(err) && /\b429\b|rate limit/i.test(err);
  pos.rateLimited = limited ? (pos.rateLimited ?? 0) + 1 : 0;
  // Steps used up: the normal wait at the widest.
  const slipRetry = result.sent && !result.ok && result.slippage === true && !(pct != null && pct >= 0) && (pos.slipSteps ?? 0) < EXIT_SLIP_STEPS.length - 1;
  pos.slipSteps = result.slippage ? Math.min((pos.slipSteps ?? 0) + 1, EXIT_SLIP_STEPS.length - 1) : 0;
  const wait = slipRetry
    ? 0
    : result.pending
    ? PENDING_MS
    : /no Jupiter route|Jupiter busy/.test(err)
      ? 10_000
      : limited && pos.rateLimited <= 2
        ? 400 * pos.rateLimited
        : RETRY_MS;
  pos.retryAt = Date.now() + wait;
}

/** Sold on the next check. */
export function leaveForAdd(e: Engine, pos: Position, sold: number): void {
  if (pos.addCost && pos.addCost.tokens > 0) {
    const left = keepAddShare(e, pos.mint, sold, pos.addCost);
    // The peak stays the same price, re-measured from the new entry, so the trail compares like with like.
    const peakPrice = pos.peakPct != null ? pos.entry * (1 + pos.peakPct / 100) : null;
    pos.entry = left.sol / left.tokens;
    pos.peakPct = peakPrice != null && pos.entry > 0 ? (peakPrice / pos.entry - 1) * 100 : null;
    pos.pct = null;
    pos.tokens = left.tokens;
    pos.addCost = undefined;
  }
  pos.addAfterExit = false;
  pos.pendingExit = undefined;
  pos.selling = false;
  pos.retryAt = 0;
}

/**
 * After the first sell of a position an add landed on: the bot's share is what is left of its own once
 * the sold tokens are off (the add's tokens as they really arrived, settleOwn's fix included), at the
 * add's spend. The quoted add tokens only when nothing is left to go by.
 */
export function keepAddShare(e: Engine, mint: string, sold: number, addCost: { tokens: number; sol: number }): { tokens: number; sol: number } {
  trimOwn(e, mint, sold);
  const real = e.own?.get(mint)?.tokens ?? 0;
  const left = { tokens: real > 0 ? real : addCost.tokens, sol: addCost.sol };
  (e.own ??= new Map()).set(mint, left);
  return left;
}

/**
 * The position is gone: drop it and the bot's ownership of the coin. A full exit that went pending is
 * booked here, as landed, so the daily loss limit sees it.
 */
export function timeHold(e: Engine, mint: string, peakPct: number, by: "auto" | "hand" | "peak" | "free"): void {
  (e.timeHeld ??= new Map()).set(mint, peakPct);
  appendLog({ kind: "timeHold", at: Date.now(), mint, by, peakPct });
}

/** The desk's Hold button: cancels an open copy's time stop and take profit. Null = held, else why not. */
export function holdCopy(mint: string): string | null {
  const e = engine();
  if (!e) return "auto mode is off (AUTO_EXIT=1 needed)";
  const pos = e.positions.get(mint);
  if (pos?.rule !== "copy") return "not an open copy";
  if (pos.selling || pos.pendingExit) return "a sell is going out";
  if (e.runners?.has(mint) || pos.runner?.state === "trimming") return "its runner has its own exits";
  if (pos.exitWanted === "time stop") pos.exitWanted = undefined;
  if (!e.timeHeld?.has(mint)) timeHold(e, mint, pos.peakPct ?? 0, "hand");
  return null;
}

export function closePosition(e: Engine, mint: string): void {
  const pos = e.positions.get(mint);
  if (pos?.pendingExit) settle(e, pos, { ...pos.pendingExit, ok: true, note: "sold, landed after the confirm timeout" });
  e.positions.delete(mint);
  e.pending.delete(mint);
  e.closedAt.set(mint, Date.now());
  // Gone from the bot's book: forget it was hand-held, and that the last wallet read had it (a rebuy before
  // the next sync must not be taken for a hand-held coin).
  e.handHeld?.delete(mint);
  e.walletMints?.delete(mint);
  e.entryRatio?.delete(mint);
  e.timeHeld?.delete(mint);
  e.freed?.delete(mint);
  // ponytail: a copy that never landed leaves its mint here until a later position of it closes.
  e.redPending?.delete(mint);
  disown(e, mint);
  refreshHold(e);
}

/**
 * A full exit that went pending: landed, dropped (failed on chain, or its blockhash ran out unseen), or
 * still able to land. An RPC error counts as waiting, so an unknown sell is never sold twice.
 */
export async function exitFate(p: PendingExit): Promise<"landed" | "dropped" | "waiting"> {
  const expired = Date.now() - p.at >= BUY_MAY_LAND_MS;
  if (!p.signature) return expired ? "dropped" : "waiting";
  try {
    const { value } = await rpcConnection().getSignatureStatuses([p.signature], { searchTransactionHistory: true });
    return sellFate(value[0], expired);
  } catch {
    return "waiting";
  }
}

/** A sell that landed: log it with its P/L and add any loss to today's total. */
export function settle(
  e: Engine,
  pos: Pick<Position, "mint" | "symbol"> & { peakPct?: number | null; rule?: Position["rule"] },
  x: { reason: ExitReason; pct: number; pnlSol: number | null; signature?: string; ok: boolean; note: string; tokens?: number; partial?: boolean; addCost?: { tokens: number; sol: number } },
): void {
  logExit(
    e,
    { at: Date.now(), mint: pos.mint, symbol: pos.symbol, reason: x.reason, pct: x.pct, ok: x.ok, pnlSol: x.pnlSol, note: x.note, ...(x.tokens ? { tokens: x.tokens } : {}) },
    x.signature,
    {
      ...(x.partial ? { partial: true, ...(x.addCost ? { addCost: x.addCost } : {}) } : {}),
      // How high it got while held: answers "why no add / why that exit" after the position is gone.
      // The settled position's own peak: a rebuy may hold the mint's slot by the time an old sell lands.
      ...(pos.peakPct != null ? { peakPct: Number(pos.peakPct.toFixed(1)) } : {}),
    },
  );
  if (e.day !== today()) {
    e.day = today();
    e.lossToday = 0;
    e.pnlToday = 0;
  }
  // A desk buy's stop is your trade: it never trips the bot's daily loss limit.
  if (x.pnlSol != null && x.pnlSol < 0 && (pos.rule ?? e.ruleOf.get(pos.mint)) !== "hand") e.lossToday += -x.pnlSol;
  if (x.pnlSol != null) e.pnlToday = (e.pnlToday ?? 0) + x.pnlSol;
  // A partial sell is not how the position left: it sets no last exit and books no closed trade.
  if (x.ok && x.reason !== "copy trim" && !x.partial) (e.lastExit ??= new Map()).set(pos.mint, x.reason);
  bookRow(e, { mint: pos.mint, at: Date.now(), reason: x.reason, pnlSol: x.pnlSol, ok: x.ok, day: today(), ...(x.partial ? { partial: true } : {}) });
}

/**
 * A sell from the desk's Sell button, on a coin the bot holds: booked like a bot exit ("manual sell"), with
 * its real fill, so today's P/L, the daily loss limit and the log count it. Coins the bot does not hold
 * are yours and are not booked. A full sell not confirmed in time is not booked here: if it lands, sync()
 * books the coin leaving the wallet (from the last price), once; if it was dropped, nothing happened.
 * A partial one not confirmed in time takes its tokens off the bot's share now, as a copy trim does.
 */
export type DeskSell = { sent?: boolean; ok?: boolean; pending?: boolean; sol?: string; tokens?: string; signature?: string; landMs?: number };

/** What a landed desk Sell all left of the bot's share (an add its balance read missed), for bookRestSell. */
export type DeskLeft = { pos: Position; tokens: number };

export function bookManualSell(mint: string, result: DeskSell, fraction: number): DeskLeft | null {
  const e = engine();
  const pos = e?.positions.get(mint);
  if (e && !pos && result.sent && result.ok && !result.pending) bookEarlySell(e, mint, result, fraction);
  if (!e || !pos || !result.sent || !result.ok) return null;
  const full = fraction >= 1;
  // No add or bot exit on top of a coin you are selling.
  if (full) pos.exitFired = "manual sell";
  const sold = Number(result.tokens ?? 0);
  // sell() took `fraction` of the whole wallet, your hand-bought tokens too: the bot's part is the same
  // fraction of its own share, and the SOL that part brought in.
  const ours = Math.min(sold, pos.tokens * fraction);
  const share = deskShare(pos, result, ours);
  if (result.pending && full) {
    // Logged without a P/L, as a pending bot exit is: a restart before it lands books it once the coin is gone.
    const quote = share.pnlSol;
    pos.manualSell = { at: Date.now(), signature: result.signature, tokens: ours, quotePnlSol: quote };
    logExit(e, { at: Date.now(), mint, symbol: pos.symbol, reason: "manual sell", pct: pctNow(e, pos), ok: false, pnlSol: null, note: PENDING_NOTE }, result.signature, { quotePnlSol: quote });
    return null;
  }
  // Pending: the coin stays in the wallet, so sync() never books it. Off the share now (left on, the next
  // bot exit would sell your tokens), logged partial with no P/L so a restart trims it too. If it was
  // dropped, the bot's share is understated: those tokens are left to you, never sold for you.
  const pnlSol = result.pending ? null : share.pnlSol;
  const desk = {
    reason: "manual sell" as const,
    // From the real fill when there is one, else the last price.
    pct: (pnlSol != null ? share.pct : null) ?? pctNow(e, pos),
    pnlSol,
    signature: result.signature,
    ok: true,
    note: `sold by hand on the desk${full ? "" : ` (${Math.round(fraction * 100)}%)`}, ${result.pending ? PENDING_NOTE : `landed in ${result.landMs}ms`}`,
    tokens: ours,
    ...(full ? {} : { partial: true }),
  };
  const pend = full ? pos.pendingExit : undefined;
  if (!pend) settle(e, pos, desk);
  if (full) {
    // The whole share went with it: close now. A bot exit still pending on it is read first: if it landed,
    // it sold the bot's share (booked as that exit) and this sale was your own tokens; if not, this sale
    // was the bot's share. (One still waiting cannot land now: its tokens are gone.)
    pos.pendingExit = undefined;
    pos.closedByDesk = true;
    const left = pend ? 0 : pos.tokens - ours;
    closePosition(e, mint);
    if (pend) {
      void exitFate(pend).then(
        (fate) => settle(e, pos, fate === "landed" ? { ...pend, ok: true, note: "sold, landed after the confirm timeout (before a desk sell)" } : desk),
        () => settle(e, pos, desk),
      );
    }
    // ponytail: with a bot exit pending the split is unknown until exitFate: the rest is left unbooked.
    return left > 1e-9 ? { pos, tokens: left } : null;
  }
  trimOwn(e, mint, ours);
  pos.tokens = Math.max(0, pos.tokens - ours);
  return null;
}

/** Your hand-bought tokens of it are left out, as above. */
function bookEarlySell(e: Engine, mint: string, result: DeskSell, fraction: number): void {
  const own = e.own?.get(mint);
  if (!e.ownBuys.has(mint) || !own || !(own.tokens > 0) || !(own.sol > 0)) return;
  // A sell that landed proves the buy landed: no pending expiry may drop the coin's bought mark now.
  if (fraction >= 1) {
    e.pending.delete(mint);
    e.landedBuys?.delete(mint);
  }
  const sold = Number(result.tokens ?? 0);
  // Fill not read yet (settleOwn, 2 s after the buy): own.tokens is still the quote, so the bot's part is the sold share.
  const ours = e.settling?.has(mint) ? sold : Math.min(sold, own.tokens * fraction);
  const share = deskShare({ entry: own.sol / own.tokens }, result, ours);
  if (!(ours > 0)) return;
  // ponytail: a desk sell still pending here is not booked; read its fate if those show up.
  settle(e, { mint, symbol: e.buys.find((b) => b.mint === mint)?.symbol ?? mint.slice(0, 6) }, {
    reason: "manual sell",
    pct: share.pct ?? 0,
    pnlSol: share.pnlSol,
    signature: result.signature,
    ok: true,
    note: `sold by hand on the desk before the bot's position opened, landed in ${result.landMs}ms`,
    tokens: ours,
    ...(fraction >= 1 ? {} : { partial: true }),
  });
  trimOwn(e, mint, ours);
}

/**
 * The leftover sell after a desk Sell all (sellRest): books the bot's part of it on the position that Sell
 * all closed, so today's P/L and MAX_DAILY_LOSS_SOL count it. A pending one is not booked (the position is gone).
 */
export function bookRestSell(left: DeskLeft, result: DeskSell): void {
  const e = engine();
  const sold = Number(result.tokens ?? 0);
  if (!e || !result.sent || !result.ok || result.pending || !(sold > 0)) return;
  const { pos } = left;
  const ours = Math.min(sold, left.tokens);
  const share = deskShare(pos, result, ours);
  settle(e, pos, {
    reason: "manual sell",
    pct: share.pct ?? pctNow(e, pos),
    pnlSol: share.pnlSol,
    signature: result.signature,
    ok: true,
    note: `sold by hand on the desk (left after Sell all), landed in ${result.landMs}ms`,
    tokens: ours,
  });
}
