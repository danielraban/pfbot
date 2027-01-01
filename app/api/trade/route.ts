import { bags, buy, entries, prefetch, sell, sellRest, solBalance, solBalanceAt, supplies, walletCheck, withConfirmedImpact } from "@/lib/trade";
import { keptTrades, PULSE_MS } from "@/lib/chart-data";
import { mintIn } from "@/lib/format";
import { FORBIDDEN, foreign, isAddress, offHost } from "@/lib/same-site";
import { autoStatus, walletTimeStops, bookManualSell, holdCopy, setCopyMaxAgeMin, setCopyRecheckSec, setWalletTimeStop, setWalletTrail, setWalletRunner, setWalletMinBuy, setWalletGap, setWalletMinAge, setWalletAutoCopy, autoCopyAllWatched, markHandTraded, ownDeskBuy, stopHeld, bookRestSell, buyBlocked, explain, closedLog, todayLog, resumeCopyWallet, resync, setAllWalletModes, setWallet, startAuto, walletModeVersion } from "@/lib/auto";
import { appendFile, readFile, stat } from "node:fs/promises";
import { callerStats } from "@/lib/callout-feed";
import { gmgn, gmgnError } from "@/lib/gmgn";
import { parseWalletStats, type WalletScore } from "@/lib/wallet-score";
import { topWallets } from "@/lib/tape";
import { findWallets } from "@/lib/kol-feed";
import { settings, switchDefaultOn } from "@/lib/env";
import { exitSlippage } from "@/lib/auto-pure";
import { solUsd } from "@/lib/sol-price";
import { walletProfits } from "@/lib/wallet-profits";
import { setSenderRegion, setSwitch } from "@/lib/switches";
import { regionSenderUrl, SENDER_REGIONS, senderPingUrl, senderUp } from "@/lib/sender-url";
import { coinStory, jsonl, liveScore, liveSuggest, missedCopies, paperResults, skipRows, suggest, walletResults, type LogRow, type PaperRow, type Skip } from "@/lib/copy-review";
import { liveExits, type PathRow } from "@/lib/replay";
import { buyChecked, startWalletCheck, walletCheckStatus } from "@/lib/auto-copy";
import { engine } from "@/lib/auto-engine";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// One GMGN call per wallet per 10 minutes; clicks while it runs share it.
// A GMGN failure is not kept: the next click asks again.
const SCORE_TTL_MS = 10 * 60_000;
type Scored = { ok: true; score: WalletScore; at?: number } | { ok: false; error: string };
const scores = new Map<string, { at: number; result: Promise<Scored> }>();

// Each GMGN 7-day score, so the Wallets table shows it after a reload or restart without paying again.
const SCORES_FILE = "data/wallet-scores.jsonl";

function scoreWallet(wallet: string): Promise<Scored> {
  const hit = scores.get(wallet);
  if (hit && Date.now() - hit.at < SCORE_TTL_MS) return hit.result;
  const result: Promise<Scored> = gmgn(["portfolio", "stats", "--chain", "sol", "--wallet", wallet, "--period", "7d"], "display").then(
    (raw) => {
      const score = parseWalletStats(wallet, raw);
      if (!score) return { ok: false as const, error: "GMGN returned no stats for this wallet" };
      const at = Date.now();
      void appendFile(SCORES_FILE, JSON.stringify({ ts: at, wallet, score }) + "\n").catch(() => undefined);
      return { ok: true as const, score, at };
    },
    (err) => ({ ok: false as const, error: gmgnError(err, "GMGN wallet stats failed") }),
  );
  scores.set(wallet, { at: Date.now(), result });
  void result.then((r) => {
    if (!r.ok && scores.get(wallet)?.result === result) scores.delete(wallet);
  });
  if (scores.size > 500) scores.delete(scores.keys().next().value!);
  return result;
}

let savedCache: { key: string; out: Record<string, Scored> } | null = null;

