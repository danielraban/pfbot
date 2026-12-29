import { betaTool } from "@anthropic-ai/sdk/helpers/beta/json-schema";
import { readFile } from "node:fs/promises";
import { autoStatus, closedLog, explain, walletTimeStops } from "./auto";
import { settings } from "./env";
import { findWallets } from "./kol-feed";
import { liveExits, replaySkips, replayTimeStops, skipCategory, type PathRow, type SkipRow } from "./replay";
import { solUsdNow } from "./sol-price";

/**
 * The desk agent's tools (lib/agent.ts). Phase 1: read-only - it looks and suggests, nothing it calls changes the bot.
 * Each returns compact JSON text: the agent's context is paid for per token.
 */

const DAY_MS = 24 * 60 * 60_000;

async function jsonl<T>(path: string): Promise<T[]> {
  const text = await readFile(path, "utf8").catch(() => "");
  const out: T[] = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      // a torn last line while the bot writes
    }
  }
  return out;
}

/** Copy skips (data/copy-skips.jsonl) plus copy buys the bot refused (data/auto.jsonl), since `since`. */
export async function copySkips(since: number): Promise<SkipRow[]> {
  const skips = (await jsonl<{ mint: string; at: number; reason: string }>("data/copy-skips.jsonl")).filter((r) => r.at >= since);
  const refused = (await jsonl<{ kind?: string; rule?: string; ok?: boolean; mint: string; at: number; note?: string }>("data/auto.jsonl"))
    .filter((r) => r.kind === "buy" && r.rule === "copy" && r.ok === false && r.at >= since)
    .map((r) => ({ mint: r.mint, at: r.at, reason: r.note ?? "" }));
  return [...skips, ...refused].sort((a, b) => a.at - b.at);
}

const short = (w: string) => `${w.slice(0, 4)}…${w.slice(-4)}`;

export function statusDigest() {
  const s = autoStatus();
  return {
    on: s.on,
    autoBuy: s.autoBuy,
    buySol: s.autoBuySol,
    pnlTodaySol: s.pnl?.today,
    lossTodaySol: s.lossToday,
    maxDailyLossSol: s.maxDailyLossSol,
    maxOpen: s.maxOpen,
    positions: (s.positions ?? []).map((p) => ({ symbol: p.symbol, mint: p.mint, rule: p.rule, pct: p.pct, peakPct: p.peakPct, heldSec: Math.round((Date.now() - p.openedAt) / 1000), copiedFrom: p.copiedFrom ? short(p.copiedFrom) : undefined })),
    lastExits: (s.exits ?? []).slice(0, 8).map((x) => ({ symbol: x.symbol, reason: x.reason, pct: x.pct, pnlSol: x.pnlSol, ok: x.ok })),
    switchesOff: (s.switches ?? []).filter((w) => w.off).map((w) => w.key),
    copy: { minCapUsd: s.copyMinCapUsd, maxCapUsd: s.copyMaxCapUsd, recheckSec: s.copyRecheckSec },
    // The live copy stop and time stops (seconds, 0 = none; walletStops = each wallet's own), as the replay uses them.
    replayExits: liveExits(settings(), walletTimeStops()),
  };
}

export function walletDigest() {
  const now = Date.now();
  return (autoStatus().copy ?? [])
    .filter((c) => !c.disabled)
    .map((c) => {
      const b = c.book;
      return {
        wallet: c.wallet,
        name: c.name ?? c.kol ?? c.x?.name ?? short(c.wallet),
        mode: c.copy === false ? "watch" : "copy",
        timeStopSec: c.timeStopSec,
        runnerPct: c.runnerPct,
        ours: b && b.closed > 0 ? { closed: b.closed, wins: b.wins, netSol: Math.round(b.netSol * 1000) / 1000 } : null,
        paper: b?.paper && b.paper.closed > 0 ? { closed: b.paper.closed, wins: b.paper.wins, avgPct: Math.round((b.paper.sumPct / b.paper.closed) * 10) / 10 } : null,
        gapAvgPct: b && b.gap.n > 0 ? Math.round((b.gap.sumPct / b.gap.n) * 10) / 10 : null,
        trades1h: (c.trades ?? []).filter((t) => t.at >= now - 3_600_000).length,
        lastTradeMinAgo: c.trades?.[0] ? Math.round((now - c.trades[0].at) / 60_000) : null,
      };
    });
}

