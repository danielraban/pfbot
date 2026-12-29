import { execFile } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseEnv, promisify } from "node:util";
import { banUntil, gmgnTurn, parseFacts, type GmgnSent, type CoinFacts } from "./gmgn-facts";

const exec = promisify(execFile);

// Display reads (page tabs) share one key with trading reads (snipes, signals, copy facts). A 429 from
// either pauses the snipe rule, so display reads get a budget of their own; trading reads never wait.
// ponytail: fixed per-minute cap; a real priority queue if the trading reads alone start hitting 429s.
const DISPLAY_PER_MIN = 20;
/** Error code of a display read refused by that budget (no call was made). */
const GMGN_BUDGET = "GMGN_BUDGET";

/**
 * Run `gmgn-cli ... --raw` and parse its JSON. use "display" for reads that only fill a page: past
 * DISPLAY_PER_MIN in a minute they fail at once (no call made), keeping the key's rate for trading.
 */
export async function gmgn(args: string[], use: "trade" | "display" = "trade", timeoutMs = 15_000): Promise<unknown> {
  // Until it lifts, every caller fails here at once, with no request sent.
  const g0 = globalThis as typeof globalThis & { __pfbotGmgnBanUntil?: number };
  const left = (g0.__pfbotGmgnBanUntil ?? 0) - Date.now();
  if (left > 0) throw Object.assign(new Error("GMGN rate limited"), { stderr: `GMGN rate limit (429): waiting ${Math.ceil(left / 1000)} s for the ban to lift, nothing sent` });
  try {
    return await gmgnCall(args, use, timeoutMs);
  } catch (err) {
    const e = (err ?? {}) as { stderr?: unknown };
    // stderr only: a CLI error's message holds the command line, whose addresses can contain "429".
    const until = banUntil(String(e.stderr ?? ""), Date.now());
    if (until) g0.__pfbotGmgnBanUntil = Math.max(g0.__pfbotGmgnBanUntil ?? 0, until);
    throw err;
  }
}

/** Waits for this call's turn (gmgnTurn). Nothing on the buy or sell path reads GMGN, so no trade waits here. */
async function gmgnPace(args: string[]): Promise<void> {
  const g = globalThis as typeof globalThis & { __pfbotGmgnSent?: GmgnSent; __pfbotGmgnBanUntil?: number };
  const now = Date.now();
  const turn = gmgnTurn(g.__pfbotGmgnSent ?? [], args, now);
  g.__pfbotGmgnSent = turn.sent;
  const waitMs = turn.at - now;
  if (waitMs <= 0) return;
  await new Promise((ok) => setTimeout(ok, waitMs));
  // Banned while it waited: a request now would only extend the ban.
  const left = (g.__pfbotGmgnBanUntil ?? 0) - Date.now();
  if (left > 0) throw Object.assign(new Error("GMGN rate limited"), { stderr: `GMGN rate limit (429): waiting ${Math.ceil(left / 1000)} s for the ban to lift, nothing sent` });
}

