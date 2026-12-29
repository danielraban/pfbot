import { AWAY, bootSenderRegion, SWITCHES, savedSenderRegion, senderRegion, switchedOff, switchesVersion } from "./switches.ts";
import { copyBuySol, sizeDownOn } from "./cost.ts";
import { isGatekeeper, isLegacySender, onGatekeeper, regionSenderUrl, SENDER_MIN_TIP } from "./sender-url.ts";
import { isAddress } from "./same-site.ts";
import { streamStatus, streamUp } from "./tx-stream.ts";

/** Most a desk sale the user confirmed (Sell anyway) may lose to Jupiter price impact, %; also SELL_MAX_IMPACT_PCT's ceiling. */
export const SELL_CONFIRMED_MAX_IMPACT_PCT = 10;

export type Settings = {
  walletSecret: string | null;
  rpcUrl: string | null;
  /** Buy and sell reads only (TRADE_RPC_URL). Unset = rpcUrl. Keeps background polling from rate-limiting exits. */
  tradeRpcUrl: string | null;
  senderUrl: string | null;
  heliusKey: string | undefined;
  /** Helius project (HELIUS_PROJECT_ID) whose credits the Settings tab shows; unset = no credits card. */
  heliusProjectId: string | null;
  /** Wallet Helius pays backrun rebates to (REBATE_ADDRESS): named on every Sender send. Unset = not opted in. */
  rebateAddress: string | null;
  maxBuySol: string;
  slippageBps: number;
  /** Most tip per send (TIP_LAMPORTS), and what urgent full exits always pay. */
  tipLamports: number;
  /** Tip plus priority fee as % of the trade's value (FEE_PCT; 0 = always TIP_LAMPORTS). */
  feePct: number;
  /** Least tip per send (TIP_MIN_LAMPORTS; Sender's floor is 5000). */
  tipMin: number;
  live: boolean;
  /** Auto exit: the server sells a position at +takeProfitPct or -stopLossPct. */
  autoExit: boolean;
  takeProfitPct: number;
  stopLossPct: number;
  maxOpen: number;
  maxDailyLossSol: number;
  exitSlippageBps: number;
  /** Most a sell through Jupiter may lose to price impact, % (SELL_MAX_IMPACT_PCT): desk sells and profitable exits. */
  sellMaxImpactPct: number;
  /** Sell after this many seconds unless up timeStopMinPct. 0 turns it off. */
  timeStopSec: number;
  timeStopMinPct: number;
  /** Trailing take profit. TRAIL_START_PCT=0 (default) keeps the fixed TAKE_PROFIT_PCT. */
  trailStartPct: number;
  trailGivebackPct: number;
  /** Auto buy on the momentum rule. Only acts while autoExit is on, so every buy has an exit. */
  autoBuy: boolean;
  autoBuySol: string;
  /** Light tape (TAPE_PRICING=light, the default with AUTO_EXIT=1): held coins on live subscriptions, polled every 2 s. */
  tapeLight: boolean;
  /** Copies sell it all at this % up (0 = off: COPY_TRAIL decides). */
  copyTakeProfitPct: number;
  /** Coins launched through j7tracker.io: the bot sells it all at this % up, whatever else holds it (0 = off). */
  j7TakeProfitPct: number;
  /** Copied wallet -> seconds: its copies are sold in full that long after our buy (COPY_WALLET_TIME_STOP). */
  copyWalletTimeStop: Record<string, number>;
  /** Every other copied wallet's copies are sold in full this long after our buy (COPY_TIME_STOP_SEC; 0 = off). */
  copyTimeStopSec: number;
  /** Copies bought at this entry cap (USD) or more take copyBigCapMaxSec instead of the time stops above (COPY_TIME_STOP_MAX_CAP_USD; 0 = off). */
  copyTimeStopMaxCapUsd: number;
  /** Those big-cap copies are sold in full this long after our buy instead (COPY_BIG_CAP_MAX_SEC; 0 = off). */
  copyBigCapMaxSec: number;
  /** A copy at this % or more when its time stop comes due is held instead (COPY_HOLD_PCT; 0 = off, the desk's Hold button still works). */
  copyHoldPct: number;
  /** A held copy sells on this % drop from its peak (COPY_HOLD_GIVEBACK_PCT). */
  copyHoldGivebackPct: number;
  /** A copy buys this % of what the copied wallet paid, capped at MAX_BUY_SOL (COPY_SIZE_PCT; 0 = AUTO_BUY_SOL). */
  copySizePct: number;
  /** A copied wallet buy of this much SOL or more is copied at COPY_BIG_BUY_SOL (COPY_BIG_BUY_AT_SOL; 0 = off). */
  copyBigBuyAtSol: number;
  /** Our copy's size for those big wallet buys, capped at MAX_BUY_SOL (COPY_BIG_BUY_SOL; 0 = off). */
  copyBigBuySol: number;
  /** Copies bought at this cap (USD) or more buy copySizeDownPct of their size (COPY_SIZE_DOWN_AT_USD; 0 = off). */
  copySizeDownAtUsd: number;
  /** That share, % (COPY_SIZE_DOWN_PCT; 0 or 100+ = off). */
  copySizeDownPct: number;
  /** Copies bought under this measured cap (USD) buy copyLowCapSol (COPY_LOW_CAP_USD; 0 = off). */
  copyLowCapUsd: number;
  /** That size, SOL (COPY_LOW_CAP_SOL; 0 = off). */
  copyLowCapSol: number;
  /** A copy up this % sells COPY_FREE_SELL_PCT of itself once and holds the rest (COPY_FREE_AT_PCT; 0 = off). */
  copyFreeAtPct: number;
  copyFreeSellPct: number;
  /** Copies' own trail (COPY_TRAIL_START_PCT / COPY_TRAIL_GIVEBACK_PCT; unset = TRAIL_START_PCT / TRAIL_GIVEBACK_PCT). */
  copyTrailStartPct: number;
  copyTrailGivebackPct: number;
  /** Skip a copy still not sent this long after we saw the wallet's trade (COPY_MAX_LATE_MS; 0 = off). */
  copyMaxLateMs: number;
  /** Daily bot-wallet rotation from this UTC hour (ROTATE_AT_UTC, 0-23; unset = off), funding each new wallet ROTATE_FUND_SOL. */
  rotateAtUtc: number | null;
  rotateFundSol: string | null;
  /** Minutes a due rotation waits for the bot to go flat; then it gives up for the UTC day and buys resume (ROTATE_MAX_WAIT_MIN). */
  rotateMaxWaitMin: number;
  /** Copied wallets' txs pushed whole by Helius transactionSubscribe (COPY_TX_STREAM=0 turns it off; needs HELIUS_API_KEY). */
  copyTxStream: boolean;
  /** Safety stop for copies only, % down; at 100 this never fires. A wallet's sell only exits a copy's runner. */
  copyStopLossPct: number;
  /** Desk buys with the stop loss box ticked: sold at this % down, nothing else (HAND_STOP_LOSS_PCT). */
  handStopLossPct: number;
  /** Copies: skip a coin when this many others launched under its exact name in copyNameWaveMin (0 = off). */
  copyNameWaveMax: number;
  copyNameWaveMin: number;
  /** Copies: no stop loss for this long after our buy, s (COPY_STOP_GRACE_SEC, 0 = off). */
  copyStopGraceSec: number;
  /**
   * Copied wallets whose adds (buying more of a coin we copied) make us sell, from COPY_ADD_EXIT.
   * Default: none. Adds of wallets not listed are held through.
   */
  copyAddExit: string[];
  /** Copied wallets whose sell makes us sell a copy that is red at that moment, from COPY_RED_EXIT; ["all"] = every wallet. */
  copyRedExit: string[];
  /** 0 = off. */
  copyPauseLossSol: number;
  /** Stop new copy buys from a wallet after this many losing copies in a row today. 0 = off. */
  copyPauseStreak: number;
  /** Copy only coins launched within this many minutes. 0 = any age. */
  copyMaxAgeMin: number;
  /** Skip a copy whose price is this % above what the copied wallet paid (curve buys). 0 = off. */
  copyMaxGapPct: number;
  copyGapFrom: "average" | "post";
  /** Copy (and paper-copy) a wallet's buy only if it spent at least this much SOL (COPY_MIN_WALLET_SOL; 0 = off). */
  copyMinWalletSol: number;
  /** Skip a copy when the coin's cap at the copied wallet's price is under this (USD). 0 = off. */
  copyMinCapUsd: number;
  /** Skip a copy when the coin's cap at the copied wallet's price is over this (USD). 0 = off. */
  copyMaxCapUsd: number;
  /** Skip a copy of a coin younger than this, seconds (COPY_MIN_AGE_SEC; 0 = off). Each wallet can override it. */
  copyMinAgeSec: number;
  /** COPY_MAX_CAP_USD was set at or under COPY_MIN_CAP_USD, so it is off. */
  copyMaxCapIgnored: boolean;
  /** Skip a copy when the wallet traded the coin within this many minutes before (COPY_REENTRY_MIN; 0 = off). */
  copyReentryMin: number;
  /** Copy adds: a copy up this % at a new high buys COPY_ADD_SOL more (COPY_ADD_PCT; 0 = off). */
  copyAddPct: number;
  /** SOL each copy add buys (COPY_ADD_SOL; 0 = AUTO_BUY_SOL). */
  copyAddSol: number;
  /** Most adds per copy (COPY_MAX_ADDS). */
  copyMaxAdds: number;
  /** No copy add before the copy is this many seconds old (COPY_ADD_AFTER_SEC). */
  copyAddAfterSec: number;
  /** Seconds between copy adds (COPY_ADD_GAP_SEC). */
  copyAddGapSec: number;
  /** Copies also sell on the trail (TRAIL_START_PCT / TRAIL_GIVEBACK_PCT), whichever comes first. COPY_TRAIL=0 turns it off. */
  copyTrail: boolean;
  /** Background GMGN facts (token info + holders) on every copied coin, logged to data/gmgn.jsonl. Needs GMGN_API_KEY; GMGN_SHADOW=0 turns it off. */
  gmgnShadow: boolean;
  /** Real copies the GMGN shadow looks up a day (UTC), two GMGN calls each; paper copies get half that again. 0 = none. */
  gmgnMaxPerDay: number;
  blockMints: string[];
};

