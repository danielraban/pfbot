import { setTimeout as sleep } from "node:timers/promises";
import { accountSigner, createAccount, keyCheckCached, createAccounts, exportAccount, exportAll, importAccount, listAccounts, renameAccount, setArchived } from "@/lib/accounts";
import { bags, botWalletSince, buy, entries, sell, solBalance, solBalances, sweep, transfer, treasuryAddress, treasuryKeypair, walletAddress, withSigner } from "@/lib/trade";
import { rotate } from "@/lib/rotate";
import { peekEngine } from "@/lib/auto-engine";
import { FORBIDDEN, foreign, isAddress } from "@/lib/same-site";
import { settings } from "@/lib/env";
import { exitSlippage } from "@/lib/auto-pure";
import { handOff, handOffBlocked, resync } from "@/lib/auto";
import { groupBuy, groupHoldings } from "@/lib/group-buy";
import { sellSummary, walletsProblem } from "@/lib/group-buy-pure";
import { jitoTip } from "@/lib/jito";
import type { Keypair } from "@solana/web3.js";
import { clearOrder, listOrders, setOrder, settleAfterPending } from "@/lib/wallet-orders";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * The Accounts tab: extra wallets (lib/accounts.ts) and their trades and transfers. Trades here never touch the bot's
 * book: no bookManualSell. Main only sends SOL or coins to an extra wallet; a coin sent drops its bot position (handOff).
 */