async function gmgnCall(args: string[], use: "trade" | "display", timeoutMs: number): Promise<unknown> {
  if (use === "display") {
    const g = globalThis as typeof globalThis & { __pfbotGmgnDisplay?: number[] };
    const now = Date.now();
    const recent = (g.__pfbotGmgnDisplay ?? []).filter((t) => now - t < 60_000);
    g.__pfbotGmgnDisplay = recent;
    if (recent.length >= DISPLAY_PER_MIN) {
      throw Object.assign(new Error("GMGN display budget used"), { code: GMGN_BUDGET, stderr: `display reads capped at ${DISPLAY_PER_MIN} a minute, kept for trading` });
    }
    recent.push(now);
  }
  await gmgnPace(args);
  const fast = await direct(args, timeoutMs);
  if (fast !== NOT_DIRECT) return fast;
  const { stdout } = await exec("gmgn-cli", [...args, "--raw"], { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
  return JSON.parse(stdout);
}

const NOT_DIRECT = Symbol("not direct");
type GmgnClient = {
  getTrenches(chain: string, types?: string[], platforms?: string[], limit?: number, filters?: Record<string, unknown>): Promise<unknown>;
  getKol(chain?: string, limit?: number): Promise<unknown>;
};
type ClientState = {
  inFlight: Map<string, { call: Promise<unknown>; at: number }>;
  client?: Promise<{ api: GmgnClient; sanitize: (data: unknown) => unknown } | null>;
  // No client (no key or CLI yet, or a failed load): loaded again after this, not never.
  clientMissedAt?: number;
  // In-process calls that failed in a row for a reason the CLI might not share (not a 429, timeout or HTTP answer).
  clientFailures: number;
};
// On globalThis, as the server's boot code (snipe and KOL polls) and its routes are bundled apart: one client,
// one in-flight join and one failure count for both, so the same call from each is made once.
const st: ClientState = ((globalThis as typeof globalThis & { __pfbotGmgn?: ClientState }).__pfbotGmgn ??= { inFlight: new Map(), clientFailures: 0 });
// In-process calls still out, by their CLI args. One out longer than this is taken as hung (a dead socket the
// client never times out): the next call starts afresh instead of joining it forever.
const inFlight = st.inFlight;
const HUNG_MS = 30_000;
const CLIENT_RETRY_MS = 5 * 60_000;

/** Null when the CLI or GMGN_API_KEY is missing: every call then goes through the CLI. */
function gmgnClient(): Promise<{ api: GmgnClient; sanitize: (data: unknown) => unknown } | null> {
  if (st.clientMissedAt != null && Date.now() - st.clientMissedAt > CLIENT_RETRY_MS) {
    st.client = undefined;
    st.clientMissedAt = undefined;
  }
  return (st.client ??= (async () => {
    // The CLI's key: ~/.config/gmgn/.env wins over the environment (gmgn-cli dist/config.js loads it with
    // override), so both paths spend the same key's rate budget. Read here, never written into process.env.
    const globalEnv = join(homedir(), ".config", "gmgn", ".env");
    const apiKey = ((existsSync(globalEnv) ? parseEnv(readFileSync(globalEnv, "utf8")).GMGN_API_KEY : undefined) ?? process.env.GMGN_API_KEY)?.trim();
    const bin = (process.env.PATH ?? "").split(delimiter).map((dir) => join(dir, "gmgn-cli")).find((f) => existsSync(f));
    if (!apiKey || !bin) {
      st.clientMissedAt = Date.now();
      return null;
    }
    const dist = dirname(realpathSync(bin));
    const load = (rel: string) => import(/* webpackIgnore: true */ /* turbopackIgnore: true */ pathToFileURL(join(dist, rel)).href);
    const mod = (await load("client/OpenApiClient.js")) as { OpenApiClient: new (c: { apiKey: string; host: string }) => GmgnClient };
    // The CLI's own output filter (prompt-injection framing, hidden characters in coin names): same answer as --raw.
    const clean = (await load("sanitize.js")) as { sanitizeForOutput: (data: unknown) => unknown };
    return { api: new mod.OpenApiClient({ apiKey, host: "https://openapi.gmgn.ai" }), sanitize: clean.sanitizeForOutput };
  })().catch((err: unknown) => {
    console.error("GMGN in-process client unavailable, using the CLI:", err instanceof Error ? err.message : err);
    st.clientMissedAt = Date.now();
    return null;
  }));
}

/** `--flag a b --other c` -> { flag: [a, b], other: [c] }. */
function flags(args: string[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  let key: string | null = null;
  for (const a of args) {
    if (a.startsWith("--")) out[(key = a.slice(2))] ??= [];
    else if (key) out[key]!.push(a);
  }
  return out;
}

/**
 * The polled calls (snipe, curve and graduate trenches; the KOL feed) through the in-process client, as
 * the CLI's command would make them (gmgn-cli dist/commands/market.js, track.js). NOT_DIRECT for any
 * other command, or when the client fails for any reason but a rate limit: the CLI then makes the call.
 */
async function direct(args: string[], timeoutMs: number): Promise<unknown> {
  const [group, cmd, ...rest] = args;
  const f = flags(rest);
  const chain = f.chain?.[0];
  const known = Object.keys(f).every((k) => (group === "market" && cmd === "trenches" ? ["chain", "type", "launchpad-platform", "max-created"] : ["chain", "limit"]).includes(k));
  if (!chain || !known || !((group === "market" && cmd === "trenches") || (group === "track" && cmd === "kol"))) return NOT_DIRECT;
  // Stepped aside after repeated failures: the CLI makes the calls until CLIENT_RETRY_MS is up.
  if (st.clientMissedAt != null && Date.now() - st.clientMissedAt <= CLIENT_RETRY_MS) return NOT_DIRECT;
  const loaded = await gmgnClient();
  if (!loaded) return NOT_DIRECT;
  const c = loaded.api;
  const maxCreated = f["max-created"]?.[0];
  // The client cannot be aborted: a call past our timeout keeps going (its own 429 sleep and retry included).
  // The same request while it is still out joins it, never stacks a second one on the same key.
  const key = args.join(" ");
  const out = inFlight.get(key);
  // Not one older than this call's own timeout either: it has already timed out for whoever started it.
  let call = out && Date.now() - out.at < Math.min(HUNG_MS, timeoutMs) ? out.call : undefined;
  if (!call) {
    const mine = (
      cmd === "trenches"
        ? c.getTrenches(chain, f.type, f["launchpad-platform"], undefined, maxCreated ? { max_created: maxCreated } : undefined)
        : c.getKol(chain, f.limit?.[0] ? Number(f.limit[0]) : undefined)
    ).finally(() => {
      if (inFlight.get(key)?.call === mine) inFlight.delete(key); // a hung one replaced since: not ours to clear
    });
    call = mine;
    inFlight.set(key, { call: mine, at: Date.now() });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`GMGN ${group} ${cmd} timed out`)), timeoutMs)));
  try {
    const out = loaded.sanitize(await Promise.race([call, late]));
    st.clientFailures = 0;
    return out;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // A rate limit is GMGN's answer: the CLI would get the same, so say it the CLI's way (gmgnBackoff reads stderr).
    // A timeout too: the client may be sleeping out a 429, and a CLI call now would only add to it.
    // Any other HTTP error is GMGN's answer too (the client's messages say "failed: HTTP <status>"): the CLI
    // would get the same, and asking twice spends the key's budget twice. Only a client failure retries.
    if (/\b429\b|rate.?limit|timed out|failed: HTTP \d/i.test(msg)) throw Object.assign(new Error(msg), { stderr: msg });
    console.error(`GMGN in-process ${group} ${cmd} failed, retrying through the CLI:`, msg.split("\n")[0]);
    // The client itself failing again and again (a changed answer, an SDK bug): every poll would cost two GMGN
    // calls. After 3 in a row it steps aside for CLIENT_RETRY_MS, as when it cannot load.
    if (++st.clientFailures >= 3) {
      st.clientFailures = 0;
      st.clientMissedAt = Date.now();
      console.error(`GMGN in-process client failed 3 times in a row: the CLI makes these calls for ${CLIENT_RETRY_MS / 60_000} min`);
    }
    return NOT_DIRECT;
  } finally {
    clearTimeout(timer);
  }
}

