/** Helius credits left this cycle (Admin API), for the Settings tab. No imports: tested directly. */
export type HeliusUsage = {
  plan: string | null;
  used: number;
  limit: number;
  remaining: number;
  prepaid: number;
  /** Cycle end, YYYY-MM-DD UTC. */
  end: string;
  daysLeft: number;
  /** Credits the whole cycle uses at the pace so far. */
  projected: number;
  /** At that pace the plan's credits and the prepaid ones run out before the cycle ends. */
  short: boolean;
  /** Biggest consumers first, zeros left out. */
  top: { name: string; credits: number }[];
};

const DAY_MS = 86_400_000;
const TIMEOUT_MS = 5_000;
const KEEP_MS = 10 * 60_000;
const NAMES: Record<string, string> = { rpc: "RPC", das: "DAS", laserstreamWebsocket: "Websockets", laserstreamGrpc: "LaserStream gRPC", preConfirmations: "Preconfirmations", enhancedApi: "Enhanced API", walletApi: "Wallet API" };

/** The Admin API's reply as the page shows it; null when a figure it needs is missing. */
export function parseUsage(body: unknown, now = Date.now()): HeliusUsage | null {
  const b = (body ?? {}) as { creditsUsed?: unknown; creditsRemaining?: unknown; prepaidCreditsRemaining?: unknown; prepaidCreditsUsed?: unknown; creditCycle?: { start?: string; end?: string }; subscriptionDetails?: { creditsLimit?: unknown; plan?: string }; credits?: Record<string, unknown> };
  const used = b.creditsUsed;
  const remaining = b.creditsRemaining;
  const limit = b.subscriptionDetails?.creditsLimit;
  const start = Date.parse(b.creditCycle?.start ?? "");
  const end = Date.parse(b.creditCycle?.end ?? "");
  if (typeof used !== "number" || typeof remaining !== "number" || typeof limit !== "number" || !(end > start)) return null;
  const num = (x: unknown) => (typeof x === "number" ? x : 0);
  const prepaid = num(b.prepaidCreditsRemaining);
  // A day at least: the first hours of a cycle say little about its pace.
  const elapsed = Math.min(end - start, Math.max(DAY_MS, now - start));
  const projected = Math.round((used * (end - start)) / elapsed);
  return {
    plan: b.subscriptionDetails?.plan ?? null,
    used,
    limit,
    remaining,
    prepaid,
    end: b.creditCycle!.end!,
    daysLeft: Math.max(0, Math.ceil((end - now) / DAY_MS)),
    projected,
    // used counts prepaid credits too, so the prepaid ones already spent belong on the other side as well.
    short: projected > limit + prepaid + num(b.prepaidCreditsUsed),
    top: Object.entries(b.credits ?? {})
      .flatMap(([k, v]) => (typeof v === "number" && v > 0 ? [{ name: NAMES[k] ?? k, credits: v }] : []))
      .sort((x, y) => y.credits - x.credits),
  };
}

const g = globalThis as typeof globalThis & { __pfbotHeliusUsage?: { at: number; id: string; usage: HeliusUsage } };

/** The project's usage, a good read kept KEEP_MS. Never throws: the error says why there is none. */
export async function heliusUsage(id: string, key: string): Promise<{ usage: HeliusUsage } | { error: string }> {
  const kept = g.__pfbotHeliusUsage;
  if (kept && kept.id === id && Date.now() - kept.at < KEEP_MS) return { usage: kept.usage };
  try {
    const r = await fetch(`https://admin-api.helius.xyz/v0/admin/projects/${encodeURIComponent(id)}/usage`, { headers: { "X-Api-Key": key }, cache: "no-store", signal: AbortSignal.timeout(TIMEOUT_MS) });
    const body = (await r.json().catch(() => null)) as { message?: unknown } | null;
    if (!r.ok) return { error: typeof body?.message === "string" ? body.message : `HTTP ${r.status}` };
    const usage = parseUsage(body);
    if (!usage) return { error: "unexpected reply" };
    g.__pfbotHeliusUsage = { at: Date.now(), id, usage };
    return { usage };
  } catch {
    return { error: "no answer" };
  }
}
