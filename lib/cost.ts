/** Entry price of a wallet holding, from its own transactions. Pure, so it can be tested without RPC. */

/** index: the token account's place in the tx's account keys. */
export type TokenBalance = { owner?: string; mint: string; amount: string; decimals: number; index?: number };

/** The parts of a confirmed transaction a fill needs. */
export type TxView = {
  keys: string[];
  pre: number[];
  post: number[];
  preTok: TokenBalance[];
  postTok: TokenBalance[];
};

type ParsedBalance = { accountIndex: number; mint: string; owner?: string; uiTokenAmount: { amount: string; decimals: number } };

/** A parsed RPC transaction (getParsedTransaction's shape) as the fill math reads it. */
export function txView(message: { accountKeys: { pubkey: { toBase58(): string } }[] }, meta: { preBalances: number[]; postBalances: number[]; preTokenBalances?: ParsedBalance[] | null; postTokenBalances?: ParsedBalance[] | null }): TxView {
  const row = (b: ParsedBalance): TokenBalance => ({ mint: b.mint, owner: b.owner, amount: b.uiTokenAmount.amount, decimals: b.uiTokenAmount.decimals, index: b.accountIndex });
  return {
    keys: message.accountKeys.map((k) => k.pubkey.toBase58()),
    pre: meta.preBalances,
    post: meta.postBalances,
    preTok: (meta.preTokenBalances ?? []).map(row),
    postTok: (meta.postTokenBalances ?? []).map(row),
  };
}

/** One buy: lamports the wallet paid (fees and tip included) and tokens it got. usd: stablecoins paid (pump.fun's
 * USDC buys, gas sponsored), priced into SOL when the entry is read. */
export type Fill = { lamports: number; tokens: number; usd?: number };

/** USDC, USDT, USDS, PYUSD. */
export const USD_STABLES = new Set(["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", "USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA", "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo"]);

const ui = (row: TokenBalance) => Number(row.amount) / 10 ** row.decimals;

function held(rows: TokenBalance[], owner: string, mint: string): number {
  let sum = 0;
  for (const row of rows) {
    if (row.owner === owner && row.mint === mint) sum += ui(row);
  }
  return sum;
}

/**
 * A buy is a tx where the wallet's tokens went up and its SOL (or a USD stablecoin) went down. Sells,
 * transfers in and airdrops return null.
 */
export function buyFill(tx: TxView, owner: string, mint: string, tokenAccount: string): Fill | null {
  const me = tx.keys.indexOf(owner);
  if (me < 0) return null;
  const tokens = held(tx.postTok, owner, mint) - held(tx.preTok, owner, mint);
  const acct = tx.keys.indexOf(tokenAccount);
  const rent = acct < 0 ? 0 : (tx.post[acct] ?? 0) - (tx.pre[acct] ?? 0);
  const lamports = (tx.pre[me] ?? 0) - (tx.post[me] ?? 0) - Math.max(rent, 0);
  if (!(tokens > 0)) return null;
  // Under a cent is rounding or dust moving beside an airdrop, not a price. The coin itself is never its own price
  // (a USDC -> USDT swap is not a USDT buy).
  const usd = stablesPaid(tx, owner, mint);
  if (usd >= 0.01) return { lamports: Math.max(lamports, 0), tokens, usd };
  if (!(lamports > 0)) return null;
  return { lamports: lamports * (1 - bridgeDustShare(tx, owner, mint)), tokens };
}

const WSOL = "So11111111111111111111111111111111111111112";
const MAX_DUST_SHARE = 0.25;

/**
 * A bridged buy (SOL to a root token on Jupiter, then pump hops) leaves the slippage margin as root-token
 * dust in the wallet (swept to SOL right after the buy). That share of the SOL bought dust, not the coin: the
 * dust gained over what the swap paid out.
 */
function bridgeDustShare(tx: TxView, owner: string, mint: string): number {
  // Each root's share is of what bought it, so stacked roots multiply (5% of A, then 5% of B: 9.75% of the SOL).
  let kept = 1;
  for (const root of new Set(tx.postTok.map((b) => b.mint))) {
    if (root === mint || root === WSOL || USD_STABLES.has(root)) continue;
    const gained = held(tx.postTok, owner, root) - held(tx.preTok, owner, root);
    if (!(gained > 0)) continue;
    let paidOut = 0;
    for (const b of tx.preTok) {
      if (b.mint !== root || b.owner === owner || b.index == null) continue;
      const after = tx.postTok.find((p) => p.index === b.index && p.mint === root);
      // Losses only: the coin's pool and fee accounts gain the root in the same tx.
      paidOut += Math.max(0, ui(b) - (after ? ui(after) : 0));
    }
    if (paidOut > gained) kept *= 1 - gained / paidOut;
  }
  return 1 - kept <= MAX_DUST_SHARE ? 1 - kept : 0;
}