/** Last stderr line from the CLI, or the first line of the error. */
export function gmgnError(err: unknown, fallback: string): string {
  const stderr = err && typeof err === "object" && "stderr" in err ? String(err.stderr).trim() : "";
  return stderr.split("\n").at(-1) || (err instanceof Error ? err.message.split("\n")[0] : fallback);
}

/**
 * How a failed CLI call should back off: "off" (no CLI or no key), "pause" (rate limited), or null.
 * Reads stderr and the error code only: err.message holds the command line, whose addresses can contain "429".
 */
export function gmgnBackoff(err: unknown): "off" | "pause" | "budget" | null {
  const e = (err ?? {}) as { stderr?: unknown; code?: unknown };
  // Our own per-minute cap (see gmgn()): it frees within a minute, so callers wait a minute, not their
  // long rate-limit pause. Typed, so no caller has to parse it from the message.
  if (e.code === GMGN_BUDGET) return "budget";
  const text = `${String(e.stderr ?? "")} ${String(e.code ?? "")}`;
  if (/ENOENT|GMGN_API_KEY is required/.test(text)) return "off";
  return /\b429\b|rate.?limit/i.test(text) ? "pause" : null;
}

/**
 * Every whole coinFacts read, kept FACTS_TTL_MS, so the Live feed shows a copy's facts with no read of its own, and
 * reads a coin again only once its entry runs out (the feed dims values past 15 min). On globalThis: copies
 * (instrumentation bundle) and the feed (route bundle) load this file separately.
 */