/** An agent number setting: 0 is a real value; unset, blank, negative or not a number takes the default. */
export function agentNumber(raw: string | undefined, fallback: number): number {
  const v = raw?.trim() ? Number(raw) : NaN;
  return Number.isFinite(v) && v >= 0 ? v : fallback;
}

/** AGENT_MAX_USD_DAY: 0 is a real budget (no automatic spending). Unset or not a number = $5. */
export const agentMaxUsd = (raw: string | undefined): number => agentNumber(raw, 5);

/** Whether the agent starts on. AGENT_ON=0 always wins; otherwise the Agent tab's saved switch, else on. */
export function agentStartsOn(env: string | undefined, saved: unknown): boolean {
  if (env === "0") return false;
  return typeof saved === "boolean" ? saved : true;
}

/** A number setting as written: unset, blank or only spaces = the fallback; anything else as Number() reads it (NaN for junk). */
function num(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  return raw ? Number(raw) : fallback;
}

function positive(name: string, fallback: number): number {
  const n = num(name, fallback);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a number above 0`);
  return n;
}

/**
 * COPY_HOLD_GIVEBACK_PCT: a number outside 1-90 (0 included) takes 50 rather than stopping startup, since a desk that
 * will not start runs no exits; text that is not a number still stops it, as every other setting does.
 */
function holdGiveback(): number {
  const g = num("COPY_HOLD_GIVEBACK_PCT", 50);
  if (Number.isNaN(g)) throw new Error("COPY_HOLD_GIVEBACK_PCT must be a number");
  return g >= 1 && g <= 90 ? g : 50;
}

/** A number setting, 0 or above (0 = off). Unset or blank takes the default; anything else that is not a number stops startup. */
function nonNegative(name: string, fallback: number): number {
  const n = num(name, fallback);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a number, 0 or above`);
  return n;
}

/** ROTATE_AT_UTC: a whole hour 0-23, or unset (off). Anything else stops startup. */
function rotateHour(): number | null {
  if (!process.env.ROTATE_AT_UTC?.trim()) return null;
  const h = num("ROTATE_AT_UTC", 0);
  if (!Number.isInteger(h) || h < 0 || h > 23) throw new Error("ROTATE_AT_UTC must be a whole hour, 0 to 23");
  return h;
}