/**
 * A sell's proceeds as the pool paid them, the number its quote predicts: the wallet's SOL gain plus the tx fee and
 * Sender tip, counting its token accounts' lamports as its own. So rent a closed account refunds nets out, and so
 * does wSOL: proceeds left in a wSOL account count, old wSOL unwrapped by the sell does not.
 * ponytail: rent paid to a program account the sell opens (a cashback PDA) reads as slippage; tiny past 0.05 SOL.
 * null: not a sell, or paid partly in a stablecoin (no SOL amount to compare).
 */
export function sellFill(tx: TxView, owner: string, mint: string, feeLamports: number, tipLamports: number): Fill | null {
  const me = tx.keys.indexOf(owner);
  if (me < 0) return null;
  const tokens = held(tx.preTok, owner, mint) - held(tx.postTok, owner, mint);
  if (!(tokens > 0) || -stablesPaid(tx, owner, mint) >= 0.01) return null;
  const mine = new Set([me, ...[...tx.preTok, ...tx.postTok].filter((b) => b.owner === owner && b.index != null).map((b) => b.index!)]);
  let lamports = feeLamports + tipLamports;
  for (const i of mine) lamports += (tx.post[i] ?? 0) - (tx.pre[i] ?? 0);
  return lamports > 0 ? { lamports, tokens } : null;
}

/** USD stablecoins the wallet paid in this tx, leaving out `except` (the coin being priced). */
export function stablesPaid(tx: Pick<TxView, "preTok" | "postTok">, owner: string, except?: string): number {
  let usd = 0;
  for (const stable of USD_STABLES) if (stable !== except) usd += held(tx.preTok, owner, stable) - held(tx.postTok, owner, stable);
  return usd;
}

/**
 * A transfer in (no buy): the wallet's tokens went up and exactly one other owner's went down. The sender, its token
 * account and the tokens received. Two or more owners losing tokens (a pool and a wallet, a bundle) is not a plain
 * transfer: null, so the wrong source is never followed. Only for a tx buyFill found no buy in.
 */
export function transferIn(tx: TxView, owner: string, mint: string): { owner: string; account: string; tokens: number } | null {
  const tokens = held(tx.postTok, owner, mint) - held(tx.preTok, owner, mint);
  if (!(tokens > 0)) return null;
  let from: { owner: string; account: string } | null = null;
  for (const b of tx.preTok) {
    if (b.mint !== mint || !b.owner || b.owner === owner || b.index == null) continue;
    const after = tx.postTok.find((p) => p.index === b.index && p.mint === mint);
    const account = tx.keys[b.index];
    if (!account || !(ui(b) > (after ? ui(after) : 0))) continue;
    if (from && from.owner !== b.owner) return null;
    from ??= { owner: b.owner, account };
  }
  return from && { ...from, tokens };
}

/** Tokens the wallet holds after this tx. */
export function heldAfter(tx: TxView, owner: string, mint: string): number {
  return held(tx.postTok, owner, mint);
}

/** Buys since the wallet last went flat, newest tx first. */
export function fillsSinceFlat(rows: { fill: Fill | null; heldAfter: number }[]): Fill[] {
  const out: Fill[] = [];
  for (const row of rows) {
    if (!(row.heldAfter > 0)) break;
    if (row.fill) out.push(row.fill);
  }
  return out;
}

/** Average SOL paid per token across buys, stablecoin buys at solUsd. Null when there is no buy to price from, or a
 * stablecoin buy and no SOL price yet. */
export function avgEntrySol(fills: Fill[], solUsd = 0): number | null {
  let lamports = 0;
  let tokens = 0;
  for (const fill of fills) {
    if (fill.usd) {
      if (!(solUsd > 0)) return null;
      lamports += (fill.usd / solUsd) * 1e9;
    }
    lamports += fill.lamports;
    tokens += fill.tokens;
  }
  return tokens > 0 ? lamports / 1e9 / tokens : null;
}

