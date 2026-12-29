/** What the desk's setup deck shows. The server resolves each wallet's exits (resolvedCopyExits); this only sums them up. */

import type { CopyExits } from "./cost";

export type DeckWallet = { wallet: string; name?: string | null; kol?: string; copy?: boolean; disabled?: boolean; paused?: string | null; exits?: CopyExits | null; maxGapPct?: number };

const walletName = (w: DeckWallet) => w.kol || w.name || w.wallet.slice(0, 6);

/** One pad's text across the copied wallets: the distinct values, and how many wallets have one when not all do. Null = none. */
function spread(values: (string | null)[]): string | null {
  const set = values.filter((v) => v != null);
  if (set.length === 0) return null;
  const text = [...new Set(set)].join(", ");
  return set.length < values.length ? `${text} (${set.length}/${values.length})` : text;
}

function timeStopText(x: CopyExits): string | null {
  if (x.timeStopSec == null) return null;
  return x.bigCapTimeStopSec === x.timeStopSec ? `${x.timeStopSec}s` : `${x.timeStopSec}s / ${x.bigCapTimeStopSec == null ? "none" : `${x.bigCapTimeStopSec}s`}`;
}

export type CopyPlan = {
  copied: number;
  /** Copied and not paused. */
  active: number;
  watching: number;
  paused: number;
  stop: string | null;
  takeProfit: string | null;
  trail: string | null;
  timeStop: string | null;
  gap: string | null;
  /** Copied wallets with no stop, take profit, trail or time stop. */
  bare: string[];
  /** Copied wallets whose only exit is a time stop that big-cap copies do not get. */
  bareBigCap: string[];
};

export function copyPlan(wallets: DeckWallet[]): CopyPlan {
  const live = wallets.filter((w) => !w.disabled);
  const copied = live.filter((w) => w.copy);
  const paused = copied.filter((w) => w.paused).length;
  const exits = copied.map((w) => w.exits).filter((x) => x != null);
  const noPriceExit = (w: DeckWallet) => w.exits != null && w.exits.stopPct == null && w.exits.takeProfitPct == null && !w.exits.trail;
  return {
    copied: copied.length,
    active: copied.length - paused,
    watching: live.length - copied.length,
    paused,
    stop: spread(exits.map((x) => (x.stopPct == null ? null : `−${x.stopPct}%`))),
    takeProfit: spread(exits.map((x) => (x.takeProfitPct == null ? null : `+${x.takeProfitPct}%`))),
    trail: spread(exits.map((x) => (x.trail ? `+${x.trail.startPct}%/−${x.trail.givebackPct}%` : null))),
    timeStop: spread(exits.map(timeStopText)),
    gap: spread(copied.map((w) => (w.maxGapPct ? `≤ ${w.maxGapPct}%` : null))),
    bare: copied.filter((w) => noPriceExit(w) && w.exits!.timeStopSec == null).map(walletName),
    bareBigCap: copied.filter((w) => noPriceExit(w) && w.exits!.timeStopSec != null && w.exits!.bigCapTimeStopSec == null).map(walletName),
  };
}

/** The deck's warnings when a copied wallet has no exit: the text, and the wallets it means. */
export function exitWarnings(p: CopyPlan): { text: string; wallets: string[] }[] {
  const out: { text: string; wallets: string[] }[] = [];
  const n = p.bare.length;
  if (n > 0) {
    const who = n === p.copied ? "No copied wallet has a" : `${n} of ${p.copied} copied wallets ${n === 1 ? "has" : "have"} no`;
    out.push({ text: `${who} stop, take profit, trail or time stop: nothing sells their copies on price or time.`, wallets: p.bare });
  }
  const big = p.bareBigCap.length;
  if (big > 0) out.push({ text: `${big} of ${p.copied} copied wallets ${big === 1 ? "has" : "have"} no exit for copies over the time stop cap.`, wallets: p.bareBigCap });
  return out;
}

export type DeckBuying = {
  /** The header's state. Null: on air. */
  head: string | null;
  /** Why copies buy nothing. Null: they can. */
  copy: string | null;
  /** MAX_OPEN is reached: only coins already held can be added to. */
  heldOnly: boolean;
  /** Positions plus buys still going out, as MAX_OPEN counts them. */
  open: number;
};

/**
 * What can buy now, for the deck. The server fills this in from the values buyBlocked uses. MAX_OPEN stops new coins
 * only (copy adds still go out).
 */
export function deckBuying(x: { autoBuy: boolean; live: boolean; lossToday: number; maxDailyLossSol: number; sizeProblem: string | null; open: number; maxOpen: number; copyAdds: boolean }): DeckBuying {
  const all = !x.autoBuy ? "Exits only" : !x.live ? "Quotes only" : x.lossToday >= x.maxDailyLossSol ? "Loss limit" : null;
  const full = x.open >= x.maxOpen;
  return {
    head: all ?? (x.sizeProblem ? "Copy size error" : full ? (x.copyAdds ? "Full · adds only" : "Full") : null),
    copy: all ?? (x.sizeProblem ? "size error" : full && !x.copyAdds ? "full" : null),
    heldOnly: full,
    open: x.open,
  };
}