export async function POST(req: Request) {
  if (foreign(req)) return FORBIDDEN();
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const str = (k: string) => (typeof body[k] === "string" ? (body[k] as string) : "");
  try {
    switch (body.action) {
      case "list": {
        const main = (() => {
          try {
            return walletAddress();
          } catch {
            return null;
          }
        })();
        // The bot's own wallet (once rotated it is an Accounts wallet) shows only as Main: never as an extra to sweep or hand-trade.
        // A store that will not parse lists nothing, so the key check below can still say to run restore-keys. Any other
        // read error (permissions) is shown as the error it is.
        const list = (
          await listAccounts().catch((err: unknown) => {
            if (err instanceof SyntaxError) return [];
            throw err;
          })
        ).filter((a) => a.pubkey !== main);
        const treasury = main ? treasuryAddress() : null;
        const sol = await solBalances([...list.map((a) => a.pubkey), ...(main ? [main] : []), ...(treasury ? [treasury] : [])]);
        return Response.json({
          ok: true,
          passphrase: (process.env.WALLETS_PASSPHRASE ?? "").length >= 12,
          live: settings().live,
          maxBuySol: settings().maxBuySol,
          main,
          mainSol: main ? sol[list.length] : null,
          treasury,
          treasurySol: treasury ? sol[list.length + 1] : null,
          rotateFundSol: settings().rotateFundSol,
          rotateNote: peekEngine()?.rotateNote ?? null,
          // Every key opens from disk, every logged key is in the store, and the bot wallet's key is there.
          keyProblems: await keyCheckCached(main && main !== treasury ? [main] : []).catch((err: unknown) => [err instanceof Error ? err.message : String(err)]),
          accounts: list.map((a, i) => ({ ...a, sol: sol[i] })),
        });
      }
      case "funding": {
        // The "Copies buy from" line: the bot wallet and the treasury only, one balance read for the two.
        let main: string | null = null;
        try {
          main = walletAddress();
        } catch {}
        if (!main) return Response.json({ ok: true, main: null });
        const treasury = treasuryAddress();
        const [mainSol, treasurySol] = await solBalances([main, ...(treasury && treasury !== main ? [treasury] : [])]);
        const mainName = (await listAccounts()).find((a) => a.pubkey === main)?.name ?? null;
        return Response.json({ ok: true, main, mainName, mainSince: botWalletSince(), mainSol: mainSol ?? null, treasury, treasurySol: treasury === main ? (mainSol ?? null) : (treasurySol ?? null) });
      }
      case "create":
        return Response.json({ ok: true, account: await createAccount(str("name")) });
      case "import":
        return Response.json({ ok: true, account: await importAccount(str("name"), str("key")) });
      case "rename":
        await renameAccount(str("wallet"), str("name"));
        return Response.json({ ok: true });
      case "export":
        return Response.json({ ok: true, key: await exportAccount(str("wallet"), str("passphrase")) });
      case "bulk":
        return Response.json({ ok: true, accounts: await createAccounts(str("prefix"), Number(body.n)) });
      case "exportAll":
        return Response.json({ ok: true, keys: await exportAll(str("passphrase")) });
      case "archive":
        await setArchived(str("wallet"), body.on === true);
        return Response.json({ ok: true });
      case "coin":
        return Response.json(await coinWallet(str("mint"), str("sol")));
      case "rotate": {
        const fund = settings().rotateFundSol;
        if (!fund) return Response.json({ ok: false, error: "set ROTATE_FUND_SOL in .env: the SOL the treasury sends the new wallet" });
        // A rotation can wait minutes (funding, a buy closing): not inside this request.
        const running = rotate(fund)
          .catch((err: unknown) => ({ ok: false, retry: false, note: `rotation failed: ${err instanceof Error ? err.message : String(err)}` }))
          .then((r) => {
            const e = peekEngine();
            if (e) e.rotateNote = r.note;
            return r;
          });
        // A quick answer (already running, not live, not flat) comes back as usual; a long one says it is running.
        const r = await Promise.race([running, new Promise<null>((ok) => setTimeout(() => ok(null), 3_000))]);
        if (!r) return Response.json({ ok: true, note: "rotation running: see Last rotation for the result (reload in a minute)" });
        return Response.json(r.ok ? { ok: true, note: r.note } : { ok: false, error: r.note });
      }
      case "holders":
      case "buyGroup":
      case "sellGroup":
        return Response.json(await group(String(body.action), str("mint"), body));
      case "orders":
        return Response.json({ ok: true, orders: listOrders(str("wallet") || undefined) });
    }
    if (str("wallet") === "main") {
      if (body.action === "send") {
        // Main sends only to one of our extra wallets: accountSigner throws for any other address.
        const to = (await accountSigner(str("to"))).publicKey.toBase58();
        const mint = str("mint");
        if (mint && !isAddress(mint)) return Response.json({ ok: false, error: "not a coin address" });
        // ponytail: checked before the send, so an exit firing during it still races; a lock if that ever happens.
        const busy = mint ? handOffBlocked(mint) : null;
        if (busy) return Response.json({ ok: false, error: busy });
        const r = await transfer(to, mint || null, str("amount"));
        // Confirmed: handed off at once, not at the next sync, which would book the move as a sale.
        // Pending (may never land): the wallet read decides, as for any coin that leaves.
        if (mint && r.ok && r.sent) {
          if (r.pending) resync();
          else handOff(mint, Number(str("amount")));
        }
        return Response.json(r);
      }
      return Response.json({ ok: false, error: "unknown action" });
    }
    // Everything below acts as one of the extra wallets.
    // The treasury (WALLET_SECRET) once it is no longer the bot: the first rotation leaves Main's coins in it, and they
    // must stay sellable. Bags, buy, sell and send only; it is never swept into itself or renamed.
    const treasury = treasuryAddress();
    const isTreasury = treasury != null && str("wallet") === treasury;
    if (isTreasury && !["bags", "entries", "buy", "sell", "send"].includes(String(body.action))) return Response.json({ ok: false, error: "not for the treasury wallet" });
    const kp = isTreasury ? treasuryKeypair() : await accountSigner(str("wallet"));
    // The bot's own wallet (rotated in from this list) trades only as Main: a stale tab must not sweep or trade it here.
    // No bot wallet loaded (WALLET_SECRET unset, a broken bot-wallet file): it cannot be this one, so act as before.
    let bot: string | null = null;
    try {
      bot = walletAddress();
    } catch {}
    if (kp.publicKey.toBase58() === bot) return Response.json({ ok: false, error: "that is the bot's wallet now: use Main" });
    switch (body.action) {
      case "bags":
        return Response.json(await withSigner(kp, async () => ({ ok: true, bags: await bags() })));
      case "entries":
        // After "bags": entries() reads the token accounts that call stored for this wallet.
        return Response.json(await withSigner(kp, async () => ({ ok: true, entries: await entries() })));
      case "setOrder": {
        if (!isAddress(str("mint"))) return Response.json({ ok: false, error: "not a coin address" });
        const pct = (k: string) => (body[k] == null || body[k] === "" ? null : Number(body[k]));
        return Response.json({ ok: true, order: await setOrder(kp.publicKey.toBase58(), str("mint"), pct("tpPct"), pct("slPct")) });
      }
      case "clearOrder":
        await clearOrder(kp.publicKey.toBase58(), str("mint"));
        return Response.json({ ok: true });
      case "buy":
        if (!isAddress(str("mint"))) return Response.json({ ok: false, error: "not a coin address" });
        return Response.json(await withSigner(kp, () => buy(str("mint"), str("sol"))));
      case "sell": {
        if (!isAddress(str("mint"))) return Response.json({ ok: false, error: "not a coin address" });
        return Response.json(await sellFrom(kp, str("mint"), Number(body.fraction)));
      }
      case "sweep": {
        // To the treasury (WALLET_SECRET; the bot wallet until the first rotation), never into a rotated bot wallet.
        // Read before withSigner: inside it walletAddress() is the extra wallet itself.
        const to = treasuryAddress() ?? walletAddress();
        return Response.json(await withSigner(kp, () => sweep(to)));
      }
      case "send": {
        // "main" sends to the bot's wallet; any other wallet by its address.
        const to = str("to") === "main" ? walletAddress() : str("to");
        if (!isAddress(to)) return Response.json({ ok: false, error: "not a valid address" });
        const mint = str("mint");
        if (mint && !isAddress(mint)) return Response.json({ ok: false, error: "not a coin address" });
        return Response.json(await withSigner(kp, () => transfer(to, mint || null, str("amount"))));
      }
    }
    return Response.json({ ok: false, error: "unknown action" });
  } catch (err) {
    return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}

/** Sell a share of a coin from one extra wallet (a fraction not between 0 and 1 sells it all). Single and group sells. */
async function sellFrom(kp: Keypair, mint: string, f: number) {
  const all = !(f > 0 && f < 1);
  // Same as Main's desk sell: sell slippage, one wider try after a slippage fail on chain (nothing sold).
  const slip = settings().exitSlippageBps;
  let r = await withSigner(kp, () => sell(mint, slip, all ? 1 : f));
  if (r.sent && !r.ok && r.slippage === true) {
    const first = r;
    r = await withSigner(kp, () => sell(mint, exitSlippage(slip, 1), all ? 1 : f));
    // The wider try never went out (a rate limit, no route): still show the first one, which failed on chain.
    if (!r.ok && !r.sent) r = { ...first, error: `failed on slippage, nothing sold; wider try not sent: ${r.error}` };
  }
  // Sold it all by hand: its take profit / stop loss has nothing left to sell (and must not fire on a later rebuy).
  // The sale stands even when the orders file cannot be written: say so beside it, never report a failed sell.
  let warning: string | undefined;
  if (all && r.ok && r.sent && !r.pending) {
    await clearOrder(kp.publicKey.toBase58(), mint, "sold all by hand").catch((err: unknown) => {
      warning = `its TP/SL order could not be cleared on disk (${err instanceof Error ? err.message : String(err)}): check it after a restart`;
    });
  } else if (all && r.ok && r.sent) settleAfterPending(kp.publicKey.toBase58(), mint);
  return { ...r, warning };
}

/**
 * Several extra wallets on one coin. Buys go in one Jito bundle (all or none, lib/group-buy.ts); sells go one by one,
 * all at once, so one failed sell cannot stop the rest. Active extra wallets only: never the bot's or the treasury.
 */
async function group(action: string, mint: string, body: Record<string, unknown>) {
  if (!isAddress(mint)) return { ok: false, error: "not a coin address" };
  // No bot wallet loaded: nothing to exclude, as for single trades above.
  let bot: string | null = null;
  try {
    bot = walletAddress();
  } catch {}
  const treasury = treasuryAddress();
  const ours = (await listAccounts()).filter((a) => !a.archived && a.pubkey !== bot && a.pubkey !== treasury);
  const { live, maxBuySol, tipLamports } = settings();
  if (action === "holders") return { ok: true, rows: await groupHoldings(mint, ours.map((a) => a.pubkey)), tipSol: jitoTip(tipLamports) / 1e9, maxBuySol };
  const picks = (Array.isArray(body.wallets) ? body.wallets : []).map((w: unknown) => {
    const p = (w ?? {}) as Record<string, unknown>;
    return { wallet: typeof p.wallet === "string" ? p.wallet : "", sol: typeof p.sol === "string" ? p.sol : "" };
  });
  const problem = walletsProblem(picks.map((p) => p.wallet), ours.map((a) => a.pubkey), action === "buyGroup" ? 2 : 1);
  if (problem) return { ok: false, error: problem };
  const nameOf = (wallet: string) => ours.find((a) => a.pubkey === wallet)!.name;
  const signers = await Promise.all(picks.map(async (p) => ({ ...p, name: nameOf(p.wallet), kp: await accountSigner(p.wallet) })));
  if (action === "buyGroup") return groupBuy(mint, signers);
  const f = Number(body.fraction);
  if (!(f > 0 && f <= 1)) return { ok: false, error: "fraction must be above 0 and at most 1" };
  const rows = await Promise.all(
    // No retry here: a sell held back and sent later could sell a second share, or coins bought since. Jupiter without
    // JUPITER_API_KEY refuses most of a group (0.5 requests a second); those rows say so and that nothing was sent.
    signers.map(async ({ wallet, kp }) => {
      const r = await sellFrom(kp, mint, f).catch((err: unknown) => ({ ok: false, error: err instanceof Error ? err.message : String(err) }) as Awaited<ReturnType<typeof sellFrom>>);
      return { wallet, ok: r.ok, sent: r.sent, pending: r.pending, signature: r.signature, error: r.error, note: r.note, warning: r.warning };
    }),
  );
  return { ok: rows.every((r) => r.ok), live, pending: rows.some((r) => r.pending), note: sellSummary(live, rows), rows };
}

/** SOL sent along with the buy amount: tx fees, the Sender tip and the coin account's rent. */
const COIN_FUND_EXTRA_SOL = 0.01;
const FUND_WAIT_MS = 20_000;

/**
 * Wallet per coin: a new wallet, funded from the main wallet with the buy plus COIN_FUND_EXTRA_SOL, then the buy from it.
 * Each step says how far it got: a failed buy leaves the SOL in the new wallet (Sweep sends it back).
 */
async function coinWallet(mint: string, sol: string) {
  if (!isAddress(mint)) return { ok: false, error: "not a coin address" };
  const amount = Number(sol);
  if (!(amount > 0)) return { ok: false, error: "SOL to spend must be above 0" };
  // buy() checks this too, but only after the SOL has left the main wallet.
  if (amount > Number(settings().maxBuySol)) return { ok: false, error: `SOL amount is above MAX_BUY_SOL (${settings().maxBuySol})` };
  if (!settings().live) return { ok: false, error: "quote only (PUMP_LIVE off): no wallet made, nothing sent" };
  // Named after the coin, numbered: a second wallet on the same coin gets -2.
  const [account] = await createAccounts(mint.slice(0, 6), 1);
  if (!account) return { ok: false, error: "no wallet made" };
  const fund = (amount + COIN_FUND_EXTRA_SOL).toFixed(9).replace(/0+$/, "");
  const funded = await transfer(account.pubkey, null, fund);
  if (!funded.ok) return { ok: false, account, error: `wallet ${account.name} made, funding failed: ${funded.error}` };
  const kp = await accountSigner(account.pubkey);
  const until = Date.now() + FUND_WAIT_MS;
  // A confirmed transfer already put the SOL there; poll only when it came back pending.
  while (funded.pending && (await withSigner(kp, () => solBalance()).catch(() => 0)) < amount) {
    if (Date.now() > until) return { ok: false, account, error: `wallet ${account.name} funding not seen in ${FUND_WAIT_MS / 1000}s; buy from its card once the SOL shows` };
    await sleep(1_000);
  }
  const bought = await withSigner(kp, () => buy(mint, sol));
  if (!bought.ok) return { ...bought, account, error: `wallet ${account.name} funded, buy failed: ${bought.error}; Sweep returns the SOL` };
  return { ...bought, account };
}