/** pump.fun coins have a 1B token supply, so price per token is the market cap over 1e9. */
export const PUMP_SUPPLY = 1_000_000_000;

/** Percent change from entry to now. Null without both prices. */
export function changePct(entrySolPerToken: number | null | undefined, capSol: number | null | undefined): number | null {
  if (!entrySolPerToken || !capSol || !(entrySolPerToken > 0) || !(capSol > 0)) return null;
  return ((capSol / PUMP_SUPPLY) / entrySolPerToken - 1) * 100;
}

/** An extra wallet's take profit / stop loss order hit at this cap: "tp", "sl" or null (no price). Null side = off. */
export function orderTriggered(o: { entry: number; tpPct: number | null; slPct: number | null }, capSol: number): "tp" | "sl" | null {
  const pct = changePct(o.entry, capSol);
  if (pct == null) return null;
  if (o.tpPct != null && pct >= o.tpPct) return "tp";
  if (o.slPct != null && pct <= -o.slPct) return "sl";
  return null;
}

/**
 * A copy's time stop, seconds (undefined = none). Entry cap under maxCapUsd, or unknown: the wallet's own
 * (walletSec). At or over it: bigSec (0 = none) instead. A wallet with no time stop (0 on the desk: rides its
 * trail) keeps none at any cap. maxCapUsd 0 = off, every copy gets the wallet's. 15k+ held flat.
 */
export function copyTimeStopSec(entryCapUsd: number | null, walletSec: number | undefined, maxCapUsd: number, bigSec: number): number | undefined {
  if (walletSec == null || !(maxCapUsd > 0) || entryCapUsd == null || !(entryCapUsd >= maxCapUsd)) return walletSec;
  return bigSec > 0 ? bigSec : undefined;
}

/**
 * A wallet buy of COPY_BIG_BUY_AT_SOL or more with COPY_SIZE_PCT off is copied at COPY_BIG_BUY_SOL. Undefined
 * (AUTO_BUY_SOL) when neither applies or its SOL is unknown (an off-pump buy whose logs did not show it).
 */
export function copyBuySol(theirSol: number | null | undefined, pct: number, maxSol: number, big?: { atSol: number; sol: number }): string | undefined {
  if (!(theirSol != null && theirSol > 0)) return undefined;
  const share = pct > 0 ? (theirSol * pct) / 100 : 0;
  const tier = big && big.atSol > 0 && big.sol > 0 ? big : undefined;
  // Exactly the setting: theirSol is net of pump's ~1.25% fee and rent, so the catalog says to set it a little under.
  const want = !tier ? share : share > 0 ? Math.min(share, tier.sol) : theirSol >= tier.atSol ? tier.sol : 0;
  if (!(want > 0)) return undefined;
  // Rounded down: never above a MAX_BUY_SOL with more decimals. At least 0.001: a tiny buy never falls back to AUTO_BUY_SOL.
  return Math.max(0.001, Math.floor(Math.min(want, maxSol) * 1000) / 1000).toFixed(3);
}

export type CapSizing = { downAtUsd: number; downPct: number; lowAtUsd: number; lowSol: number };

/**
 * A copy's size by its entry cap. A pump SOL coin's cap also reads 0 while there is no SOL price: not cut
 * until there is one. Under COPY_LOW_CAP_USD (a measured SOL-priced pump cap only, never at or over the
 * COPY_SIZE_DOWN line) a copy buys at most COPY_LOW_CAP_SOL: a ceiling, never a raise (a wallet's 0.05 SOL
 * probe stays 0.05). An add follows its entry's rule while that rule is on (adds come after a rise: the cap
 * at add time says nothing): COPY_LOW_CAP_SOL as its ceiling too, or COPY_SIZE_DOWN's ratio. Every result is
 * at most base. why and by are set together, when the size changed.
 */
