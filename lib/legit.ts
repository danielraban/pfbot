import { siteOf } from "./coin-site";
import { cachedFacts, coinFacts, gmgn, gmgnError } from "./gmgn";
import type { CoinFacts } from "./gmgn-facts";
import { parseSolSecurity, runOdds, safetyGrade, type SolSecurity } from "./legit-pure";
import { openName } from "./same-name-read";

/**
 * The coin check for a pasted Solana coin: GMGN facts (kept facts when the feed already read them), `token security`,
 * and the vamp check, read together. Display only, off the trade path. A read that fails leaves its checks "unknown".
 */
export type LegitView = {
  mint: string;
  at: number;
  safety: ReturnType<typeof safetyGrade>;
  run: ReturnType<typeof runOdds>;
  errors: string[];
};

const KEEP_MS = 5 * 60_000;
const kept = () => ((globalThis as typeof globalThis & { __pfbotLegit?: Map<string, LegitView> }).__pfbotLegit ??= new Map());

export async function legitCheck(mint: string): Promise<LegitView> {
  const hit = kept().get(mint);
  if (hit && Date.now() - hit.at < KEEP_MS) return hit;
  const errors: string[] = [];
  const cached = cachedFacts(mint)?.facts;
  // Kept facts from before dev history was parsed lack it: read again then.
  const useCached = cached && cached.devCoins !== undefined;
  const [facts, security, name] = await Promise.all([
    useCached
      ? Promise.resolve<CoinFacts | null>(cached)
      : coinFacts(mint, "display").then(
          (r) => (r.error && errors.push(r.error), r.facts),
          (err) => (errors.push(gmgnError(err, "GMGN facts failed")), null),
        ),
    gmgn(["token", "security", "--chain", "sol", "--address", mint], "display").then(
      (b): SolSecurity => parseSolSecurity(b),
      (err) => (errors.push(gmgnError(err, "GMGN security failed")), null),
    ),
    openName("sol", mint).catch(() => null),
  ]);
  const view: LegitView = {
    mint,
    at: Date.now(),
    safety: safetyGrade({ facts, security, name: name?.label ?? null, site: siteOf(name?.website)?.kind ?? null }),
    run: runOdds(facts, Date.now()),
    errors,
  };
  // Only a whole read is kept: a failed one is asked again on the next open.
  if (!errors.length && name && name.label !== "unknown" && name.site !== "reading") {
    const map = kept();
    map.set(mint, view);
    if (map.size > 500) map.delete(map.keys().next().value!);
  }
  return view;
}