export const readTools = [
  betaTool({
    name: "status",
    description: "The bot right now: on/off, buy size, today's P/L and loss limit, open positions (with P/L and hold time), the last exits, switches that are off, and the copy exit settings.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: async () => JSON.stringify(statusDigest()),
  }),
  betaTool({
    name: "wallets",
    description:
      "Every watched wallet (copy or watch-only): our real copy results (closed, wins, net SOL), paper copies (what copying would have made at our size, fees off, no stop), average entry gap, per-wallet time stop and runner, and activity (trades in the last hour, minutes since its last trade).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: async () => JSON.stringify(walletDigest()),
  }),
  betaTool({
    name: "skips",
    description: "Copies the bot skipped or refused over the last N hours: counts per rule, and the latest notes with coin and wallet.",
    inputSchema: { type: "object", properties: { hours: { type: "number", description: "How far back, 1-72" } }, required: ["hours"], additionalProperties: false },
    run: async ({ hours }) => {
      const rows = await copySkips(Date.now() - Math.min(72, Math.max(1, hours)) * 3_600_000);
      const counts: Record<string, number> = {};
      for (const r of rows) counts[skipCategory(r.reason)] = (counts[skipCategory(r.reason)] ?? 0) + 1;
      return JSON.stringify({ total: rows.length, byRule: counts, latest: rows.slice(-25).map((r) => ({ mint: r.mint, minAgo: Math.round((Date.now() - r.at) / 60_000), note: r.reason.slice(0, 160) })) });
    },
  }),
  betaTool({
    name: "closed",
    description: "The latest closed positions: coin, rule, exit reason, P/L % and SOL, hold time.",
    inputSchema: { type: "object", properties: { limit: { type: "number", description: "How many, 1-50" } }, required: ["limit"], additionalProperties: false },
    run: async ({ limit }) => JSON.stringify((await closedLog()).slice(0, Math.min(50, Math.max(1, limit)))),
  }),
  betaTool({
    name: "why",
    description: "Why the bot did or did not buy one coin (its mint address): every rule's verdict and skip reasons.",
    inputSchema: { type: "object", properties: { mint: { type: "string" } }, required: ["mint"], additionalProperties: false },
    run: async ({ mint }) => JSON.stringify(await explain(mint)).slice(0, 6_000),
  }),
  betaTool({
    name: "candidates",
    description: "Wallets not on our list worth watching: ranked from 3 days of KOL trades and GMGN smart money, with GMGN 7d/24h P/L, win rate, first-buyer and pile-on rates.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: async () => {
      const ours = new Set(Object.keys(JSON.parse(await readFile("data/wallets.json", "utf8").catch(() => "{}")) as Record<string, unknown>));
      const found = await findWallets({ seeds: [], ours, minBuyUsd: settings().copyMinWalletSol * (solUsdNow() || 0) });
      return JSON.stringify({ error: found.error, rows: found.rows.slice(0, 15).map(({ parts: _p, d1, d7, ...c }) => ({ ...c, d1Usd: d1?.realizedUsd ?? null, d7Usd: d7?.realizedUsd ?? null })) });
    },
  }),
  betaTool({
    name: "replay",
    description:
      "Replays with the live copy stop loss and time stops (each wallet's own time stop, else COPY_TIME_STOP_SEC, under COPY_TIME_STOP_MAX_CAP_USD; COPY_BIG_CAP_MAX_SEC at or over it, but only for a wallet that has a time stop; none = held to the end) and ~3% costs. Not modelled: trail, take profit (away mode too), holds, stop grace, so read it as rough. kind 'skips': what each skip rule would have made had we bought (and price-gap refusals by how far past the wallet). kind 'timestops': our bought copies under and over the live cap limit, sold at 30/60/120/300/600 s (wallets set to no time stop left out).",
    inputSchema: {
      type: "object",
      properties: { kind: { type: "string", enum: ["skips", "timestops"] }, days: { type: "number", description: "How far back, 1-30" } },
      required: ["kind", "days"],
      additionalProperties: false,
    },
    run: async ({ kind, days }) => {
      const since = Date.now() - Math.min(30, Math.max(1, days)) * DAY_MS;
      const paths = await jsonl<PathRow>("data/paths.jsonl");
      // The live copy exits, not the defaults the replay was first written with (copy stop 20% here, not 35%).
      const s = settings();
      const exits = liveExits(s, walletTimeStops());
      if (kind === "timestops") return JSON.stringify(replayTimeStops(paths, exits, since));
      return JSON.stringify(replaySkips(paths, await copySkips(since - 3_600_000), exits, since));
    },
  }),
];