export type SizedBy = "low" | "down";
export function capSizedSol(base: number, capUsd: number, z: CapSizing, o: { add?: boolean; entry?: { ratio: number; by: SizedBy }; capUnknowable: boolean; solPriced: boolean }): { sol: number; why?: string; by?: SizedBy; rule?: SizedBy } {
  if (!(base > 0)) return { sol: base };
  const downOn = sizeDownOn(z.downAtUsd, z.downPct);
  const lowOn = z.lowAtUsd > 0 && z.lowSol > 0;
  // rule: the rule that judged this buy, cut or not (a low-cap entry under its ceiling still caps its adds).
  // by and why: set only when the size changed. Never more than the uncut size (the 0.001 floor could be).
  const resized = (sol: number, why: string, rule: SizedBy) => {
    const cut = Math.min(base, microFloor(sol));
    return cut < base ? { sol: cut, why, by: rule, rule } : { sol: base, rule };
  };
  if (o.add) {
    const r = o.entry;
    const on = r?.by === "low" ? lowOn : downOn;
    if (!r || !on) return { sol: base };
    return resized(r.by === "low" ? z.lowSol : base * r.ratio, "its entry was resized", r.by);
  }
  const cap = capUsd > 0 ? `cap $${Math.round(capUsd).toLocaleString()}` : "cap unknown";
  if (lowOn && !o.capUnknowable && capUsd > 0 && capUsd < z.lowAtUsd && !(downOn && capUsd >= z.downAtUsd)) return resized(z.lowSol, `COPY_LOW_CAP, ${cap}`, "low");
  if (!downOn) return { sol: base };
  const cut = capUsd > 0 ? capUsd >= z.downAtUsd : o.capUnknowable || o.solPriced;
  return cut ? resized((base * z.downPct) / 100, `COPY_SIZE_DOWN, ${cap}`, "down") : { sol: base };
}

/** Floored to 0.001 SOL in whole micro-SOL (2.002 at 50% is 1.001, not the 1.000 a raw float floors to); at least 0.001. */
function microFloor(sol: number): number {
  return Math.max(0.001, Math.floor(Math.round(sol * 1e6) / 1000) / 1000);
}

/** COPY_SIZE_DOWN is on: a cap line and a share under 100%. */
export function sizeDownOn(atUsd: number, pct: number): boolean {
  return atUsd > 0 && pct > 0 && pct < 100;
}

/** A copy up COPY_FREE_AT_PCT for the first time: sell COPY_FREE_SELL_PCT so the rest rides free. atPct 0 = off. */
export function freeTrimDue(pct: number | null, atPct: number, freed: boolean): boolean {
  return atPct > 0 && !freed && pct != null && pct >= atPct;
}

/** A copy still running when its time stop comes due: held past it. minPct 0 = off; no price yet is not running. */
export function timeHoldDue(pct: number | null, minPct: number): boolean {
  return minPct > 0 && pct != null && pct >= minPct;
}

/** A held copy past its trail start back at entry: sold there, not ridden to the trail's level. */
export function heldFloorHit(pct: number | null, peakPct: number | null, startPct: number): boolean {
  return startPct > 0 && pct != null && peakPct != null && peakPct >= startPct && pct <= 0;
}

/** A held copy's peak is logged once it is 10% above the last one logged, so a restart keeps its trail level. */
export function peakLogDue(peakPct: number | null, loggedPct: number): boolean {
  return peakPct != null && 1 + peakPct / 100 >= (1 + loggedPct / 100) * 1.1;
}

/** A copy's cap at our own fill: the wallet's cap plus our entry gap. A bad gap keeps the wallet's cap. */
export function fillCapUsd(capUsd: number, gapPct: number): number {
  return Number.isFinite(gapPct) ? capUsd * (1 + gapPct / 100) : capUsd;
}

export type ExitRules = {
  takeProfitPct: number;
  stopLossPct: number;
  timeStopSec: number;
  timeStopMinPct: number;
  /** Trailing take profit: arms at +trailStartPct (0 = off), then sells on a trailGivebackPct drop from the peak. */
  trailStartPct: number;
  trailGivebackPct: number;
};
export type ExitReason = "take profit" | "stop loss" | "time stop" | "trailing stop" | "copy exit" | "copy add" | "copy trim" | "dev sold" | "manual sell" | "late add" | "dead coin" | "stall trim" | "runner trim" | "free trim";

/**
 * The stop loss % in force heldMs after the buy: the wider graceStopPct for the first graceSec (0 = off),
 * then stopPct. Never tighter than stopPct.
 */
export function graceStop(stopPct: number, heldMs: number, graceSec: number, graceStopPct: number): number {
  return graceSec > 0 && heldMs < graceSec * 1000 ? Math.max(stopPct, graceStopPct) : stopPct;
}

