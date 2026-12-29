// Daily bot-wallet rotation. Copied wallets learn which wallet copies them and sell into it, so the bot moves to a new
// wallet once a day. The treasury (WALLET_SECRET) funds a new Accounts wallet, the bot switches to it, and the old one
// is swept back into the treasury. Funding comes first, so the bot never sits on an empty wallet: a failed step leaves
// the bot where it was, or a funded old wallet to sweep by hand (Accounts tab). Runs only flat: no open positions.
// ponytail: a direct sweep links every bot wallet to the treasury on chain; exchange funding when that matters.
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { accountSigner, checkKeys, createAccount, LOCK_BUSY, setArchived } from "./accounts";
import { appendJsonl, type Engine, peekEngine, today } from "./auto-engine";
import { settings } from "./env";
import { FUND_WAIT_MS, notFlat, type RotateResult, runSteps } from "./rotate-steps.ts";
import { saveFile } from "./save-file";
import { rewatchWallet } from "./tape";
import { bags, BOT_WALLET_FILE, botTradeInFlight, botWalletSince, keypair, setBotKeypair, solBalances, sweep, transfer, treasuryKeypair, warmTrade, withSigner } from "./trade";

export const ROTATE_LOG = "data/rotate.jsonl";
/** The UTC day a rotation gave up (money moved and a step failed, or the wait ran out): no more automatic tries that day, restart or not. */
const HALT_FILE = "data/rotate-halted.json";
const TICK_MS = 60_000;
/** After funding, how long the rotation waits for a buy that slipped past the block to close before giving up. */
const FLAT_WAIT_MS = 5 * 60_000;

// On globalThis: instrumentation and routes can load separate copies of this module, and one guard must cover both.
// __pfbotRotateHalt: the halt day in memory too, so a HALT_FILE that cannot be written still stops the next tick.
// __pfbotTickNote: the daily tick's last note, so it only writes e.rotateNote when its own note changes (not over a Rotate now note).
const g = globalThis as typeof globalThis & { __pfbotRotating?: boolean; __pfbotRotate?: ReturnType<typeof setInterval>; __pfbotRotateHalt?: string; __pfbotTickNote?: string };

/** No more automatic rotations today (UTC): in memory and in HALT_FILE, so neither a failed write nor a restart retries. */
async function haltToday(note: string): Promise<void> {
  const day = today();
  g.__pfbotRotateHalt = day;
  await saveFile(HALT_FILE, () => JSON.stringify({ day, note })).catch((err) => console.error(`${HALT_FILE} not written:`, err instanceof Error ? err.message : err));
}

/** Move the bot to a new wallet funded with `fundSol` from the treasury. Refused unless the bot is flat. */
export async function rotate(fundSol: string): Promise<RotateResult> {
  if (g.__pfbotRotating) return { ok: false, retry: true, note: "a rotation is already running" };
  if (!settings().live) return { ok: false, retry: false, note: "quote only (PUMP_LIVE off): nothing sent, the bot stays on its wallet" };
  g.__pfbotRotating = true;
  const e = peekEngine();
  // New buys stop first, then the flat check: gateAndBuy reads e.rotating again right before a buy starts.
  // The daily tick holds e.rotating itself; a Rotate now click holds it only while it runs.
  const mine = e != null && e.rotating == null;
  if (e) e.rotating ??= Date.now();
  try {
    // No engine (AUTO_EXIT off): only desk trades can be going out, and botTradeInFlight sees those.
    const busy = () => {
      const now = Date.now();
      return notFlat(e?.positions.size ?? 0, Boolean(e?.buying), botTradeInFlight(now), e ? [...e.pending.values()] : [], now);
    };
    const wait = busy();
    if (wait) return { ok: false, retry: true, note: wait };
    const old = keypair();
    const treasury = treasuryKeypair();
    // Every key must open from disk (and the bot wallet's be there) before a new wallet is made and funded.
    let keyProblems: string[];
    try {
      // A short lock wait: buys are blocked here, so a restore holding the lock makes this tick retry, never stall 45 s.
      keyProblems = await checkKeys(old.publicKey.equals(treasury.publicKey) ? [] : [old.publicKey.toBase58()], 2_000);
    } catch (err) {
      // The key store's lock held by another process (a restore running): nothing moved, try again next tick.
      if ((err as { code?: unknown }).code === LOCK_BUSY) return { ok: false, retry: true, note: `key check waiting: ${err instanceof Error ? err.message : String(err)}` };
      // Anything else is a real fault reading the key files (permissions, disk). Nothing moved; stop for today rather
      // than retry every minute with buys blocked.
      const note = `rotation off: key check could not run: ${err instanceof Error ? err.message : String(err)}`;
      await haltToday(note);
      return { ok: false, retry: false, note };
    }
    if (keyProblems.length) {
      const note = `rotation off: key check failed: ${keyProblems.join("; ")}`;
      await haltToday(note);
      return { ok: false, retry: false, note };
    }
    const log = (step: string, row: Record<string, unknown>) => appendJsonl(ROTATE_LOG, { at: Date.now(), step, old: old.publicKey.toBase58(), ...row });
    let created: string | null = null;
    let r: RotateResult;
    try {
      r = await runSteps({
        create: async () => {
          try {
            // A short lock wait like the key check's: buys are blocked, so a held lock means retry next tick (nothing made).
            return (created = (await createAccount(`bot-${new Date().toISOString().slice(0, 16).replace(":", "")}`, 2_000)).pubkey);
          } catch (err) {
            // Saved but its read-back failed: a wallet exists (never funded). Named, so the rotation halts, not retries.
            const saved = (err as { saved?: string[] }).saved;
            if (saved?.[0]) created = saved[0];
            throw err;
          }
        },
        fund: (to) => withSigner(treasury, () => transfer(to, null, fundSol)),
        funded: async (to) => {
          for (const end = Date.now() + FUND_WAIT_MS; Date.now() < end; await sleep(2_000)) {
            if (((await solBalances([to]))[0] ?? 0) > 0) return true;
          }
          return false;
        },
        // A desk or copy buy that passed buyBlocked just before e.rotating was set can be in flight, or have landed as a
        // position: wait for it to close (its exits sign with this wallet) before moving the bot.
        flat: async () => {
          for (const end = Date.now() + FLAT_WAIT_MS; ; await sleep(2_000)) {
            const why = busy();
            if (!why || Date.now() > end) return why;
          }
        },
        // The file first: if it cannot be written, the bot has not switched (a restart would load the old wallet).
        switchTo: async (pubkey) => {
          const kp = await accountSigner(pubkey);
          await saveFile(BOT_WALLET_FILE, () => JSON.stringify({ pubkey, since: Date.now() }));
          setBotKeypair(kp);
          if (e) e.solBal = undefined; // the next sync reads the new wallet's SOL
          // Switched: what follows only speeds things up, so a throw here must not report the switch as failed.
          try {
            rewatchWallet(pubkey);
            warmTrade();
          } catch (err) {
            console.error("rotation: switched, but the wallet watch or warm-up failed:", err instanceof Error ? err.message : err);
          }
        },
        // The first rotation leaves the treasury itself: nothing to sweep. Coins left in the old wallet (spam, dust, a
        // hand bag) stay there; it is archived only once empty, so the Accounts tab still lists it.
        sweepOld: async () => {
          if (old.publicKey.equals(treasury.publicKey)) return null;
          const r = await withSigner(old, () => sweep(treasury.publicKey.toBase58(), true));
          const left = await withSigner(old, () => bags()).then((b) => b.length, () => 1);
          if (r.ok && !r.pending && !left) await setArchived(old.publicKey.toBase58(), true);
          return r;
        },
        log,
      });
    } catch (err) {
      // Before a wallet was made nothing moved: safe to try again. After, never again on its own.
      const why = err instanceof Error ? err.message : String(err);
      // A missing WALLETS_PASSPHRASE throws in create every minute and would block buys for ROTATE_MAX_WAIT_MIN a day:
      // a setup error, not a wait, so no retry today.
      const setup = !created && /WALLETS_PASSPHRASE/.test(why);
      r = { ok: false, retry: !created && !setup, note: setup ? `rotation off: ${why}` : created ? `rotation failed after making ${created} (may hold the funding SOL; it is in Accounts): ${why}` : `rotation failed: ${why}` };
    }
    // Money may have moved and something failed (manual or daily): the daily tick must not make and fund another today.
    if (!r.ok && !r.retry && (created || r.note.startsWith("rotation off:"))) await haltToday(r.note);
    return r;
  } finally {
    g.__pfbotRotating = false;
    if (mine && e) e.rotating = undefined;
  }
}

