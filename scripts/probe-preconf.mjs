#!/usr/bin/env node
// Do Helius preconfirmations (preconfSubscribe, Gatekeeper only) show a copied wallet's trade sooner than the
// transactionSubscribe stream the copies use today? Opens both for the same wallets and logs, per signature, which
// came first and by how many ms. Trades nothing. Prints counts and timings only, never the key.
//
//   node --env-file=.env scripts/probe-preconf.mjs [minutes=30] [--all]
//
// Default wallets: copy: true in data/wallets.json. --all: every watched wallet (more samples, more credits).
// Credits (docs 2026-12-07): each slot with a match bills max(300, 10 x messages), so every wallet trade costs
// at least 300 credits. The estimate is printed at the end. Ctrl-C prints the report early.
import { readFileSync } from "node:fs";
import bs58 from "bs58";

const key = process.env.HELIUS_API_KEY?.trim();
if (!key) {
  console.error("HELIUS_API_KEY is not set");
  process.exit(1);
}
const minutes = Number(process.argv.find((a) => /^\d+(\.\d+)?$/.test(a)) ?? 30);
const all = process.argv.includes("--all");
const book = JSON.parse(readFileSync("data/wallets.json", "utf8"));
const wallets = Object.entries(book).filter(([, w]) => all || w?.copy === true).map(([a]) => a);
if (!wallets.length) {
  console.error("no wallets (copy: true in data/wallets.json); try --all");
  process.exit(1);
}
console.log(`${wallets.length} wallets, ${minutes} min`);

/** sig -> { pre?: ms, preSource?, preStatus?, preSlot?, tx?: ms } */
const seen = new Map();
const row = (sig) => seen.get(sig) ?? (seen.set(sig, {}), seen.get(sig));
/** slot -> preconf messages, for the credit estimate. */
const slotMsgs = new Map();
let frames = 0;
let undecoded = 0;

// Wire format: shortvec signature count, then the signatures (legacy and v0). v1 puts them at the end, so the last
// 64 bytes are tried too; whichever candidate the tx stream also saw is the real one.
function candidates(tx) {
  const out = [];
  if (tx.length > 65 && tx[0] > 0 && tx[0] < 0x80) out.push(bs58.encode(tx.subarray(1, 65)));
  if (tx.length > 64) out.push(bs58.encode(tx.subarray(tx.length - 64)));
  return out;
}
const pending = []; // preconf frames whose signature is not settled yet: { cands, at, source, status, slot }

function settle(p) {
  const sig = p.cands.find((c) => seen.get(c)?.tx != null);
  if (!sig) return false;
  const r = row(sig);
  if (r.pre == null) Object.assign(r, { pre: p.at, preSource: p.source, preStatus: p.status, preSlot: p.slot });
  return true;
}

function socket(url, request, onText, onBinary) {
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  ws.onopen = () => ws.send(JSON.stringify(request));
  ws.onmessage = (m) => {
    if (typeof m.data === "string") onText(JSON.parse(m.data));
    else onBinary?.(Buffer.from(m.data));
  };
  ws.onerror = () => console.log(`${request.method}: socket error`);
  ws.onclose = (e) => console.log(`${request.method}: closed (${e.code})`);
  // Keep both alive: a JSON-RPC ping on the tx stream answers; on preconf the docs only show ws ping frames, which
  // Node's built-in WebSocket does not expose, so the same text ping is sent and any answer ignored.
  const ping = setInterval(() => ws.readyState === 1 && ws.send(JSON.stringify({ jsonrpc: "2.0", id: 99, method: "ping" })), 20_000);
  return () => {
    clearInterval(ping);
    ws.close();
  };
}

const closePre = socket(
  `wss://beta.helius-rpc.com/?api-key=${key}`,
  { jsonrpc: "2.0", id: 1, method: "preconfSubscribe", params: [{ signerInclude: wallets }] },
  (msg) => {
    if (msg.id === 1) console.log(msg.error ? `preconfSubscribe refused: ${msg.error.message}` : `preconfSubscribe ok (${msg.result})`);
  },
  (buf) => {
    const at = Date.now();
    if (buf.length <= 18 || buf.readUInt8(0) !== 1) return;
    frames++;
    const slot = Number(buf.readBigUInt64LE(1));
    const status = buf.readUInt8(17);
    slotMsgs.set(slot, (slotMsgs.get(slot) ?? 0) + 1);
    // Status 0/1 = Helius (leader executed it); 2 = BAM or Helius without a status.
    const p = { cands: candidates(buf.subarray(18)), at, source: status === 2 ? "bam?" : "helius", status, slot };
    if (!p.cands.length) undecoded++;
    else if (!settle(p)) pending.push(p);
  },
);

const closeTx = socket(
  `wss://mainnet.helius-rpc.com/?api-key=${key}`,
  {
    jsonrpc: "2.0",
    id: 1,
    method: "transactionSubscribe",
    params: [{ accountInclude: wallets, failed: false, vote: false }, { commitment: "processed", encoding: "base64", transactionDetails: "signatures", maxSupportedTransactionVersion: 1 }],
  },
  (msg) => {
    if (msg.id === 1) console.log(msg.error ? `transactionSubscribe refused: ${msg.error.message}` : `transactionSubscribe ok (${msg.result})`);
    const r = msg.params?.result;
    const sig = r?.signature ?? r?.transaction?.signatures?.[0];
    if (!sig) return;
    const x = row(sig);
    x.tx ??= Date.now();
    for (let i = pending.length - 1; i >= 0; i--) if (settle(pending[i])) pending.splice(i, 1);
  },
);

const report = () => {
  for (let i = pending.length - 1; i >= 0; i--) if (settle(pending[i])) pending.splice(i, 1);
  const rows = [...seen.values()];
  const both = rows.filter((r) => r.pre != null && r.tx != null);
  const d = both.map((r) => r.pre - r.tx).sort((a, b) => a - b);
  const q = (p) => (d.length ? d[Math.min(d.length - 1, Math.floor(p * d.length))] : "-");
  const credits = [...slotMsgs.values()].reduce((s, n) => s + Math.max(300, 10 * n), 0);
  console.log(`preconf frames ${frames}, undecoded ${undecoded}, not matched to the tx stream ${pending.length} (failed, dropped or missed there)`);
  console.log(`signatures: tx stream ${rows.filter((r) => r.tx != null).length}, both ${both.length}`);
  console.log(`preconf minus tx stream, ms: p10 ${q(0.1)}, median ${q(0.5)}, p90 ${q(0.9)}; preconf first on ${d.filter((x) => x < 0).length} of ${d.length}`);
  for (const src of ["helius", "bam?"]) {
    const s = both.filter((r) => r.preSource === src).map((r) => r.pre - r.tx).sort((a, b) => a - b);
    if (s.length) console.log(`  ${src}: ${s.length}, median ${s[s.length >> 1]} ms`);
  }
  console.log(`missed by preconf (tx stream only): ${rows.filter((r) => r.tx != null && r.pre == null).length}`);
  console.log(`credits, estimate: ${credits} over ${slotMsgs.size} slots`);
};

setTimeout(() => {
  closePre();
  closeTx();
  report();
  process.exit(0);
}, minutes * 60_000);
process.on("SIGINT", () => {
  report();
  process.exit(0);
});
