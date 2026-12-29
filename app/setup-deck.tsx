"use client";

import type { ReactNode } from "react";
import { capLimit, formatUsd } from "@/lib/format";
import { copyPlan, exitWarnings, type DeckBuying, type DeckWallet } from "@/lib/setup-deck";

export type DeckState = {
  autoBuy: boolean;
  autoBuySol: string;
  copy: DeckWallet[];
  copyStopLossPct: number;
  copyMinCapUsd?: number;
  copyMaxCapUsd?: number;
  copyMaxAgeMin?: number;
  copyDeck?: { holdPct: number; holdGivebackPct: number; heldTrailPct: number | null; minWalletSol: number; timeStopMaxCapUsd: number };
  buying?: DeckBuying;
};

function Pad({ label, value, tone, title, wide }: { label: string; value: ReactNode; tone?: "up" | "down" | "off"; title: string; wide?: boolean }) {
  return (
    <span className={["pad", tone, wide ? "wide" : ""].filter(Boolean).join(" ")} title={title}>
      <em>{label}</em>
      <b>{value}</b>
    </span>
  );
}

const capBand = (min: number, max?: number) => (max ? (min > 0 ? `${capLimit(min)}–${capLimit(max)}` : `< ${capLimit(max)}`) : `${capLimit(min)}+`);

/** The bot's live setup: what copies buy and what sells them. Status and P/L live in the header. */
export function SetupDeck({ auto, onDetails }: { auto: DeckState; onDetails: () => void }) {
  const c = auto.copyDeck;
  const plan = copyPlan(auto.copy);
  const warnings = exitWarnings(plan);
  const b = auto.buying;
  const copyLive = !b?.copy && plan.active > 0;
  return (
    <div className="deck">
      <p className="deck-head">
        Setup
        <button type="button" className="auto-more" onClick={onDetails} title="Every setting, what each rule is doing, and the full buy and sell log">
          details
        </button>
      </p>

      <section className={copyLive ? "side a live" : "side a"} aria-label="Copy setup">
        <header>
          <span className="side-name">
            <strong>Copy</strong>
            <small>
              {plan.copied} wallet{plan.copied === 1 ? "" : "s"} · {plan.watching} watched{plan.paused > 0 ? ` · ${plan.paused} paused` : ""}
            </small>
          </span>
        </header>
        <div className="pads">
          <Pad label="Cap" value={capBand(auto.copyMinCapUsd ?? 0, auto.copyMaxCapUsd || undefined)} title="COPY_MIN_CAP_USD / COPY_MAX_CAP_USD: copies skip a coin outside this market cap band, at the wallet's price" />
          <Pad label="Buy" value={`${auto.autoBuySol} SOL`} title="Size of each copy (AUTO_BUY_SOL)" />
          <Pad label="Their buy" value={c && c.minWalletSol > 0 ? `${c.minWalletSol}+ SOL` : "any"} title="COPY_MIN_WALLET_SOL: skips the wallet's smaller buys" />
          <Pad label="Coin age" value={auto.copyMaxAgeMin ? `< ${auto.copyMaxAgeMin}m` : "any"} title="Only coins younger than this (Copy wallets panel)" />
          <Pad label="Price gap" tone={plan.gap ? undefined : "off"} value={plan.gap ?? "off"} title="COPY_MAX_GAP_PCT, or the wallet's own: skips a copy this far above the wallet's price" />
          <Pad label="Take profit" tone={plan.takeProfit ? "up" : "off"} value={plan.takeProfit ?? "off"} title="COPY_TAKE_PROFIT_PCT: sells it all at this gain. A wallet with its own trail does not take it" />
          <Pad label="Stop loss" tone={plan.stop ? "down" : "off"} value={plan.stop ?? "off"} title={`COPY_STOP_LOSS_PCT is ${auto.copyStopLossPct}%. At 100% or more it can never fire`} />
          <Pad wide label="Trail" tone={plan.trail ? "up" : "off"} value={plan.trail ?? "off"} title="Sells on a drop from the peak once armed. Wallets can have their own" />
          <Pad wide label="Time stop" value={plan.timeStop ?? "off"} tone={plan.timeStop ? undefined : "off"} title={`Sold this long after our buy.${c?.timeStopMaxCapUsd ? ` Two values: under ${formatUsd(c.timeStopMaxCapUsd)} cap / at or over it.` : ""}${c?.holdPct && c.heldTrailPct ? ` Up ${c.holdPct}% then: held until a ${c.holdGivebackPct}% drop from the peak (a wallet with a runner trims instead).` : ""} Set per wallet in the Copy wallets table`} />
        </div>
        {warnings.map((w) => (
          <p key={w.text} className="deck-warn" title={w.wallets.join(", ")}>
            {w.text}
          </p>
        ))}
      </section>

    </div>
  );
}
