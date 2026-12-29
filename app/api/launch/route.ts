import { accountSigner, listAccounts } from "@/lib/accounts";
import { markHandTraded } from "@/lib/auto";
import { burnLp, claimFees, launchCoin, launchHistory, launchPool, uploadMetadata } from "@/lib/launch";
import { FORBIDDEN, foreign } from "@/lib/same-site";
import { keypair, withSigner } from "@/lib/trade";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * The Launch tab. `upload` (image as base64 + coin fields) returns a metadata uri; `launch` makes the coin and its dev
 * and bundle buys in one Jito bundle (lib/launch.ts). Both JSON: foreign() refuses anything else (CORS preflight).
 */
export async function POST(req: Request) {
  if (foreign(req)) return FORBIDDEN();
  try {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const str = (k: string) => (typeof body[k] === "string" ? (body[k] as string) : "");
    if (body.action === "upload") {
      if (!str("image")) return Response.json({ ok: false, error: "pick an image" });
      const text = (k: string) => str(k).trim();
      const uri = await uploadMetadata(
        { bytes: Buffer.from(str("image"), "base64"), type: str("imageType") },
        { name: text("name"), symbol: text("symbol"), description: text("description"), twitter: text("twitter"), telegram: text("telegram"), website: text("website") },
      );
      return Response.json({ ok: true, uri });
    }
    if (body.action === "history") {
      // Main and every extra wallet (archived too: they may still hold a launch's coins).
      const main = keypair().publicKey.toBase58();
      const accounts = await listAccounts();
      const names = Object.fromEntries([[main, "Main (bot)"], ...accounts.map((a) => [a.pubkey, a.name])]);
      return Response.json({ ok: true, main, names, rows: await launchHistory(Object.keys(names)) });
    }
    if (body.action === "burnLp") {
      // The launching wallet holds the LP tokens, so it signs the burn.
      const by = str("wallet");
      return Response.json(by === "main" ? await burnLp(str("pool")) : await withSigner(await accountSigner(by), () => burnLp(str("pool"))));
    }
    if (body.action === "claim") {
      // Signed by the wallet that launched the coin (it pays the fee; with a split anyone may distribute).
      const by = str("wallet");
      return Response.json(by === "main" ? await claimFees(str("mint")) : await withSigner(await accountSigner(by), () => claimFees(str("mint"))));
    }
    if (body.action !== "launch") return Response.json({ ok: false, error: "unknown action" });
    const wallet = str("wallet");
    // Bundle buyers: our wallets only (accountSigner throws for any other), Main only when it is not the launcher.
    const rows = Array.isArray(body.buyers) ? (body.buyers as { wallet?: unknown; sol?: unknown }[]) : [];
    const buyers = await Promise.all(
      rows.map(async (b) => ({ kp: String(b.wallet) === "main" && wallet !== "main" ? keypair() : await accountSigner(String(b.wallet ?? "")), sol: String(b.sol ?? "") })),
    );
    // Fee split: any addresses; "main" and our wallets' keys come in as addresses already.
    const split = Array.isArray(body.split) ? (body.split as { address?: unknown; bps?: unknown }[]).map((x) => ({ address: String(x.address ?? "") === "main" ? keypair().publicKey.toBase58() : String(x.address ?? ""), bps: Number(x.bps) })) : [];
    const params = { name: str("name"), symbol: str("symbol"), uri: str("uri").trim(), devBuySol: str("devBuySol"), holderReward: body.holderReward === true, buyers, split };
    // "pool": straight into a PumpSwap pool, no curve (no dev buy, split or holder rewards there).
    const run =
      body.mode === "pool"
        ? () => launchPool({ name: params.name, symbol: params.symbol, uri: params.uri, poolSol: str("poolSol"), poolPct: Number(body.poolPct), buyers })
        : () => launchCoin(params);
    const r = wallet === "main" ? await run() : await withSigner(await accountSigner(wallet), run);
    // Our own coin, from any wallet: copies never buy it, and on Main the dev bag is a hand coin, not a bot position.
    if (r.live && r.mint && (r.ok || r.pending)) markHandTraded(r.mint);
    return Response.json(r);
  } catch (err) {
    return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}