/**
 * Which exit fires, if any. pct is P/L against entry (fees and tip included), null before the first price
 * tick; peakPct is the highest pct seen. With trailing on, the fixed take profit is off: a runner is held
 * until it gives back trailGivebackPct of its value from the peak.
 */
export function exitReason(pct: number | null, ageMs: number, r: ExitRules, peakPct: number | null = pct): ExitReason | null {
  const trailing = r.trailStartPct > 0;
  const armed = trailing && peakPct != null && peakPct >= r.trailStartPct;
  if (armed && pct != null && 1 + pct / 100 <= (1 + peakPct! / 100) * (1 - r.trailGivebackPct / 100)) return "trailing stop";
  if (!trailing && pct != null && pct >= r.takeProfitPct) return "take profit";
  if (pct != null && pct <= -r.stopLossPct) return "stop loss";
  return null;
}

/**
 * Raw tokens a sell takes: `fraction` of the bot's own tokens (maxTokens, UI units), never more than
 * the wallet holds. No maxTokens (a buy logged before ownership was tracked) means the whole balance.
 * Null when the bot owns none: callers must sell nothing, never fall back to the balance.
 */
export function sellRaw(balance: bigint, decimals: number, fraction = 1, maxTokens?: number): bigint | null {
  if (maxTokens != null && !(maxTokens > 0)) return null;
  // Round, not floor: own tokens are floats, and 35123.456789 * 1e6 is 35123456788.99999, which floor
  // would turn into a "full" exit that leaves one raw unit (and the coin) behind.
  const cap = maxTokens != null ? BigInt(Math.round(maxTokens * 10 ** decimals)) : balance;
  const base = cap < balance ? cap : balance;
  return fraction >= 1 ? base : (base * BigInt(Math.round(Math.max(0, fraction) * 10_000))) / 10_000n;
}

/**
 * What happened to a sell that went pending, from its signature status (null: not seen) and whether its
 * blockhash can still land. Unseen and not expired is "waiting", so an unknown sell is never sent twice.
 */
export function sellFate(
  status: { err: unknown; confirmationStatus?: string | null } | null,
  expired: boolean,
): "landed" | "dropped" | "waiting" {
  if (status?.err) return "dropped";
  if (status && status.confirmationStatus !== "processed") return "landed";
  return status || !expired ? "waiting" : "dropped";
}

/**
 * COPY_RED_EXIT: the copied wallet sold, so sell our copy too, but only when it is below entry right now.
 * Unknown price: hold.
 */
export function redExitDue(wallets: string[], wallet: string, pct: number | null): boolean {
  return pct != null && pct < 0 && (wallets[0] === "all" || wallets.includes(wallet));
}

/** Where a copy's runner is: none yet, its trim going out (or queued to retry), on (the rest sold), or failed (no runner). */
export type RunnerState = "none" | "trimming" | "on" | "failed";

/**
 * One check's runner decision, after the normal exits picked `reason` (with the runner's own rules when on: RUNNER_STOP_PCT,
 * no take profit, trail or time stop). share: the wallet's runner (0-1, 0 = off). trim: sell all but the runner. wait: do
 * nothing this check. exit: sell everything for reason. none: no exit.
 * - Trimming: only a stop loss (or a forced exit) goes out; a time stop or take profit seen meanwhile is ignored, never
 *   kept for later. The stop loss is never held back.
 * - On: its stop, the wallet's first sell, or maxMs after the trim.
 * - None: a time stop or take profit trims instead, unless the wallet has already sold (sell it all) or it is forced.
 */
export function runnerStep(x: {
  state: RunnerState;
  share: number;
  reason: ExitReason | null;
  forced: boolean;
  walletLeft: boolean;
  runnerAgeMs: number;
  maxMs: number;
}): { act: "trim" | "wait" | "none" } | { act: "exit"; reason: ExitReason } {
  const { state, reason } = x;
  if (state === "trimming") return reason && (x.forced || reason === "stop loss") ? { act: "exit", reason } : { act: "wait" };
  if (state === "on") {
    if (reason) return { act: "exit", reason };
    if (x.walletLeft) return { act: "exit", reason: "copy exit" };
    return { act: "none" };
  }
  if (state === "none" && x.share > 0 && !x.forced && !x.walletLeft && (reason === "time stop" || reason === "take profit")) return { act: "trim" };
  return reason ? { act: "exit", reason } : { act: "none" };
}


