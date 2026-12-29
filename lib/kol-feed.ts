import { appendFile, mkdir, open } from "node:fs/promises";
import { gmgn, gmgnError } from "./gmgn";
import { parseKolTrades, type KolTrade } from "./kols";
import { rankCandidates, type Candidate, type Seed } from "./wallet-finder";
import { walletProfits } from "./wallet-profits";

/** The GMGN KOL trade feed: logged to data/kol-trades.jsonl for Wallets to try. */

const HISTORY_MS = 60 * 60 * 1000;
const LOG = "data/kol-trades.jsonl";

type Slot = {
  at: number;
  trades: Map<string, KolTrade>;
  pending?: Promise<void>;
};

function slot(): Slot {
  const g = globalThis as typeof globalThis & { __pfbotKolTrades?: Slot };
  g.__pfbotKolTrades ??= { at: 0, trades: new Map() };
  return g.__pfbotKolTrades;
}

/** The last `bytes` of a file as text ("" if there is no file). The first line may be torn. */
async function tailText(path: string, bytes: number): Promise<string> {
  const file = await open(path, "r").catch(() => null);
  if (!file) return "";
  try {
    const { size } = await file.stat();
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    await file.read(buf, 0, buf.length, start);
    return buf.toString("utf8");
  } finally {
    await file.close();
  }
}

// About an hour of the log (~350 bytes a trade, ~1,300 trades an hour), with room to spare.
const SEED_BYTES = 1024 * 1024;

/** KOL trades logged since `sinceMs`, from the last `bytes` of the log (old duplicate rows included). */
export async function readKolLog(sinceMs: number, bytes: number): Promise<KolTrade[]> {
  const trades: KolTrade[] = [];
  for (const line of (await tailText(LOG, bytes)).split("\n")) {
    try {
      const t = line ? (JSON.parse(line) as KolTrade) : null;
      if (t?.tx && t.ts >= sinceMs) trades.push(t);
    } catch {
      // torn first line
    }
  }
  return trades;
}

/** After a restart: the last hour from the log, so the first poll neither logs those trades again nor loses their buys. */
async function seed(held: Slot): Promise<void> {
  for (const t of await readKolLog(Date.now() - HISTORY_MS, SEED_BYTES).catch(() => [])) held.trades.set(t.tx, t);
}

/** Each poll only sees the newest page, so keep an hour of trades: a trade already seen is not logged twice. */
async function poll(held: Slot): Promise<void> {
  if (held.at === 0) await seed(held);
  try {
    const fresh = parseKolTrades(await gmgn(["track", "kol", "--chain", "sol", "--limit", "200"], "display"));
    const cutoff = Date.now() - HISTORY_MS;
    // Drop trades past the cutoff first, or they are pruned below and logged again next poll.
    const added = fresh.filter((t) => t.ts >= cutoff && !held.trades.has(t.tx));
    for (const t of added) held.trades.set(t.tx, t);
    for (const [tx, t] of held.trades) if (t.ts < cutoff) held.trades.delete(tx);
    if (added.length > 0) {
      await mkdir("data", { recursive: true });
      await appendFile(LOG, added.map((t) => JSON.stringify(t)).join("\n") + "\n");
    }
  } catch (err) {
    console.error(gmgnError(err, "KOL feed failed"));
  }
  held.at = Date.now();
}

/** One poll of the feed, unless the last is under maxAgeMs old or one is running. */
export async function kolFeed(maxAgeMs: number): Promise<void> {
  const held = slot();
  if (Date.now() - held.at < maxAgeMs) return;
  held.pending ??= poll(held).finally(() => {
    held.pending = undefined;
  });
  await held.pending;
}

const DAY_MS = 24 * 60 * 60_000;

// Wallets to bring in (lib/wallet-finder.ts): 3 days of the log (~36 MB), GMGN's smart-money feed kept as it
// comes, the tape's top wallets, and GMGN P/L for the best 100. Rebuilt at most every 15 min: 3 GMGN calls.
const FIND_MS = 15 * 60_000;
const FIND_LOG_MS = 3 * DAY_MS;
const FIND_LOG_BYTES = 40 * 1024 * 1024;
const SMART_KEEP = 20_000;

type Found = { at: number; rows: Candidate[]; error?: string };

function finder(): { found?: Found; pending?: Promise<Found>; smart: Map<string, KolTrade> } {
  const g = globalThis as typeof globalThis & { __pfbotFinder?: { found?: Found; pending?: Promise<Found>; smart: Map<string, KolTrade> } };
  return (g.__pfbotFinder ??= { smart: new Map() });
}

/** The ranked wallets, at most FIND_MS old (the first call waits for the first build). */
export async function findWallets(x: { seeds: Seed[]; ours: Set<string>; minBuyUsd: number }): Promise<Found> {
  const f = finder();
  if (f.found && Date.now() - f.found.at < FIND_MS) return f.found;
  f.pending ??= buildFound(f, x).finally(() => {
    f.pending = undefined;
  });
  return f.found ?? f.pending;
}

async function buildFound(f: ReturnType<typeof finder>, x: { seeds: Seed[]; ours: Set<string>; minBuyUsd: number }): Promise<Found> {
  let error: string | undefined;
  const fresh = await gmgn(["track", "smartmoney", "--chain", "sol", "--limit", "200"], "display").then(parseKolTrades, (err) => {
    error = `smart money: ${gmgnError(err, "GMGN read failed")}`;
    return [];
  });
  for (const t of fresh) f.smart.set(t.tx + t.mint, t);
  // Oldest out: the map is filled in arrival order.
  for (const k of f.smart.keys()) {
    if (f.smart.size <= SMART_KEEP) break;
    f.smart.delete(k);
  }
  const now = Date.now();
  const log = await readKolLog(now - FIND_LOG_MS, FIND_LOG_BYTES).catch(() => [] as KolTrade[]);
  const trades = [...log.map((t) => ({ ...t, source: "kol" as const })), ...[...f.smart.values()].map((t) => ({ ...t, source: "smart" as const }))];
  const none = { d1: {}, d7: {} };
  const first = rankCandidates({ trades, seeds: x.seeds, profits: none, ours: x.ours, minBuyUsd: x.minBuyUsd, now }).slice(0, 100).map((c) => c.wallet);
  const [d1, d7] = await Promise.all([walletProfits(first, "1d"), walletProfits(first, "7d")]).catch(() => [{}, {}]);
  const rows = rankCandidates({ trades, seeds: x.seeds.filter((s) => first.includes(s.wallet)), profits: { d1, d7 }, ours: x.ours, minBuyUsd: x.minBuyUsd, now })
    .filter((c) => first.includes(c.wallet))
    .slice(0, 50);
  return (f.found = { at: Date.now(), rows, ...(error ? { error } : {}) });
}