async function savedScores(): Promise<Record<string, Scored>> {
  const [a, b] = await Promise.all([stat("data/jev.jsonl").catch(() => null), stat(SCORES_FILE).catch(() => null)]);
  const key = `${a?.size}:${a?.mtimeMs}:${b?.size}:${b?.mtimeMs}`;
  if (savedCache?.key === key) return savedCache.out;
  const out: Record<string, Scored> = {};
  const old = await readFile("data/jev.jsonl", "utf8").catch(() => "");
  for (const line of old.split("\n")) {
    if (!line.includes('"kind":"wallet"') || !line.includes('"answers"')) continue;
    try {
      const row = JSON.parse(line) as { ts: number; wallet: string; state: { gmgn_7d?: Record<string, unknown>; warnings?: string[] } };
      const g = row.state?.gmgn_7d;
      if (!g || typeof row.wallet !== "string") continue;
      const n = (v: unknown) => (typeof v === "number" ? v : 0);
      const score: WalletScore = {
        wallet: row.wallet,
        realizedUsd: n(g.realized_usd),
        roi: n(g.roi),
        winrate: n(g.winrate),
        buys: n(g.buys),
        sells: n(g.sells),
        coins: n(g.coins),
        avgHoldSec: typeof g.avg_hold_sec === "number" ? g.avg_hold_sec : null,
        avgBuyUsd: typeof g.avg_buy_usd === "number" ? g.avg_buy_usd : null,
        name: null,
        tags: Array.isArray(g.tags) ? (g.tags as string[]) : [],
        warnings: Array.isArray(row.state.warnings) ? row.state.warnings : [],
      };
      out[row.wallet] = { ok: true, score, at: row.ts }; // later lines overwrite: newest wins
    } catch {
      // a torn line
    }
  }
  const text = await readFile(SCORES_FILE, "utf8").catch(() => "");
  for (const line of text.split("\n")) {
    if (!line) continue;
    try {
      const row = JSON.parse(line) as { ts: number; wallet: string; score: WalletScore };
      if (typeof row.wallet === "string" && row.score) out[row.wallet] = { ok: true, score: row.score, at: row.ts };
    } catch {
      // a torn line
    }
  }
  savedCache = { key, out };
  return out;
}

/**
 * A desk buy or sell that failed (refused, no route, failed on chain): to data/desk-errors.jsonl and the server log,
 * after the answer is sent (nothing waits on it). The page shows the note once; this keeps it.
 */
// The last desk sells that failed, for the desk's alert banner.
const SELL_ERRORS = 50;
const sellErrors: { at: number; mint: string; error: string }[] = [];

function logDeskError(side: "buy" | "sell", mint: string, result: { ok: boolean; sent?: boolean; error?: string; note?: string; venue?: string; signature?: string; pending?: boolean }, extra: Record<string, unknown>): void {
  if (result.ok && !result.pending) return;
  const row = { at: Date.now(), side, mint, ok: result.ok, sent: result.sent ?? false, pending: result.pending ?? false, venue: result.venue ?? null, error: result.error ?? result.note ?? null, signature: result.signature ?? null, ...extra };
  if (side === "sell" && !result.ok) {
    sellErrors.unshift({ at: row.at, mint, error: row.error ?? "failed" });
    sellErrors.length = Math.min(sellErrors.length, SELL_ERRORS);
  }
  console.error(`desk ${side} ${result.ok ? "pending" : "failed"} ${mint}: ${row.error}`);
  void appendFile("data/desk-errors.jsonl", `${JSON.stringify(row)}\n`).catch(() => undefined);
}

// A route, not server actions: server actions from one tab run one at a time, so a Sell queued behind a prefetch.

// The Copy review's heavy part (3 days of price paths, 19 MB) is rebuilt at most every 2 min; the live board (the buy log
// only, ~3 MB) every 20 s. Both parse on the trading process, so the heavy part stays rare (no trade-path latency).
let reviewCache: { at: number; body: Promise<Record<string, unknown>> } | null = null;
let liveCache: { at: number; body: Promise<Record<string, unknown>> } | null = null;
/** A wallet changed mode: both parts rebuild on the next ask, so a clicked suggestion shows at once. */
function dropReviewCache() {
  reviewCache = null;
  liveCache = null;
}

