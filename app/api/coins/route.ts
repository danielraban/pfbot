import { feedCoins, knownSites } from "@/lib/tape";
import { FORBIDDEN, foreign, isAddress } from "@/lib/same-site";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** The Live page's rows: what each coin is worth now, its ticker, holders and curve. */
const MAX_MINTS = 30;
/** { sitesOf: mints }: only the websites already read for them (the Real site tab's older rows). A map lookup. */
const MAX_SITES = 200;

export async function POST(req: Request) {
  if (foreign(req)) return FORBIDDEN();
  const body = (await req.json().catch(() => ({}))) as { mints?: unknown; sitesOf?: unknown };
  if (Array.isArray(body.sitesOf)) return Response.json(knownSites(body.sitesOf.filter((m): m is string => typeof m === "string").slice(0, MAX_SITES)));
  const mints = Array.isArray(body.mints) ? [...new Set(body.mints.filter((m): m is string => typeof m === "string" && isAddress(m)))].slice(0, MAX_MINTS) : [];
  return Response.json(await feedCoins(mints));
}
