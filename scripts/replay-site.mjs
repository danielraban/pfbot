#!/usr/bin/env node
// Does a coin's website ending (lib/coin-site.ts: real .com/.io/..., cheap .fun/.lol/..., none) sort past paper copies?
// Joins data/auto.jsonl paperCopy results to each coin's own launch metadata, dead coins included, and prints each
// group's average, win rate and n, in all and in each half by time. One Helius getAssetBatch per 1,000 coins (about 6
// in all); the metadata files are free reads. Results are kept in data/coin-sites.json, so a rerun reads only what is
// missing. About a third sit on an IPFS gateway that gives one file every 2 s or so: the first full run takes about an
// hour. Ctrl-C keeps what was read; rerun to go on.
//
//   node --experimental-strip-types --env-file=.env scripts/replay-site.mjs
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { onSharedIpfs, readSite, siteOf } from "../lib/coin-site.ts";

const FILE = "data/coin-sites.json";
const key = process.env.HELIUS_API_KEY?.trim();
if (!key) {
  console.error("HELIUS_API_KEY is not set");
  process.exit(1);
}

const copies = [];
for (const line of readFileSync("data/auto.jsonl", "utf8").split("\n")) {
  let r;
  try {
    r = JSON.parse(line);
  } catch {
    continue;
  }
  // Clipped as in replay-feed-signal.py: one 50x runner must not carry a group.
  if (r.kind === "paperCopy" && r.pct != null && r.holdSec != null) copies.push({ in: r.at - r.holdSec * 1000, mint: r.mint, p: Math.max(-100, Math.min(300, r.pct)) });
}
copies.sort((a, b) => a.in - b.in);

/** mint -> { uri, site }: uri null = no metadata link; site absent = not read yet, null = no own website. */
const known = existsSync(FILE) ? JSON.parse(readFileSync(FILE, "utf8")) : {};
const save = () => writeFileSync(FILE, JSON.stringify(known));
const mints = [...new Set(copies.map((c) => c.mint))];

const noUri = mints.filter((m) => !known[m]);
for (let i = 0; i < noUri.length; i += 1000) {
  const ids = noUri.slice(i, i + 1000);
  const res = await fetch(`https://mainnet.helius-rpc.com/?api-key=${encodeURIComponent(key)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAssetBatch", params: { ids } }),
    signal: AbortSignal.timeout(60_000),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !Array.isArray(body?.result)) {
    console.error(`Helius HTTP ${res.status}: ${body?.error?.message ?? "no result"}`);
    break;
  }
  for (const a of body.result) if (a?.id) known[a.id] = { uri: a.content?.json_uri || null };
  save();
}

process.on("SIGINT", () => {
  save();
  process.exit(130);
});
const todo = mints.filter((m) => known[m]?.uri && known[m].site === undefined);
const ipfs = todo.filter((m) => onSharedIpfs(known[m].uri));
const web = todo.filter((m) => !onSharedIpfs(known[m].uri));
console.log(`${mints.length} coins, ${todo.length} metadata files to read (${ipfs.length} on the slow IPFS gateway)`);
let done = 0;
await Promise.all(
  [ipfs, ipfs, web, web, web, web, web, web].map(async (list) => {
    for (let mint; (mint = list.pop()); ) {
      try {
        known[mint].site = await readSite(known[mint].uri);
      } catch {
        // Unread: counted below, tried again on the next run.
      }
      if (++done % 250 === 0) {
        save();
        console.log(`  ${done} read`);
      }
    }
  }),
);
save();

const groupOf = (mint) => {
  const k = known[mint];
  if (!k || (k.uri && k.site === undefined)) return "unread";
  // Sorted by today's rules, not those of the run that read it.
  return (k.site && siteOf(k.site.host)?.kind) || "none";
};
const mid = copies[Math.floor(copies.length / 2)]?.in ?? 0;
for (const [name, keep] of [["all", () => true], ["half 1", (c) => c.in < mid], ["half 2", (c) => c.in >= mid]]) {
  console.log(name);
  for (const g of ["real", "cheap", "none", "unread"]) {
    const ps = copies.filter((c) => keep(c) && groupOf(c.mint) === g);
    if (!ps.length) continue;
    const mean = ps.reduce((a, c) => a + c.p, 0) / ps.length;
    console.log(`  ${g.padEnd(6)} n=${String(ps.length).padStart(5)} coins=${String(new Set(ps.map((c) => c.mint)).size).padStart(5)} mean=${mean.toFixed(1).padStart(6)}% won=${Math.round((ps.filter((c) => c.p > 0).length / ps.length) * 100)}%`);
  }
}
console.log("A point in rowSignal needs real above both cheap and none in both halves, 100+ copies each.");