let modeSeen = 0;
function cached(slot: "review" | "live", ms: number, build: () => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> {
  // The auto recheck switched a wallet (no walletSet call): rebuild, so the review shows its new mode.
  if (walletModeVersion() !== modeSeen) {
    modeSeen = walletModeVersion();
    dropReviewCache();
  }
  const c = slot === "review" ? reviewCache : liveCache;
  if (c && Date.now() - c.at < ms) return c.body;
  const body = build();
  const next = { at: Date.now(), body };
  if (slot === "review") reviewCache = next;
  else liveCache = next;
  body.catch(() => {
    if (slot === "review" && reviewCache?.body === body) reviewCache = null;
    if (slot === "live" && liveCache?.body === body) liveCache = null;
  });
  return body;
}

/** Each watched wallet's base row: mode, name, real results. One place, for the live board and the 7-day table. */
function walletBase(log: LogRow[], now: number) {
  const st = autoStatus();
  const real = walletResults(log, now);
  return {
    st,
    rows: (st.copy ?? [])
      .filter((c) => !c.disabled)
      .map((c) => ({ c, wallet: c.wallet, name: c.name ?? c.kol ?? c.x?.name ?? null, mode: c.copy === false ? ("watch" as const) : ("copy" as const), real: real.get(c.wallet) })),
  };
}

/** Copy review (lib/copy-review.ts): the live board, each watched wallet's real results and suggested mode, and the
 * skipped copies that would have made money in the last 3 days, with why and how to get them. */
async function copyReview(): Promise<unknown> {
  const [live, review] = await Promise.all([cached("live", 20_000, liveBoard), cached("review", 120_000, reviewPart)]);
  return { ...review, ...live };
}

/** Wallets active in the last hour (trades the engine saw, or log rows: those survive a restart), by the last 24 h of
 * real copies plus paper copies at our size counted at half (paper exits at the wallet's sell, with no stop: reads high). */
async function liveBoard(): Promise<Record<string, unknown>> {
  const now = Date.now();
  const log = await jsonl<LogRow & PaperRow & { wallet?: string }>("data/auto.jsonl");
  const skips = await jsonl<Skip>("data/copy-skips.jsonl");
  const { st, rows } = walletBase(log, now);
  const hour = now - 3_600_000;
  // Activity from the log too: the engine keeps only each wallet's last 20 trades, and none after a restart.
  const seen = new Map<string, { n: number; last: number }>();
  const note = (w: string | undefined, at: number) => {
    if (!w || at < hour) return;
    const t = seen.get(w) ?? { n: 0, last: 0 };
    t.n++;
    t.last = Math.max(t.last, at);
    seen.set(w, t);
  };
  for (const r of log) note(r.kind === "paperCopy" ? r.wallet : r.kind === "buy" ? r.copiedFrom : undefined, r.at);
  for (const s of skips) note(s.wallet, s.at);
  const paper = paperResults(log, now);
  const buySol = Number(st.autoBuySol) || 0.5;
  const live = rows
    .map((w) => {
      const mem = (w.c.trades ?? []).filter((t) => t.at >= hour);
      const fromLog = seen.get(w.wallet);
      const last = Math.max(mem[0]?.at ?? 0, fromLog?.last ?? 0);
      const r = w.real?.d1 ?? null;
      const p = paper.get(w.wallet) ?? null;
      return { wallet: w.wallet, name: w.name, mode: w.mode, last, trades1h: Math.max(mem.length, fromLog?.n ?? 0), real: r, paper: p, score: Math.round(liveScore(r, p, buySol) * 1000) / 1000, suggestion: liveSuggest(w.mode, r, p) };
    })
    .filter((w) => w.last >= hour)
    .map(({ last, ...w }) => ({ ...w, lastMinAgo: Math.round((now - last) / 60_000) }))
    .sort((a, b) => b.score - a.score);
  return { liveAt: now, live };
}

async function reviewPart(): Promise<Record<string, unknown>> {
  const now = Date.now();
  const [log, skips, paths] = await Promise.all([jsonl<LogRow>("data/auto.jsonl"), jsonl<Skip>("data/copy-skips.jsonl"), jsonl<PathRow>("data/paths.jsonl")]);
  const s = settings();
  const { st, rows } = walletBase(log, now);
  const wallets = rows
    .map((w) => {
      const p = w.c.book?.paper;
      const paper = p && p.closed > 0 ? { closed: p.closed, wins: p.wins, avgPct: p.sumPct / p.closed } : null;
      return { wallet: w.wallet, name: w.name, mode: w.mode, d1: w.real?.d1 ?? null, d3: w.real?.d3 ?? null, d7: w.real?.d7 ?? null, paper, suggestion: suggest(w.mode, w.real, paper) };
    })
    .sort((a, b) => (b.d7?.netSol ?? -99) - (a.d7?.netSol ?? -99));
  const since = now - 3 * 86_400_000;
  const exits = liveExits(s, walletTimeStops());
  const gates = reviewGates(st);
  const missed = missedCopies(paths.filter((p) => p.at >= since), skipRows(skips, log, since - 3_600_000), exits, gates);
  const name = new Map(wallets.map((w) => [w.wallet, w.name]));
  return { at: now, wallets, winners: missed.winners.map((m) => ({ ...m, walletName: m.wallet ? (name.get(m.wallet) ?? null) : null })), rules: missed.rules, badPaths: missed.badPaths, exits };
}

/** The copy gates now, for the review's and the coin lookup's "what would have bought it". */
function reviewGates(st: ReturnType<typeof autoStatus>) {
  const s = settings();
  return { maxGapPct: s.copyMaxGapPct, minCapUsd: s.copyMinCapUsd, maxCapUsd: s.copyMaxCapUsd, minWalletSol: s.copyMinWalletSol, reentryMin: s.copyReentryMin, maxLateMs: s.copyMaxLateMs, recheckSec: st.copyRecheckSec ?? 0, buySol: Number(st.autoBuySol) || 0.5, maxAgeMin: st.copyMaxAgeMin ?? s.copyMaxAgeMin, nameWaveMax: s.copyNameWaveMax, nameWaveMin: s.copyNameWaveMin };
}

/** The rows of a jsonl file that mention `mint`: filtered as text first, so a 30 MB paths file is not all parsed. */
async function rowsWith<T>(path: string, mint: string): Promise<T[]> {
  const text = await readFile(path, "utf8").catch(() => "");
  const out: T[] = [];
  for (const line of text.split("\n")) {
    if (!line.includes(mint)) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      // a torn last line while the bot writes
    }
  }
  return out;
}