/** The settings a copy's exits come from. trailGivebackPct is the main one: a take profit leaves it in place. */
export type CopyExitSettings = { copyStopLossPct: number; copyTakeProfitPct: number; copyTrail: boolean; copyTrailStartPct: number; copyTrailGivebackPct: number };

/**
 * A copy's exits over the main ones. COPY_TAKE_PROFIT_PCT: sell it all at that gain. A fixed take profit only fires
 * with the trail off (exitReason), so it replaces COPY_TRAIL. The stop still exits too (the wallet's sells are ignored).
 */
export function copyRuleExits(s: CopyExitSettings) {
  if (s.copyTakeProfitPct > 0) return { stopLossPct: s.copyStopLossPct, trailStartPct: 0, takeProfitPct: s.copyTakeProfitPct, timeStopSec: 0 };
  return { stopLossPct: s.copyStopLossPct, trailStartPct: s.copyTrail ? s.copyTrailStartPct : 0, trailGivebackPct: s.copyTrailGivebackPct, takeProfitPct: Infinity, timeStopSec: 0 };
}

/** A copied wallet's own trail (desk) over COPY_TRAIL: 0 turns it off for this wallet. Its time stop still applies. */
export function ownTrailExits(own?: { trailStartPct?: number; trailGivebackPct?: number }) {
  if (own?.trailStartPct == null) return {};
  return { trailStartPct: own.trailStartPct, ...(own.trailGivebackPct ? { trailGivebackPct: own.trailGivebackPct } : {}) };
}

/** The trail a held coin sells on. COPY_HOLD_PCT 0 turns automatic holding off, but the Hold button still holds. */
export function heldTrailPct(holdPct: number): number {
  return holdPct || 30;
}

/** A held copy's exits. No time stop, and no take profit while it trails. */
export function heldExits(
  s: { copyHoldPct: number; copyHoldGivebackPct: number; copyFreeAtPct: number; copyTrail: boolean; copyTakeProfitPct: number },
  freed: boolean,
  ownTrailPct?: number,
) {
  if (!(ownTrailPct != null ? ownTrailPct > 0 : s.copyTrail)) {
    if (freed && s.copyFreeAtPct > 0) return { takeProfitPct: Infinity, trailStartPct: 0, timeStopSec: 0, floorPct: s.copyFreeAtPct };
    return { takeProfitPct: s.copyTakeProfitPct > 0 ? s.copyTakeProfitPct : Infinity, trailStartPct: 0, timeStopSec: 0 };
  }
  // Freed under the hold trail's start: arm the trail and the entry floor from the free trim's gain instead.
  const start = freed && s.copyFreeAtPct > 0 ? Math.min(heldTrailPct(s.copyHoldPct), s.copyFreeAtPct) : heldTrailPct(s.copyHoldPct);
  return { takeProfitPct: Infinity, trailStartPct: start, trailGivebackPct: s.copyHoldGivebackPct, timeStopSec: 0 };
}

export type CopyExits = {
  stopPct: number | null;
  /** Null when off, or when a trail is on: exitReason then never takes it. */
  takeProfitPct: number | null;
  trail: { startPct: number; givebackPct: number } | null;
  /** Under COPY_TIME_STOP_MAX_CAP_USD, and at or over it. */
  timeStopSec: number | null;
  bigCapTimeStopSec: number | null;
};

/** What really sells one copied wallet's copies, from the same functions the exit check uses. */
export function resolvedCopyExits(
  s: CopyExitSettings & { trailGivebackPct: number; copyTimeStopMaxCapUsd: number; copyBigCapMaxSec: number },
  own: { trailStartPct?: number; trailGivebackPct?: number } | undefined,
  walletSec: number | undefined,
): CopyExits {
  const r = { trailGivebackPct: s.trailGivebackPct, ...copyRuleExits(s), ...ownTrailExits(own) };
  const trailing = r.trailStartPct > 0;
  return {
    stopPct: r.stopLossPct < 100 ? r.stopLossPct : null,
    takeProfitPct: !trailing && Number.isFinite(r.takeProfitPct) ? r.takeProfitPct : null,
    trail: trailing ? { startPct: r.trailStartPct, givebackPct: r.trailGivebackPct } : null,
    timeStopSec: walletSec ?? null,
    bigCapTimeStopSec: copyTimeStopSec(s.copyTimeStopMaxCapUsd, walletSec, s.copyTimeStopMaxCapUsd, s.copyBigCapMaxSec) ?? null,
  };
}