/** HALT_FILE's UTC day, or null when unset. */
function haltDay(): string | null {
  try {
    return (JSON.parse(readFileSync(HALT_FILE, "utf8")) as { day?: string }).day ?? null;
  } catch {
    return null;
  }
}

/** The UTC day of the last rotation (BOT_WALLET_FILE's since), or null. */
function rotatedDay(): string | null {
  const since = botWalletSince();
  return since ? new Date(since).toISOString().slice(0, 10) : null;
}

/** Once a minute: from ROTATE_AT_UTC, stop new buys (e.rotating) and rotate as soon as the bot is flat. */
export function startRotation(e: Engine): void {
  if (g.__pfbotRotate) return;
  g.__pfbotRotate = setInterval(() => void tick(e), TICK_MS);
}

async function tick(e: Engine): Promise<void> {
  const s = settings();
  const day = today();
  const due = s.rotateAtUtc != null && s.rotateFundSol != null && s.live && new Date().getUTCHours() >= s.rotateAtUtc && rotatedDay() !== day && haltDay() !== day && g.__pfbotRotateHalt !== day;
  if (!due) {
    if (!g.__pfbotRotating) e.rotating = undefined;
    return;
  }
  // A rotation still running (the last tick's, or Rotate now): leave it be, it is not a wait.
  if (g.__pfbotRotating) return;
  e.rotating ??= Date.now();
  let r: RotateResult;
  try {
    r = await rotate(s.rotateFundSol!);
  } catch (err) {
    // rotate() catches its own steps' throws (and halts if money moved): one here came before any wallet was made, from
    // loading the bot or treasury key. That will not fix itself within the day: halt, or it blocks buys every minute.
    r = { ok: false, retry: false, note: `rotation failed: ${err instanceof Error ? err.message : String(err)}` };
    await haltToday(r.note);
  }
  const late = !r.ok && r.retry && Date.now() - e.rotating > s.rotateMaxWaitMin * 60_000;
  const note = late ? `gave up for today after ${s.rotateMaxWaitMin} min (${r.note}): buys resume` : r.note;
  if (note !== g.__pfbotTickNote) {
    (r.ok ? console.log : console.error)(`rotation: ${note}`);
    appendJsonl(ROTATE_LOG, { at: Date.now(), step: "tick", ok: r.ok, note });
    g.__pfbotTickNote = note;
    e.rotateNote = note;
  }
  if (r.ok) e.rotating = undefined;
  else if (!r.retry || late) {
    // Money moved and a step failed (rotate() halted already), or it waited too long (a hand bag that never closes):
    // stop for today and let buys resume.
    if (late) await haltToday(note);
    e.rotating = undefined;
  }
}
