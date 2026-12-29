import { baseFeed, bnbFeed } from "@/lib/bnb";
import { isBnbAddress } from "@/lib/bnb-pure";
import { FORBIDDEN, foreign } from "@/lib/same-site";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** The EVM feeds (chain "bsc" or "base", default bsc): { rev, coin } reads one; { wallet, add | muted | remove } edits its watched list. */
export async function POST(req: Request) {
  if (foreign(req)) return FORBIDDEN();
  const body = ((await req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const feed = body.chain === "base" ? baseFeed : bnbFeed;
  if (body.wallet !== undefined) {
    if (!isBnbAddress(body.wallet)) return Response.json({ error: "not a wallet address (0x and 40 characters)" }, { status: 400 });
    const edit = typeof body.add === "string" ? { add: body.add } : body.remove === true ? { remove: true as const } : typeof body.muted === "boolean" ? { muted: body.muted } : null;
    if (!edit) return Response.json({ error: "nothing to change" }, { status: 400 });
    const error = await feed.editWallet(body.wallet, edit).catch((err: unknown) => `not saved: ${err instanceof Error ? err.message : err}`);
    return Response.json(error ? { error } : { ok: true }, { status: error ? 400 : 200 });
  }
  return Response.json(feed.view(Number(body.rev) || 0, isBnbAddress(body.coin) ? body.coin.toLowerCase() : null));
}