/** Why a coin was or was not bought (the desk's lookup): every log row about it explained, wallets named. */
async function coinWhy(input: string) {
  const mint = mintIn(input);
  if (!mint) return { ok: false, error: "paste a coin address or a pump.fun link" };
  const [log, skips, paths] = await Promise.all([rowsWith<LogRow & PaperRow & { wallet?: string }>("data/auto.jsonl", mint), rowsWith<Skip>("data/copy-skips.jsonl", mint), rowsWith<PathRow>("data/paths.jsonl", mint)]);
  const st = autoStatus();
  const story = coinStory(mint, log, skips, paths, liveExits(settings(), walletTimeStops()), reviewGates(st));
  const names = new Map((st.copy ?? []).map((c) => [c.wallet, c.name ?? c.kol ?? c.x?.name ?? null]));
  const label = (w?: string) => (w ? (names.get(w) ?? `${w.slice(0, 4)}…${w.slice(-4)}`) : undefined);
  return { ok: true, ...story, events: story.events.map((e) => ({ ...e, walletName: label(e.wallet) })), afterWallet: label(story.after?.wallet) };
}

/** Wallets to bring in (lib/wallet-finder.ts): not on data/wallets.json, dropped ones included. */
async function candidates() {
  const ours = new Set(Object.keys(JSON.parse(await readFile("data/wallets.json", "utf8").catch(() => "{}")) as Record<string, unknown>));
  const seeds = topWallets({ limit: 50 }).leaders.map((l) => ({ wallet: l.wallet, who: l.wallet.slice(0, 6), source: "tape" as const, closed: l.closed, winRate: l.closed ? l.wins / l.closed : 0, medianHoldSec: l.medianHoldSec, bot: l.bot }));
  const minBuyUsd = settings().copyMinWalletSol * ((await solUsd().catch(() => 0)) || 0);
  return findWallets({ seeds, ours, minBuyUsd });
}

export async function GET(req: Request) {
  if (offHost(req)) return FORBIDDEN();
  startAuto();
  return Response.json(await walletCheck());
}