/** REBATE_ADDRESS: a Solana address, or unset (off). Anything else stops startup; the value is never echoed (a pasted secret key). */
function rebateAddress(): string | null {
  const raw = process.env.REBATE_ADDRESS?.trim();
  if (!raw) return null;
  if (!isAddress(raw)) throw new Error("REBATE_ADDRESS must be a Solana wallet address");
  return raw;
}

/** ROTATE_FUND_SOL: SOL each new bot wallet gets, written like 0.5. Unset = auto rotation off. */
function rotateFund(): string | null {
  const raw = process.env.ROTATE_FUND_SOL?.trim();
  if (!raw) return null;
  if (!/^\d+(\.\d+)?$/.test(raw) || !(Number(raw) > 0)) throw new Error("ROTATE_FUND_SOL must be SOL above 0, written like 0.5");
  return raw;
}

// Wallets copied from the desk's Wallets panel (data/wallets.json), the only copy list. Copy mode needs one.
// On globalThis, like the engine: instrumentation and routes can load separate copies of this module.
const panel = globalThis as typeof globalThis & { __pfbotPanelCopies?: boolean };

/** The auto engine says whether the Wallets panel copies any wallet. */
export function setPanelCopies(on: boolean): void {
  panel.__pfbotPanelCopies = on;
}

export function heliusRpc(key: string): string {
  return `https://mainnet.helius-rpc.com/?api-key=${encodeURIComponent(key)}`;
}

// .env is read once at boot, so settings() is too: it runs several times per price tick. The panel's
// copy flag is the one input that changes while running, so it is part of the key.
let cached: { copies: boolean; v: number; s: Settings; env: Settings } | null = null;

/** Drop the cached settings (tests change process.env between calls). */
export function clearSettingsCache(): void {
  cached = null;
}

export function settings(): Settings {
  return current().s;
}

/** Settings as .env has them, before the desk switches: for timers started once at boot, so a switch turned back on works without a restart. */
export function envSettings(): Settings {
  return current().env;
}

function current(): NonNullable<typeof cached> {
  const copies = panel.__pfbotPanelCopies === true;
  const v = switchesVersion();
  if (cached?.copies === copies && cached.v === v) return cached;
  const env = readSettings();
  cached = { copies, v, env, s: applySwitches(env) };
  return cached;
}

/** Each desk switch for the Settings tab: what .env has (envOn: the rule is set up there) and whether the desk turned it off. */
export function switchStates() {
  const env = envSettings();
  const envOn: Record<(typeof SWITCHES)[number]["key"], boolean> = {
    buying: env.autoBuy,
    copyAdds: env.copyAddPct > 0 && env.copyMaxAdds > 0,
    copyTrail: env.copyTrailStartPct > 0,
    copyTakeProfit: true,
    away: true,
  };
  return SWITCHES.map((sw) => ({ ...sw, envOn: envOn[sw.key], off: switchedOff(sw.key) === switchDefaultOn(sw.key) }));
}

/** A switch with no saved change: on, but for the copy exits, which start as .env has them. */
export function switchDefaultOn(key: string): boolean {
  const env = envSettings();
  return key === "away" ? false : key === "copyTrail" ? env.copyTrail : key === "copyTakeProfit" ? env.copyTakeProfitPct > 0 : true;
}

/** The desk switches (lib/switches.ts) on top of .env: each one only turns a rule off, but for the copy exits. */
export function applySwitches(env: Settings, boot = bootSenderRegion()): Settings {
  const s = { ...env };
  if (switchedOff("buying")) s.autoBuy = false;
  if (switchedOff("copyAdds")) s.copyAddPct = 0;
  if (switchedOff("copyTrail")) s.copyTrail = !env.copyTrail;
  if (switchedOff("copyTakeProfit")) s.copyTakeProfitPct = env.copyTakeProfitPct > 0 ? 0 : AWAY.takeProfitPct;
  if (switchedOff("away")) Object.assign(s, { copyStopLossPct: AWAY.stopLossPct, copyTakeProfitPct: AWAY.takeProfitPct });
  // The desk's Sender choice; with none, a closed legacy .env URL moves to the standard host (no API key: stays as is).
  const region = senderRegion() ?? (env.senderUrl && env.heliusKey && isLegacySender(env.senderUrl) ? "mainnet" : null);
  if (region && env.heliusKey) s.senderUrl = regionSenderUrl(region);
  // The boot choice, not the live one: connections are made once and lazily, so a mid-session switch must not
  // split a trade's reads (or its warm sockets) across two hosts. A switch moves reads at the next restart.
  if (gatekeeperReads(env, boot)) {
    if (s.rpcUrl) s.rpcUrl = onGatekeeper(s.rpcUrl);
    if (s.tradeRpcUrl) s.tradeRpcUrl = onGatekeeper(s.tradeRpcUrl);
  }
  return s;
}

/** Helius reads and websockets on Gatekeeper: the boot Sender choice (or the given one), or with none a .env HELIUS_SENDER_URL already there. Needs HELIUS_API_KEY. */
export function gatekeeperReads(env: Settings, boot = bootSenderRegion()): boolean {
  return Boolean(env.heliusKey) && (boot ?? (isGatekeeper(env.senderUrl) ? "gatekeeper" : null)) === "gatekeeper";
}

/** Would a desk restart move the RPC reads (rpcUrl or tradeRpcUrl)? It boots with the saved Sender choice. */
export function restartMovesReads(): boolean {
  const now = settings();
  const next = applySwitches(envSettings(), savedSenderRegion());
  return next.rpcUrl !== now.rpcUrl || next.tradeRpcUrl !== now.tradeRpcUrl;
}

/**
 * COPY_WALLET_TIME_STOP: "wallet:seconds" pairs, comma separated -> { wallet: seconds }. A bad pair is skipped
 * (a typo must not stop the server); seconds must be positive. Exported for its test.
 */
export function walletSeconds(raw: string | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const part of (raw ?? "").split(",")) {
    const m = /^\s*([1-9A-HJ-NP-Za-km-z]{32,44})\s*:\s*(\d+(?:\.\d+)?)\s*$/.exec(part);
    if (m && Number(m[2]) > 0) out[m[1]!] = Number(m[2]);
  }
  return out;
}

