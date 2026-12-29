// Display only: nothing trades on it.
import { bool, taxPct } from "./bnb-pure.ts";
import { type CoinFacts, rowSignal, SCORE_REPLAY, SNIPER_WARN_PCT, type RowReason } from "./gmgn-facts.ts";
import type { NameLabel } from "./same-name.ts";

/** `token security` for a Solana coin. Null: GMGN did not say. */
export type SolSecurity = { mintRenounced: boolean | null; freezeRenounced: boolean | null; honeypot: boolean | null; buyTaxPct: number | null; sellTaxPct: number | null };

/** Pure: a `gmgn-cli token security --chain sol` body to facts (lib/fixtures/gmgn-sol-legit.json). */
export function parseSolSecurity(body: unknown): SolSecurity {
  const s = (body ?? {}) as Record<string, unknown>;
  const cannotSell = bool(s.can_not_sell);
  const honeypot = bool(s.is_honeypot, s.honeypot);
  return {
    mintRenounced: bool(s.renounced_mint),
    freezeRenounced: bool(s.renounced_freeze_account),
    honeypot: honeypot || cannotSell ? true : honeypot ?? cannotSell,
    buyTaxPct: taxPct(s.buy_tax),
    sellTaxPct: taxPct(s.sell_tax),
  };
}

// ponytail: heuristic thresholds, not replay-tested (only snipers is). Tune once checks are logged against rugs.
const SAFE = { taxPct: 10, serialMin: 10, massLauncher: 100, devHoldPct: 10, top10Pct: 40, bundlerPct: 20 };

export type Flag = { key: string; text: string; level: "danger" | "caution" };
export type Grade = "ok" | "caution" | "danger" | "unchecked";
export type SafetyIn = {
  facts: CoinFacts | null;
  security: SolSecurity | null;
  /** The same-name check's label (vamp: a copy of an older coin). */
  name: NameLabel | null;
  site: "real" | "cheap" | null;
};

/**
 * Danger if any danger flag, caution if any caution flag, else ok. A fact not read gives no flag: it is listed as
 * unknown, and with any danger check unread the grade is "unchecked", never ok.
 */
export function safetyGrade({ facts: f, security: s, name, site }: SafetyIn): { grade: Grade; flags: Flag[]; unknown: string[] } {
  const flags: Flag[] = [];
  const unknown: string[] = [];
  const flag = (level: Flag["level"], key: string, text: string) => flags.push({ key, text, level });
  const check = (label: string, known: boolean, bad: boolean, level: Flag["level"], text: string) => {
    if (!known) unknown.push(label);
    else if (bad) flag(level, label, text);
  };
  check("mint", s?.mintRenounced != null, s?.mintRenounced === false, "danger", "dev can still mint more");
  check("freeze", s?.freezeRenounced != null, s?.freezeRenounced === false, "danger", "dev can freeze wallets");
  check("honeypot", s?.honeypot != null, s?.honeypot === true, "danger", "honeypot: cannot be sold");
  const taxes = [s?.buyTaxPct ?? null, s?.sellTaxPct ?? null];
  check("tax", taxes.every((t) => t != null), taxes.some((t) => t != null && t > SAFE.taxPct), "danger", `tax ${taxes[0]}% buy, ${taxes[1]}% sell`);
  check("name", name != null && name !== "unknown", name === "vamp", "danger", "copies an older coin's name");
  const coins = f?.devCoins ?? null;
  const grads = f?.devGrads ?? null;
  if (coins == null || grads == null) unknown.push("dev history");
  else if (coins >= SAFE.serialMin && grads === 0) flag("danger", "dev", `dev launched ${coins.toLocaleString("en-US")} coins, none graduated`);
  else if (coins >= SAFE.massLauncher) flag("caution", "dev", `dev launched ${coins.toLocaleString("en-US")} coins, ${grads} graduated`);
  check("dev hold", f?.devHoldPct != null, (f?.devHoldPct ?? 0) >= SAFE.devHoldPct, "caution", `dev holds ${Math.round(f?.devHoldPct ?? 0)}%`);
  check("top 10", f?.top10Pct != null, (f?.top10Pct ?? 0) >= SAFE.top10Pct, "caution", `top 10 hold ${Math.round(f?.top10Pct ?? 0)}%`);
  check("bundlers", f?.bundlerPct != null, (f?.bundlerPct ?? 0) >= SAFE.bundlerPct, "caution", `bundlers hold ${Math.round(f?.bundlerPct ?? 0)}%`);
  check("snipers", f?.sniperPct != null, (f?.sniperPct ?? 0) >= SNIPER_WARN_PCT, "caution", `snipers hold ${Math.round(f?.sniperPct ?? 0)}%`);
  if (site === "cheap") flag("caution", "site", "website on a free host");
  const dangerUnread = ["mint", "freeze", "honeypot", "tax", "name", "dev history"].some((k) => unknown.includes(k));
  const grade: Grade = flags.some((x) => x.level === "danger") ? "danger" : flags.length ? "caution" : dangerUnread ? "unchecked" : "ok";
  return { grade, flags, unknown };
}

export function runOdds(f: CoinFacts | null, now: number): { score: number; reasons: RowReason[]; replay: { mean: number; won: number; n: number } | null } {
  const sig = rowSignal({
    wallet: null,
    others: 0,
    grad: f?.progress == null ? null : f.progress >= 1,
    holders: f?.holders ?? null,
    ageMin: f?.createdAt ? (now - f.createdAt) / 60_000 : null,
    sniperPct: f?.sniperPct ?? null,
    smartDegens: f?.smartDegens ?? null,
  });
  return { ...sig, replay: SCORE_REPLAY[sig.score] ?? null };
}