export async function POST(req: Request) {
  if (foreign(req)) return FORBIDDEN();
  startAuto();
  const body = (await req.json().catch(() => ({}))) as { action?: string; mint?: string; sol?: string; fraction?: unknown; maxImpactPct?: unknown; sec?: unknown; tpPct?: unknown; slPct?: unknown; stop?: unknown; symbol?: unknown };
  // null, not []: a failed read (a 429) must not look like an empty wallet.
  if (body.action === "bags") return Response.json(await bags().catch(() => null));
  if (body.action === "auto") {
    const st = autoStatus();
    // This goes out every 3 s: only what the desk shows of each wallet's trades.
    return Response.json({ ...st, sellErrors, copy: st.copy.map((c) => ({ ...c, trades: keptTrades(c.trades, Date.now(), PULSE_MS, 100) })) });
  }
  if (body.action === "log") return Response.json(await todayLog());
  if (body.action === "closed") return Response.json(await closedLog());
  if (body.action === "leaders") return Response.json(topWallets());
  if (body.action === "candidates") return Response.json(await candidates());
  if (body.action === "copyReview") return Response.json(await copyReview());
  if (body.action === "coinWhy") return Response.json(await coinWhy(String(body.mint ?? "")));
  if (body.action === "walletScores") return Response.json(await savedScores());
  if (body.action === "checkWallets" || body.action === "checkBuy") {
    const e = engine();
    if (!e) return Response.json({ ok: false, error: "auto mode is off (AUTO_EXIT=1 needed)" });
    // checkWallets: start: true starts a run (a fresh one is kept); else only how the last run stands.
    if (body.action === "checkWallets") {
      if ((body as { start?: unknown }).start === true) startWalletCheck(e);
      return Response.json({ ok: true, check: walletCheckStatus(e) });
    }
    const b = body as { wallet?: unknown; mint?: unknown };
    const wallet = String(b.wallet ?? "");
    const coin = String(b.mint ?? "");
    if (!isAddress(wallet) || !isAddress(coin)) return Response.json({ ok: false, error: "bad wallet or coin address" }, { status: 400 });
    if (!settings().live) return Response.json({ ok: false, error: "quote only (PUMP_LIVE off): nothing bought" });
    const r = await buyChecked(e, wallet, coin);
    if (r.ok) resync();
    return Response.json(r.ok ? { ok: true, note: r.note } : { ok: false, error: r.note });
  }
  // The Wallets "Calls" column: each listed wallet's GMGN call-out record.
  if (body.action === "callers") return Response.json(callerStats(autoStatus().copy.filter((c) => !c.disabled).map((c) => c.wallet)));
  if (body.action === "walletProfits") {
    // Every watched wallet, 1 day and 7 days: two GMGN calls per 100 wallets, at most every 5 min.
    const wallets = autoStatus().copy.filter((c) => !c.disabled).map((c) => c.wallet);
    const [d1, d7] = await Promise.all([walletProfits(wallets, "1d"), walletProfits(wallets, "7d")]);
    return Response.json({ "1d": d1, "7d": d7 });
  }
  if (body.action === "walletSet") {
    const b = body as { wallet?: unknown; copy?: unknown; remove?: unknown; kol?: unknown; disabled?: unknown };
    // kol: a name from Wallets to try. Shown as the wallet's name, at most 40 characters.
    const kol = typeof b.kol === "string" && b.kol.trim() ? b.kol.trim().slice(0, 40) : undefined;
    const want = { copy: typeof b.copy === "boolean" ? b.copy : undefined, remove: b.remove === true, kol, disabled: typeof b.disabled === "boolean" ? b.disabled : undefined };
    const why = setWallet(String(b.wallet ?? ""), want);
    if (!why) dropReviewCache();
    return Response.json(why ? { ok: false, error: why } : { ok: true });
  }
  if (body.action === "walletsAll") {
    const to = (body as { to?: unknown }).to;
    if (to !== "watching" && to !== "disabled") return Response.json({ ok: false, error: "to must be watching or disabled" }, { status: 400 });
    const r = await setAllWalletModes(to);
    if (typeof r === "string") return Response.json({ ok: false, error: r });
    if (r.changed > 0) dropReviewCache();
    return Response.json({ ok: true, ...r });
  }
  if (body.action === "switch") {
    const b = body as { key?: unknown; on?: unknown };
    if (typeof b.on !== "boolean") return Response.json({ ok: false, error: "on must be true or false" }, { status: 400 });
    const why = await setSwitch(String(b.key ?? ""), b.on, switchDefaultOn(String(b.key ?? "")));
    return Response.json(why ? { ok: false, error: why } : { ok: true });
  }
  if (body.action === "senderRegion") {
    const region = (body as { region?: unknown }).region ?? null;
    if (region !== null && !settings().heliusKey) return Response.json({ ok: false, error: "needs HELIUS_API_KEY in .env" });
    const why = await setSenderRegion(region);
    return Response.json(why ? { ok: false, error: why } : { ok: true });
  }
  if (body.action === "senderPing") {
    // Bare origin (no key, no credits), 4 per endpoint one after another, all at once.
    const once = async (url: string) => {
      const t0 = performance.now();
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(2_000), cache: "no-store" });
        await r.arrayBuffer();
        return senderUp(r) ? performance.now() - t0 : null;
      } catch {
        return null;
      }
    };
    const ms = await Promise.all(
      SENDER_REGIONS.map(async (region) => {
        const url = senderPingUrl(regionSenderUrl(region));
        const xs: number[] = [];
        for (let i = 0; i < 4; i++) {
          const x = await once(url);
          if (x != null && i > 0) xs.push(x);
        }
        xs.sort((a, b) => a - b);
        return [region, xs.length ? Math.round(xs[Math.floor(xs.length / 2)]!) : null] as const;
      }),
    );
    return Response.json({ ok: true, ms: Object.fromEntries(ms) });
  }
  if (body.action === "walletRunner") {
    const b = body as { wallet?: unknown; pct?: unknown };
    const pct = b.pct === null || b.pct === "" ? null : Number(b.pct);
    if (pct != null && !Number.isFinite(pct)) return Response.json({ ok: false, error: "runner must be a number" }, { status: 400 });
    const why = await setWalletRunner(String(b.wallet ?? ""), pct);
    return Response.json(why ? { ok: false, error: why } : { ok: true });
  }
  if (body.action === "walletMinBuy" || body.action === "walletGap" || body.action === "walletMinAge") {
    const b = body as { wallet?: unknown; value?: unknown };
    const value = b.value === null || b.value === "" ? null : Number(b.value);
    if (value != null && !Number.isFinite(value)) return Response.json({ ok: false, error: "must be a number" }, { status: 400 });
    const why = await (body.action === "walletGap" ? setWalletGap : body.action === "walletMinAge" ? setWalletMinAge : setWalletMinBuy)(String(b.wallet ?? ""), value);
    return Response.json(why ? { ok: false, error: why } : { ok: true });
  }
  if (body.action === "walletAutoCopy") {
    const b = body as { wallet?: unknown; on?: unknown };
    const why = await setWalletAutoCopy(String(b.wallet ?? ""), b.on === true);
    if (why?.startsWith("in use now")) return Response.json({ ok: true, warning: why });
    return Response.json(why ? { ok: false, error: why } : { ok: true });
  }
  if (body.action === "autoCopyWatched") {
    const r = await autoCopyAllWatched();
    return Response.json(typeof r === "string" ? { ok: false, error: r } : { ok: true, ...r });
  }
  if (body.action === "copyRecheck") {
    // Seconds after an under-cap copy skip to look once more: 0 (off) or 5-60.
    const why = await setCopyRecheckSec((body as { sec?: unknown }).sec);
    return Response.json(why ? { ok: false, error: why } : { ok: true });
  }
  if (body.action === "copyMaxAge") {
    // Oldest coin a copy buys, minutes: 0 (any age) to a day.
    const why = await setCopyMaxAgeMin((body as { min?: unknown }).min);
    return Response.json(why ? { ok: false, error: why } : { ok: true });
  }
  if (body.action === "walletTrail") {
    const b = body as { wallet?: unknown; startPct?: unknown; givebackPct?: unknown };
    // startPct null = back to COPY_TRAIL; 0 = no trail for this wallet; else a giveback % too.
    const start = b.startPct === null || b.startPct === "" ? null : Number(b.startPct);
    const give = b.givebackPct === null || b.givebackPct === "" || b.givebackPct === undefined ? null : Number(b.givebackPct);
    if ((start != null && !Number.isFinite(start)) || (give != null && !Number.isFinite(give))) return Response.json({ ok: false, error: "trail must be numbers" }, { status: 400 });
    const why = await setWalletTrail(String(b.wallet ?? ""), start, give);
    return Response.json(why ? { ok: false, error: why } : { ok: true });
  }
  if (body.action === "stopHeld") {
    const mint = String(body.mint ?? "");
    if (!isAddress(mint)) return Response.json({ ok: false, error: "bad mint" }, { status: 400 });
    const why = await stopHeld(mint);
    return Response.json(why ? { ok: false, error: why } : { ok: true });
  }
  if (body.action === "holdCopy") {
    const why = holdCopy(String(body.mint ?? ""));
    return Response.json(why ? { ok: false, error: why } : { ok: true });
  }
  if (body.action === "walletTimeStop") {
    const b = body as { wallet?: unknown; sec?: unknown };
    // A number of seconds (0 = off), or null to go back to COPY_WALLET_TIME_STOP.
    const sec = b.sec === null || b.sec === "" ? null : Number(b.sec);
    if (sec != null && !Number.isFinite(sec)) return Response.json({ ok: false, error: "seconds must be a number" }, { status: 400 });
    const why = await setWalletTimeStop(String(b.wallet ?? ""), sec);
    return Response.json(why ? { ok: false, error: why } : { ok: true });
  }
  if (body.action === "copyResume" || body.action === "walletScore") {
    const wallet = String((body as { wallet?: unknown }).wallet ?? "").trim();
    if (!isAddress(wallet)) return Response.json({ ok: false, error: "bad wallet address" }, { status: 400 });
    if (body.action === "walletScore") return Response.json(await scoreWallet(wallet));
    resumeCopyWallet(wallet);
    return Response.json({ ok: true });
  }
  if (body.action === "balance") return Response.json(await solBalanceAt().catch(() => ({ sol: null, slot: null })));
  if (body.action === "entries") return Response.json(await entries().catch(() => ({})));
  if (body.action === "supplies") {
    const { mints } = body as { mints?: unknown };
    const list = Array.isArray(mints) ? mints.filter((m): m is string => typeof m === "string" && isAddress(m)).slice(0, 50) : [];
    // null: the read failed, the page asks again.
    return Response.json(await supplies(list).catch(() => null));
  }
  const mint = body.mint ?? "";
  if (!isAddress(mint)) return Response.json({ ok: false, error: "bad mint" }, { status: 400 });
  if (body.action === "why") return Response.json(await explain(mint));
  const sol = String(body.sol ?? "");
  if (body.action === "prefetch") return Response.json(await prefetch(mint, sol));
  if (body.action === "buy") {
    const blocked = buyBlocked(mint);
    if (blocked) return Response.json({ ok: false, live: true, sent: false, error: blocked });
    // stop: the bot owns this buy and sells it at HAND_STOP_LOSS_PCT down.
    const symbol = typeof body.symbol === "string" && body.symbol.trim() ? body.symbol.trim().slice(0, 32) : mint.slice(0, 6);
    // ownDeskBuy marks the hand trade itself.
    const result = body.stop === true ? await ownDeskBuy(mint, symbol, sol, () => buy(mint, sol)) : await buy(mint, sol);
    // A desk buy is a hand trade: copies leave the coin alone for a day.
    if (result.sent && body.stop !== true) markHandTraded(mint);
    if (result.sent) resync();
    logDeskError("buy", mint, result, { sol });
    return Response.json(result);
  }
  if (body.action === "sell") {
    // Share of the wallet's balance to sell: (0, 1], anything else sells it all.
    const f = Number(body.fraction);
    const fraction = f > 0 && f < 1 ? f : 1;
    // maxImpactPct: the user confirmed this sale at a quoted Jupiter impact ("Sell anyway"), held to 10% in trade.ts.
    const allow = Number(body.maxImpactPct);
    const confirmed = <T,>(run: () => Promise<T>) => (allow > 0 ? withConfirmedImpact(allow, run) : run());
    // Sell slippage (EXIT_SLIPPAGE_BPS), not the buy's: getting out matters more. A sell that slipped on chain sold
    // nothing; it goes once more wider, as a losing auto exit does. Only after a failure: a sell that lands waits on nothing.
    const slip = settings().exitSlippageBps;
    let result = await confirmed(() => sell(mint, slip, fraction));
    if (result.sent && !result.ok && result.slippage === true) {
      logDeskError("sell", mint, result, { fraction, retried: true });
      result = await confirmed(() => sell(mint, exitSlippage(slip, 1), fraction));
    }
    const left = bookManualSell(mint, result, fraction);
    // Sell all: tokens an add landed just before it (missed by its balance read) go after the answer, booked too.
    if (fraction >= 1 && result.ok && result.sent && !result.pending && result.signature) {
      // A confirmed sale's leftover goes at the impact the user confirmed, not refused at the base limit.
      void confirmed(() => sellRest(mint, result.signature!))
        .then((rest) => rest && left && bookRestSell(left, rest))
        .catch(() => undefined);
    }
    logDeskError("sell", mint, result, { fraction });
    return Response.json(result);
  }
  return Response.json({ ok: false, error: "unknown action" }, { status: 400 });
}
