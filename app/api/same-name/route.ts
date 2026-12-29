import { isBnbAddress } from "@/lib/bnb-pure";
import { openName } from "@/lib/same-name-read";
import { FORBIDDEN, foreign, isAddress } from "@/lib/same-site";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** { chain: "sol" | "bsc" | "base", address }: is the opened coin the first of its name, or a copy? */
export async function POST(req: Request) {
  if (foreign(req)) return FORBIDDEN();
  const body = ((await req.json().catch(() => null)) ?? {}) as { chain?: unknown; address?: unknown };
  const { chain, address } = body;
  if ((chain === "bsc" || chain === "base") && isBnbAddress(address)) return Response.json(await openName(chain, address.toLowerCase()));
  if (chain === "sol" && typeof address === "string" && isAddress(address)) return Response.json(await openName("sol", address));
  return Response.json({ error: "bad coin address" }, { status: 400 });
}