function readSettings(): Settings {
  const copyMinCapUsd = nonNegative("COPY_MIN_CAP_USD", 0);
  // At or under the min it would skip every copy: off instead, and said so on the settings page (a missing or extra zero).
  const maxCapRaw = nonNegative("COPY_MAX_CAP_USD", 0);
  // Background extras: off unless asked for with =1.
  const gmgnKey = Boolean(process.env.GMGN_API_KEY?.trim());
  const trailGivebackPct = Math.min(90, positive("TRAIL_GIVEBACK_PCT", 20));
  const trailStartPct = nonNegative("TRAIL_START_PCT", 0);
  const heliusKey = process.env.HELIUS_API_KEY?.trim() || undefined;
  const tip = num("TIP_LAMPORTS", 1_000_000);
  // Same cap as SLIPPAGE_BPS: at 100% or more the minimum SOL out is zero, so a sell has no price floor.
  const exitSlip = num("EXIT_SLIPPAGE_BPS", 2000);
  if (!Number.isInteger(exitSlip) || exitSlip <= 0 || exitSlip > 5_000) {
    throw new Error("EXIT_SLIPPAGE_BPS must be an integer from 1 to 5000");
  }
  const slip = num("SLIPPAGE_BPS", 500);
  if (!Number.isInteger(tip) || tip < SENDER_MIN_TIP) {
    throw new Error(`TIP_LAMPORTS must be an integer of at least ${SENDER_MIN_TIP}`);
  }
  const tipMin = num("TIP_MIN_LAMPORTS", SENDER_MIN_TIP);
  if (!Number.isInteger(tipMin) || tipMin < SENDER_MIN_TIP || tipMin > tip) {
    throw new Error(`TIP_MIN_LAMPORTS must be an integer from ${SENDER_MIN_TIP} to TIP_LAMPORTS`);
  }
  if (!Number.isInteger(slip) || slip < 0 || slip > 5_000) {
    throw new Error("SLIPPAGE_BPS must be an integer from 0 to 5000");
  }
  return {
    walletSecret: process.env.WALLET_SECRET?.trim() || null,
    // The tape and trades read through the same RPC: SOLANA_RPC_URL, else Helius from HELIUS_API_KEY.
    rpcUrl: process.env.SOLANA_RPC_URL?.trim() || (heliusKey ? heliusRpc(heliusKey) : null),
    tradeRpcUrl: process.env.TRADE_RPC_URL?.trim() || process.env.SOLANA_RPC_URL?.trim() || (heliusKey ? heliusRpc(heliusKey) : null),
    senderUrl: process.env.HELIUS_SENDER_URL?.trim() || null,
    heliusKey,
    heliusProjectId: process.env.HELIUS_PROJECT_ID?.trim() || null,
    rebateAddress: rebateAddress(),
    maxBuySol: process.env.MAX_BUY_SOL?.trim() || "0.05",
    slippageBps: slip,
    tipLamports: tip,
    // 0 by default: the full tip on every send (Sender's fast path). Opt in to cheaper, slower sends.
    feePct: nonNegative("FEE_PCT", 0),
    tipMin,
    live: process.env.PUMP_LIVE === "1",
    autoExit: process.env.AUTO_EXIT === "1",
    takeProfitPct: positive("TAKE_PROFIT_PCT", 100),
    stopLossPct: positive("STOP_LOSS_PCT", 10),
    maxOpen: positive("MAX_OPEN", 3),
    maxDailyLossSol: positive("MAX_DAILY_LOSS_SOL", 5),
    // A stop loss fires into a falling price: getting out matters more than the last few %.
    exitSlippageBps: exitSlip,
    sellMaxImpactPct: Math.min(SELL_CONFIRMED_MAX_IMPACT_PCT, Math.max(1, nonNegative("SELL_MAX_IMPACT_PCT", 3))),
    timeStopSec: Math.max(0, num("TIME_STOP_SEC", 0) || 0),
    timeStopMinPct: num("TIME_STOP_MIN_PCT", 0) || 0,
    trailStartPct,
    // Above 0 and at most 90; 0 or a typo stops startup (it used to turn silently into 20).
    trailGivebackPct,
    autoBuy: process.env.AUTO_BUY === "1",
    // Needs GMGN: its rows come from the trenches list.
    tapeLight:
      (process.env.TAPE_PRICING === "light" || (process.env.TAPE_PRICING !== "full" && process.env.AUTO_EXIT === "1")),
    copyTakeProfitPct: nonNegative("COPY_TAKE_PROFIT_PCT", 0),
    j7TakeProfitPct: nonNegative("J7_TAKE_PROFIT_PCT", 100),
    copyWalletTimeStop: walletSeconds(process.env.COPY_WALLET_TIME_STOP),
    copyTimeStopSec: nonNegative("COPY_TIME_STOP_SEC", 0),
    copyTimeStopMaxCapUsd: nonNegative("COPY_TIME_STOP_MAX_CAP_USD", 15_000),
    copyBigCapMaxSec: nonNegative("COPY_BIG_CAP_MAX_SEC", 600),
    copyHoldPct: nonNegative("COPY_HOLD_PCT", 30),
    copyHoldGivebackPct: holdGiveback(),
    copySizePct: nonNegative("COPY_SIZE_PCT", 0),
    copyBigBuyAtSol: nonNegative("COPY_BIG_BUY_AT_SOL", 0),
    copyBigBuySol: nonNegative("COPY_BIG_BUY_SOL", 0),
    copySizeDownAtUsd: nonNegative("COPY_SIZE_DOWN_AT_USD", 0),
    copySizeDownPct: nonNegative("COPY_SIZE_DOWN_PCT", 50),
    copyLowCapUsd: nonNegative("COPY_LOW_CAP_USD", 0),
    copyLowCapSol: nonNegative("COPY_LOW_CAP_SOL", 0),
    copyFreeAtPct: nonNegative("COPY_FREE_AT_PCT", 0),
    copyFreeSellPct: Math.min(90, positive("COPY_FREE_SELL_PCT", 50)),
    copyTrailStartPct: nonNegative("COPY_TRAIL_START_PCT", trailStartPct),
    copyTrailGivebackPct: Math.min(90, positive("COPY_TRAIL_GIVEBACK_PCT", trailGivebackPct)),
    copyMaxLateMs: nonNegative("COPY_MAX_LATE_MS", 1200),
    rotateAtUtc: rotateHour(),
    rotateFundSol: rotateFund(),
    rotateMaxWaitMin: positive("ROTATE_MAX_WAIT_MIN", 15),
    copyTxStream: process.env.COPY_TX_STREAM !== "0",
    copyStopLossPct: positive("COPY_STOP_LOSS_PCT", 35),
    handStopLossPct: positive("HAND_STOP_LOSS_PCT", 50),
    copyStopGraceSec: nonNegative("COPY_STOP_GRACE_SEC", 5),
    copyNameWaveMax: Math.floor(nonNegative("COPY_NAME_WAVE_MAX", 3)),
    copyNameWaveMin: nonNegative("COPY_NAME_WAVE_MIN", 60) || 60,
    copyAddExit: [...new Set((process.env.COPY_ADD_EXIT ?? "").match(/[1-9A-HJ-NP-Za-km-z]{32,44}/g) ?? [])],
    copyRedExit: process.env.COPY_RED_EXIT?.trim().toLowerCase() === "all" ? ["all"] : [...new Set(process.env.COPY_RED_EXIT?.match(/[1-9A-HJ-NP-Za-km-z]{32,44}/g) ?? [])],
    copyPauseLossSol: nonNegative("COPY_PAUSE_LOSS_SOL", 0.3),
    copyPauseStreak: nonNegative("COPY_PAUSE_STREAK", 5),
    copyMaxAgeMin: nonNegative("COPY_MAX_AGE_MIN", 60),
    copyMaxGapPct: nonNegative("COPY_MAX_GAP_PCT", 15),
    copyGapFrom: process.env.COPY_GAP_FROM?.trim().toLowerCase() === "post" ? "post" : "average",
    copyMinWalletSol: nonNegative("COPY_MIN_WALLET_SOL", 0),
    copyMinCapUsd,
    // 1 min+ 7 of 11, +2.87.
    copyMinAgeSec: nonNegative("COPY_MIN_AGE_SEC", 60),
    // At or under the min it would skip every copy: off instead, and said so (a missing or extra zero).
    copyMaxCapUsd: maxCapRaw > 0 && maxCapRaw <= copyMinCapUsd ? 0 : maxCapRaw,
    copyMaxCapIgnored: maxCapRaw > 0 && maxCapRaw <= copyMinCapUsd,
    // opt-in: up to 0.4 s and 3 RPC calls on some copy buys. COPY_FIRST_BUY_ONLY=1: any earlier trade, however old.
    copyReentryMin: process.env.COPY_FIRST_BUY_ONLY === "1" ? Infinity : nonNegative("COPY_REENTRY_MIN", 0),
    copyAddPct: nonNegative("COPY_ADD_PCT", 0),
    copyAddSol: nonNegative("COPY_ADD_SOL", 0),
    copyMaxAdds: Math.floor(nonNegative("COPY_MAX_ADDS", 1)),
    copyAddAfterSec: nonNegative("COPY_ADD_AFTER_SEC", 60),
    copyAddGapSec: nonNegative("COPY_ADD_GAP_SEC", 0),
    copyTrail: process.env.COPY_TRAIL !== "0",
    gmgnShadow: process.env.GMGN_SHADOW !== "0" && gmgnKey,
    gmgnMaxPerDay: nonNegative("GMGN_MAX_PER_DAY", 300),
    // Coins never bought (comma list), on top of the ones in lib/trade.ts. Selling still works.
    blockMints: (process.env.BLOCK_MINTS ?? "").split(/[\s,]+/).filter(Boolean),
    autoBuySol: process.env.AUTO_BUY_SOL?.trim() || process.env.MAX_BUY_SOL?.trim() || "0.05",
  };
}

