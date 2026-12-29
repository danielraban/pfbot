import { techView } from "@/lib/tech";
import { FORBIDDEN, offHost } from "@/lib/same-site";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** The Tech tab: coins the classifier says ship a product (lib/tech.ts). Display only. */
export async function GET(req: Request) {
  if (offHost(req)) return FORBIDDEN();
  return Response.json(await techView());
}
