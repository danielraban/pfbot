import { coinIntel } from "@/lib/tape";
import { crossSite, FORBIDDEN, isAddress } from "@/lib/same-site";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req: Request) {
  if (crossSite(req)) return FORBIDDEN();
  const mint = new URL(req.url).searchParams.get("mint") ?? "";
  if (!isAddress(mint)) return Response.json({ error: "bad mint" }, { status: 400 });
  return Response.json(await coinIntel(mint));
}