const FACTS_TTL_MS = 60 * 60_000;
type FactsHit = { at: number; facts: CoinFacts };
const factsCache = () => ((globalThis as typeof globalThis & { __pfbotGmgnFacts?: Map<string, FactsHit> }).__pfbotGmgnFacts ??= new Map());
/** The kept read and when it was made, or null past FACTS_TTL_MS. */
export function cachedFacts(mint: string): FactsHit | null {
  const hit = factsCache().get(mint);
  return hit && Date.now() - hit.at < FACTS_TTL_MS ? hit : null;
}

/** Room for an optional display read: under `keep` display calls left this minute, and no 429 ban in the last 10 min. */
export function gmgnDisplayRoom(keep: number): boolean {
  const g = globalThis as typeof globalThis & { __pfbotGmgnDisplay?: number[]; __pfbotGmgnBanUntil?: number };
  const now = Date.now();
  if (now < (g.__pfbotGmgnBanUntil ?? 0) + 10 * 60_000) return false;
  return DISPLAY_PER_MIN - (g.__pfbotGmgnDisplay ?? []).filter((t) => now - t < 60_000).length > keep;
}

/**
 * Both GMGN reads, the second paced after the first (gmgnTurn). One failing keeps the other's fields (the failed side
 * parses as null). Throws only when both fail.
 */
export async function coinFacts(mint: string, use: "trade" | "display" = "trade"): Promise<{ facts: CoinFacts; error?: string; failed?: unknown }> {
  const [info, holders] = await Promise.allSettled([
    gmgn(["token", "info", "--chain", "sol", "--address", mint], use),
    gmgn(["token", "holders", "--chain", "sol", "--address", mint, "--limit", "100"], use),
  ]);
  // Both failed: the reason carries GMGN_BUDGET only when both were budget refusals (nothing sent at all).
  if (info.status === "rejected" && holders.status === "rejected") {
    throw (info.reason as { code?: unknown } | null)?.code === GMGN_BUDGET ? holders.reason : info.reason;
  }
  const failed = info.status === "rejected" ? info.reason : holders.status === "rejected" ? holders.reason : null;
  const facts = parseFacts(info.status === "fulfilled" ? info.value : null, holders.status === "fulfilled" ? holders.value : null);
  // Only whole reads are kept: a missing holder list would show as no snipers.
  if (!failed) {
    const cache = factsCache();
    cache.set(mint, { at: Date.now(), facts });
    // Over 2,000: expired entries go first, then the oldest (a Map keeps insertion order), never the whole cache.
    if (cache.size > 2_000) {
      const now = Date.now();
      for (const [m, hit] of cache) if (now - hit.at >= FACTS_TTL_MS) cache.delete(m);
      for (const m of cache.keys()) {
        if (cache.size <= 1_500) break;
        cache.delete(m);
      }
    }
  }
  return {
    facts,
    ...(failed ? { error: gmgnError(failed, "GMGN read failed"), failed } : {}),
  };
}
