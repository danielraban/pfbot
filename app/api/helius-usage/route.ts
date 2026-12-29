import { settings } from "@/lib/env";
import { heliusUsage } from "@/lib/helius-usage";
import { crossSite, FORBIDDEN } from "@/lib/same-site";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Helius credits this cycle, for the Settings tab. on: false without HELIUS_PROJECT_ID and HELIUS_API_KEY. */
export async function GET(req: Request) {
  if (crossSite(req)) return FORBIDDEN();
  const { heliusKey, heliusProjectId } = settings();
  if (!heliusKey || !heliusProjectId) return Response.json({ on: false });
  return Response.json({ on: true, ...(await heliusUsage(heliusProjectId, heliusKey)) });
}
