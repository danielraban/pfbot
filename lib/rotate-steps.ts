// The rotation's pure part (lib/rotate.ts runs it on the chain): when the bot may leave its wallet, and the step order.
/** A buy sent this recently may still land in the old wallet (sentAt: up to ~90 s). */
export const PENDING_LAND_MS = 90_000;
/** How long the new wallet's funding may take to show before the rotation gives up (the bot stays on the old one). */
export const FUND_WAIT_MS = 60_000;

/**
 * Why the bot cannot leave its wallet now, or null. buying: an auto buy is being prepared; inFlight: a bot-wallet trade or
 * send (desk or bot) may still land; pendingAts: when each auto buy still going out was sent.
 */
export function notFlat(positions: number, buying: boolean, inFlight: boolean, pendingAts: number[], now: number): string | null {
  if (buying) return "a buy is going out: waiting";
  if (positions > 0) return `${positions} position${positions > 1 ? "s" : ""} open: waiting for their exits`;
  if (inFlight || pendingAts.some((at) => now - at < PENDING_LAND_MS)) return "a trade may still land: waiting";
  return null;
}

/** ok: the bot is on a new wallet. retry: nothing moved, try again later; false: money moved, needs a look. */
export type RotateResult = { ok: boolean; note: string; retry: boolean };

/** The steps, so a test can run them without a chain. */
export type Steps = {
  create: () => Promise<string>;
  fund: (to: string) => Promise<{ ok: boolean; error?: string }>;
  funded: (to: string) => Promise<boolean>;
  /** Waits for the bot to be flat again (a buy that slipped past the block may have landed meanwhile): null once flat, else why not. */
  flat: () => Promise<string | null>;
  switchTo: (pubkey: string) => Promise<void>;
  sweepOld: () => Promise<{ ok: boolean; error?: string; note?: string } | null>;
  log: (step: string, row: Record<string, unknown>) => void;
};

/** Fund, check flat again, switch, then sweep. Nothing switches unless the new wallet's SOL is seen. Coins in the old wallet stay there (spam, dust, hand bags): the bot's own are positions, and notFlat waits for those. */
export async function runSteps(s: Steps): Promise<RotateResult> {
  const pubkey = await s.create();
  s.log("created", { pubkey });
  const fund = await s.fund(pubkey);
  s.log("fund", { pubkey, ok: fund.ok, error: fund.error });
  if (!fund.ok) return { ok: false, retry: false, note: `funding the new wallet failed (${fund.error ?? "no reason"}): the bot stays on its wallet` };
  if (!(await s.funded(pubkey))) return { ok: false, retry: false, note: `new wallet ${pubkey} not funded after ${FUND_WAIT_MS / 1000} s: the bot stays on its wallet; check the treasury's send` };
  const busy = await s.flat();
  if (busy) return { ok: false, retry: false, note: `new wallet ${pubkey} is funded but the bot did not go flat (${busy}): the bot stays on its wallet; that SOL is in Accounts` };
  await s.switchTo(pubkey);
  s.log("switched", { pubkey });
  // Switched already: a throw from here on is a failed sweep, never a failed rotation.
  const swept: Awaited<ReturnType<Steps["sweepOld"]>> = await s.sweepOld().catch((err: unknown) => ({ ok: false, error: err instanceof Error ? err.message : String(err) }));
  if (swept) s.log("sweep", { ok: swept.ok, error: swept.error, note: swept.note });
  const left = swept && !swept.ok ? `; sweeping the old wallet failed (${swept.error ?? "no reason"}): sweep it on the Accounts tab` : swept?.note ? `; old wallet: ${swept.note}` : "";
  return { ok: true, retry: false, note: `bot now trades ${pubkey}${left}` };
}