/**
 * COPY_WALLET entries (comma or space separated). Each may be a plain address, quoted, "name:<address>" or a
 * pump.fun profile link: the address is the part that is exactly one base58 address. An entry with none is
 * kept as typed, so the caller can report it instead of quietly copying some substring of it.
 */
export function copyWalletEntries(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(/[\s,]+/)
        .filter(Boolean)
        .map((entry) => entry.replace(/^["']|["']$/g, "").split(/[/:?#=&]/).find((part) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(part)) ?? entry),
    ),
  ];
}

/** Values the page may show. No key, no RPC URL. */
export function publicConfig() {
  const s = settings();
  return {
    live: s.live,
    maxBuySol: s.maxBuySol,
    slippageBps: s.slippageBps,
    tipLamports: s.tipLamports,
    hasWallet: Boolean(s.walletSecret && s.rpcUrl && s.senderUrl),
  };
}

/** One line of the Settings tab: a feature or setting, whether it is running, its value, and the .env name. */
export type SetupItem = { label: string; on: boolean | null; value: string; env: string; note: string };

/**
 * Every setting the bot reads, grouped for the Settings tab. `on` is whether the feature really runs
 * (a buy rule also needs AUTO_EXIT=1 and AUTO_BUY=1); null for plain values. No keys or URLs.
 */
/** A trail that arms at +start and sells `give`% off the peak can sell below entry: start < give / (1 − give). */
export function trailLoses(startPct: number, givePct: number): boolean {
  return startPct > 0 && (1 + startPct / 100) * (1 - givePct / 100) < 1;
}

export function describeSettings(s: Settings, copyOn: boolean): { group: string; items: SetupItem[] }[] {
  const buying = s.autoExit && s.autoBuy;
  const yes = (b: boolean) => (b ? "on" : "off");
  const trail = s.trailStartPct > 0;
  return [
    {
      group: "Trading",
      items: [
        { label: "Live trading", on: s.live, value: yes(s.live), env: "PUMP_LIVE", note: "Off: buys and sells only return a quote" },
        { label: "Auto engine", on: s.autoExit, value: yes(s.autoExit), env: "AUTO_EXIT", note: "Runs the exits; auto buying needs it" },
        { label: "Auto buying", on: buying, value: yes(s.autoBuy), env: "AUTO_BUY", note: "Lets copies and copy adds buy" },
        { label: "Auto buy size", on: null, value: `${s.autoBuySol} SOL`, env: "AUTO_BUY_SOL", note: "Each copy and copy add (blank = MAX_BUY_SOL); Smaller copies at big caps can cut it" },
        { label: "Copy size", on: s.copySizePct > 0, value: s.copySizePct > 0 ? `${s.copySizePct}% of the wallet's buy, up to ${s.maxBuySol} SOL` : "off: AUTO_BUY_SOL", env: "COPY_SIZE_PCT", note: "A copy buys this share of the SOL the copied wallet paid. Unknown (some off-pump buys) or off: AUTO_BUY_SOL. Copy adds buy COPY_ADD_SOL. Smaller copies at big caps can cut both" },
        { label: "Big wallet buy", on: s.copyBigBuyAtSol > 0 && s.copyBigBuySol > 0, value: s.copyBigBuyAtSol > 0 && s.copyBigBuySol > 0 ? `${s.copyBigBuyAtSol}+ SOL wallet buy: ${copyBuySol(s.copyBigBuyAtSol, s.copySizePct, Number(s.maxBuySol), { atSol: s.copyBigBuyAtSol, sol: s.copyBigBuySol })} SOL` : "off", env: "COPY_BIG_BUY_AT_SOL / COPY_BIG_BUY_SOL", note: `A copied wallet buy this big (after pump's ~1.25% fee) is copied at this size when Copy size is off; with Copy size on, this size caps it; smaller ones as Copy size says. A min-cap recheck uses Copy size. Smaller copies at big caps can cut it.${s.copyBigBuySol > Number(s.maxBuySol) ? ` Capped: COPY_BIG_BUY_SOL is above MAX_BUY_SOL (${s.maxBuySol})` : ""}` },
        { label: "Smaller copies at big caps", on: sizeDownOn(s.copySizeDownAtUsd, s.copySizeDownPct), value: sizeDownOn(s.copySizeDownAtUsd, s.copySizeDownPct) ? `$${s.copySizeDownAtUsd.toLocaleString()}+ cap: ${s.copySizeDownPct}% of size` : "off", env: "COPY_SIZE_DOWN_AT_USD / COPY_SIZE_DOWN_PCT", note: `A copy at this market cap or more, or at an unknown cap (off-pump, priced in another token), buys this share of the size above, and so do its adds.${s.copySizeDownAtUsd > 0 && s.copySizeDownPct >= 100 ? ` Off: COPY_SIZE_DOWN_PCT ${s.copySizeDownPct} is 100 or more` : ""}` },
        { label: "Low-cap copy size", on: s.copyLowCapUsd > 0 && s.copyLowCapSol > 0, value: s.copyLowCapUsd > 0 && s.copyLowCapSol > 0 ? `under $${s.copyLowCapUsd.toLocaleString()} cap: ${s.copyLowCapSol} SOL` : "off", env: "COPY_LOW_CAP_USD / COPY_LOW_CAP_SOL", note: `A copy at a measured market cap under this buys at most this size (a ceiling: a smaller copy keeps its size), and its adds are cut by the same share. Unknown, off-pump and other-quote caps are not low, nor any cap at or over the big-cap line.${sizeDownOn(s.copySizeDownAtUsd, s.copySizeDownPct) && s.copyLowCapUsd > s.copySizeDownAtUsd ? ` Overlaps: COPY_LOW_CAP_USD is above COPY_SIZE_DOWN_AT_USD (that line wins)` : ""}` },
        { label: "Largest buy", on: null, value: `${s.maxBuySol} SOL`, env: "MAX_BUY_SOL", note: "Any buy above this is refused, by hand too" },
        { label: "Buy slippage", on: null, value: `${s.slippageBps / 100}%`, env: "SLIPPAGE_BPS", note: "" },
        { label: "Sell slippage", on: null, value: `${s.exitSlippageBps / 100}%`, env: "EXIT_SLIPPAGE_BPS", note: "Wide on purpose: getting out matters more" },
        { label: "Tip per send", on: null, value: `${s.tipLamports / 1e9} SOL`, env: "TIP_LAMPORTS", note: "Helius Sender tip: the most any send pays, and what stop loss, dev-sold, time stop and trail exits always pay" },
        { label: "Backrun rebates", on: s.rebateAddress != null, value: s.rebateAddress ? `to ${s.rebateAddress.slice(0, 4)}…${s.rebateAddress.slice(-4)}` : "off", env: "REBATE_ADDRESS", note: "Helius pays this wallet half of any arbitrage profit our sends create, in SOL. Unproven on Sender: check the wallet for incoming SOL" },
        { label: "Fees per send", on: s.feePct > 0, value: s.feePct > 0 ? `${s.feePct}% of the trade, tip ${s.tipMin / 1e9}-${s.tipLamports / 1e9} SOL` : "fixed (TIP_LAMPORTS)", env: "FEE_PCT", note: "Tip plus priority fee sized to the trade (buys, trims, desk sells). A tip under 0.001 SOL goes through Sender's SWQoS-only path: cheaper, can land slower. TIP_MIN_LAMPORTS is the floor. FEE_PCT=0 pays TIP_LAMPORTS on every send" },
      ],
    },
    {
      group: "Buy rules",
      items: [
        { label: "Copy trading", on: buying && copyOn, value: copyOn ? "on" : "no wallet copied", env: "Wallets panel", note: "Buys when a copied wallet buys" },
        { label: "Copy only coins under", on: null, value: s.copyMaxAgeMin > 0 ? `${s.copyMaxAgeMin} min old` : "any age", env: "COPY_MAX_AGE_MIN", note: "Set on the Copy wallets panel, up to 1440 min; that value wins over .env. Delete data/copy-max-age.json to go back to .env" },
        { label: "Copy min market cap", on: s.copyMinCapUsd > 0, value: s.copyMinCapUsd > 0 ? `$${s.copyMinCapUsd.toLocaleString()}+` : "off", env: "COPY_MIN_CAP_USD", note: "Skips a copy of a coin whose cap is under this at the copied wallet's price (the price its buy left the curve at, else its average fill). No extra read. A buy whose price the logs do not show is not skipped. Recheck: set on the Copy wallets panel (seconds, 0 = off): a skipped coin is looked at once more then (one curve read) and copied if its cap is between this and 3x this (and under COPY_MAX_CAP_USD when set) and the wallet still holds it" },
        { label: "Copy max market cap", on: s.copyMaxCapUsd > 0, value: s.copyMaxCapUsd > 0 ? `under $${s.copyMaxCapUsd.toLocaleString()}` : s.copyMaxCapIgnored ? "off: not above the min cap" : "off", env: "COPY_MAX_CAP_USD", note: "Skips a copy of a coin whose cap is over this at the copied wallet's price (as the min cap reads it). No extra read. A buy whose price the logs do not show is not skipped" },
        { label: "Copy min coin age", on: s.copyMinAgeSec > 0, value: s.copyMinAgeSec > 0 ? `${s.copyMinAgeSec}s+` : "off", env: "COPY_MIN_AGE_SEC", note: "Skips a copy of a coin launched less than this long ago. Dated by the bot's launch archive (free), else the DexScreener read the max age makes; a coin with no known launch time is copied. Each wallet can have its own on its drawer" },
        { label: "Copy min wallet buy", on: s.copyMinWalletSol > 0, value: s.copyMinWalletSol > 0 ? `${s.copyMinWalletSol}+ SOL` : "off", env: "COPY_MIN_WALLET_SOL", note: "Skips a wallet's small buys (bait, bumps). Only where the logs show what it paid (pump curve, PumpSwap)" },
        { label: "Copy re-entry cooldown", on: s.copyReentryMin > 0, value: s.copyReentryMin === Infinity ? "any earlier trade (first buys only)" : s.copyReentryMin > 0 ? `${s.copyReentryMin} min` : "off", env: "COPY_REENTRY_MIN, COPY_FIRST_BUY_ONLY", note: "Skips a wallet's buy of a coin it traded within this window: rebuys that pump into copy bots (649o, A39FA7). A re-entry days later still copies. Its token account history, one RPC call per program; a read slower than 400 ms buys anyway" },
        { label: "Copy adds", on: s.copyAddPct > 0 && s.copyMaxAdds > 0, value: s.copyAddPct > 0 && s.copyMaxAdds > 0 ? `at +${s.copyAddPct}% and a new high, up to ${s.copyMaxAdds}` : "off", env: "COPY_ADD_PCT, COPY_ADD_SOL, COPY_MAX_ADDS, COPY_ADD_AFTER_SEC, COPY_ADD_GAP_SEC", note: "Our own add to a running copy, COPY_ADD_SOL each (unset: AUTO_BUY_SOL), after COPY_ADD_AFTER_SEC and COPY_ADD_GAP_SEC apart (defaults 60 s and 0 s). Any venue (a graduated copy adds on its pool, with no price cap)" },
        { label: "Copy tx stream", on: s.copyTxStream && Boolean(s.heliusKey) && streamUp(), value: !s.copyTxStream ? "off" : s.heliusKey ? streamStatus() : "off: needs HELIUS_API_KEY", env: "COPY_TX_STREAM", note: "Copied wallets' txs pushed whole by Helius (transactionSubscribe): an off-pump buy needs no tx read (~1 s). Same arrival as the log feed; the logs act at once, and a tx read races the stream's copy if the stream missed it" },
        { label: "Copy late limit", on: s.copyMaxLateMs > 0, value: s.copyMaxLateMs > 0 ? `${s.copyMaxLateMs} ms` : "off", env: "COPY_MAX_LATE_MS", note: `Skips a copy not sent this long after we saw the wallet's trade. Late copies fill at worse prices.${s.copyMaxLateMs > 0 && s.copyMaxLateMs < 1500 && !(s.copyTxStream && s.heliusKey && streamUp()) ? ". The tx stream is not up: off-pump copies wait about 1 s for their tx read, so most are skipped as too late" : ""}` },
        { label: "Copy price gap limit", on: null, value: s.copyMaxGapPct > 0 ? `${s.copyMaxGapPct}% over their ${s.copyGapFrom === "post" ? "post-trade price" : "average price"}` : "off", env: "COPY_MAX_GAP_PCT, COPY_GAP_FROM", note: "Skips a copy whose price already ran past theirs. COPY_GAP_FROM=post measures from the price their own buy left the curve at (only the move after them counts): a big buy is above its own average before anyone else trades. Each copy row logs both gaps (gapAvgPct, gapPostPct)" },
      ],
    },
    {
      group: "Exits",
      items: [
        trail
          ? { label: "Trailing stop", on: true, value: `from +${s.trailStartPct}%, sells ${s.trailGivebackPct}% off the peak${trailLoses(s.trailStartPct, s.trailGivebackPct) ? " (can sell below entry)" : ""}`, env: "TRAIL_START_PCT, TRAIL_GIVEBACK_PCT", note: "Replaces the fixed take profit" }
          : { label: "Take profit", on: true, value: `+${s.takeProfitPct}%`, env: "TAKE_PROFIT_PCT", note: "TRAIL_START_PCT above 0 switches to a trailing stop" },
        { label: "Stop loss", on: true, value: `−${s.stopLossPct}%`, env: "STOP_LOSS_PCT", note: "Not for copies (copy stop)" },
        { label: "Time stop", on: s.timeStopSec > 0, value: s.timeStopSec > 0 ? `${s.timeStopSec}s to reach +${s.timeStopMinPct}%` : "off", env: "TIME_STOP_SEC, TIME_STOP_MIN_PCT", note: "Not for copies, not once the trail is armed" },
        { label: "Copy stop loss", on: true, value: `−${s.copyStopLossPct}%${s.copyStopGraceSec > 0 ? `, none in the first ${s.copyStopGraceSec}s` : ""}`, env: "COPY_STOP_LOSS_PCT, COPY_STOP_GRACE_SEC", note: "The copied wallet's sells are ignored: copies exit on this stop, the trail, take profit or a time stop" },
        { label: "Copy time stop per wallet", on: Object.keys(s.copyWalletTimeStop).length > 0, value: Object.keys(s.copyWalletTimeStop).length ? Object.entries(s.copyWalletTimeStop).map(([w, sec]) => `${w.slice(0, 4)}…${w.slice(-4)}: ${sec}s`).join(", ") : "off", env: "COPY_WALLET_TIME_STOP", note: "That wallet's copies are sold in full this long after our buy, up or down; the copy stop still exits sooner." },
        { label: "Copy time stop", on: s.copyTimeStopSec > 0, value: s.copyTimeStopSec > 0 ? `${s.copyTimeStopSec}s, up or down` : "off", env: "COPY_TIME_STOP_SEC", note: "Wallets with no time stop of their own (Wallets table, COPY_WALLET_TIME_STOP; 0 on the desk = none)" },
        { label: "Hold running copies", on: s.copyHoldPct > 0, value: s.copyHoldPct > 0 ? `at +${s.copyHoldPct}%, sold on a ${s.copyHoldGivebackPct}% drop from the peak` : "off", env: "COPY_HOLD_PCT, COPY_HOLD_GIVEBACK_PCT", note: "A copy at this gain when its time stop comes due is held: no time stop or take profit. It sells on the drop from its peak, back at entry, or at the stop loss. Wallets with a runner trim instead. Hold on an open copy does the same by hand." },
        { label: "Free the trade", on: s.copyFreeAtPct > 0, value: s.copyFreeAtPct > 0 ? `sells ${s.copyFreeSellPct}% at +${s.copyFreeAtPct}%, holds the rest` : "off", env: "COPY_FREE_AT_PCT, COPY_FREE_SELL_PCT", note: "Once per copy, before take profit. The rest is held: no time stop or take profit, sold on the COPY_HOLD_GIVEBACK_PCT drop from its peak, back at entry, or at the stop loss. Not for a wallet runner" },
        { label: "Copy time stop only under", on: s.copyTimeStopMaxCapUsd > 0, value: s.copyTimeStopMaxCapUsd > 0 ? `$${s.copyTimeStopMaxCapUsd.toLocaleString()} cap at our fill` : "off: every copy", env: "COPY_TIME_STOP_MAX_CAP_USD", note: "Copies bought at this market cap or more take the big-cap max hold below instead of the time stops above. 0 = no cap limit: every copy gets its time stop." },
        { label: "Big-cap copy max hold", on: s.copyTimeStopMaxCapUsd > 0 && s.copyBigCapMaxSec > 0, value: s.copyTimeStopMaxCapUsd > 0 && s.copyBigCapMaxSec > 0 ? `${s.copyBigCapMaxSec}s, up or down` : "off", env: "COPY_BIG_CAP_MAX_SEC", note: "Copies at or over that cap are sold in full this long after our buy, for wallets with a time stop (0 on the desk stays none). Off with the cap rule off" },
        { label: "Copies use the trail", on: s.copyTrail && s.copyTrailStartPct > 0 && !(s.copyTakeProfitPct > 0), value: s.copyTakeProfitPct > 0 ? "no: COPY_TAKE_PROFIT_PCT replaces it" : s.copyTrail && s.copyTrailStartPct > 0 ? `from +${s.copyTrailStartPct}%, sells ${s.copyTrailGivebackPct}% off the peak${trailLoses(s.copyTrailStartPct, s.copyTrailGivebackPct) ? " (can sell below entry)" : ""}` : "off", env: "COPY_TRAIL, COPY_TRAIL_START_PCT, COPY_TRAIL_GIVEBACK_PCT", note: "Unset: the main trail. A start under giveback/(1 − giveback) can sell at a loss" },
        { label: "j7tracker take profit", on: s.j7TakeProfitPct > 0, value: s.j7TakeProfitPct > 0 ? `sells it all at +${s.j7TakeProfitPct}%` : "off", env: "J7_TAKE_PROFIT_PCT", note: "Coins launched through j7tracker.io (their metadata is on metadata.j7tracker.io). Over the trail, free trim and runner; Hold on the coin turns it off" },
        { label: "Copy take profit", on: s.copyTakeProfitPct > 0, value: s.copyTakeProfitPct > 0 ? `sells it all at +${s.copyTakeProfitPct}%` : "off", env: "COPY_TAKE_PROFIT_PCT", note: "Replaces the copy trail. The copy stop loss still exits too; the copied wallet's sells are ignored" },
        { label: "Sell copies when the wallet adds", on: s.copyAddExit.length > 0, value: `${s.copyAddExit.length} wallet${s.copyAddExit.length === 1 ? "" : "s"}`, env: "COPY_ADD_EXIT", note: "" },
        { label: "Sell red copies when the wallet sells", on: s.copyRedExit.length > 0, value: s.copyRedExit[0] === "all" ? "every wallet" : `${s.copyRedExit.length} wallet${s.copyRedExit.length === 1 ? "" : "s"}`, env: "COPY_RED_EXIT", note: "Only a copy below entry when the wallet sells; green copies keep their own exits" },
      ],
    },
    {
      group: "Limits",
      items: [
        { label: "Open positions", on: null, value: `${s.maxOpen} at most`, env: "MAX_OPEN", note: "Stops new coins only: adds to held coins still go out" },
        { label: "Wallet rotation", on: s.rotateAtUtc != null && s.rotateFundSol != null, value: s.rotateAtUtc != null && s.rotateFundSol != null ? `daily from ${s.rotateAtUtc}:00 UTC, ${s.rotateFundSol} SOL each` : s.rotateAtUtc != null ? "off: set ROTATE_FUND_SOL" : "off", env: "ROTATE_AT_UTC, ROTATE_FUND_SOL, ROTATE_MAX_WAIT_MIN", note: "Once a day the bot moves to a new wallet: new buys stop until open positions close, then the treasury (WALLET_SECRET) funds a new wallet and the old one is swept back. A direct sweep: the wallets stay linked on chain. Accounts tab: Rotate now" },
        { label: "Daily loss stop", on: null, value: `${s.maxDailyLossSol} SOL`, env: "MAX_DAILY_LOSS_SOL", note: "No new buys once today's losing trades add up to this (UTC). Wins do not offset it" },
        { label: "Pause a wallet after losing", on: s.copyPauseLossSol > 0, value: s.copyPauseLossSol > 0 ? `${s.copyPauseLossSol} SOL today` : "off", env: "COPY_PAUSE_LOSS_SOL", note: "" },
        { label: "Pause a wallet after losses in a row", on: s.copyPauseStreak > 0, value: s.copyPauseStreak > 0 ? `${s.copyPauseStreak}` : "off", env: "COPY_PAUSE_STREAK", note: "" },
        { label: "Blocked coins", on: s.blockMints.length > 0, value: `${s.blockMints.length}`, env: "BLOCK_MINTS", note: "Never bought, by hand or by a rule" },
      ],
    },
    {
      group: "Data",
      items: [
        { label: "GMGN facts on copies", on: s.gmgnShadow, value: s.gmgnShadow ? `${s.gmgnMaxPerDay}/day` : "off", env: "GMGN_SHADOW, GMGN_MAX_PER_DAY", note: "Logged to data/gmgn.jsonl" },
        { label: "Tape pricing", on: null, value: s.tapeLight ? "light" : "full", env: "TAPE_PRICING", note: "How held coins are priced. Light saves Helius calls" },
      ],
    },
  ];
}
