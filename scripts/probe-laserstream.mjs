#!/usr/bin/env node
// Does HELIUS_API_KEY get transactionSubscribe (Enhanced WebSockets, LaserStream), and how much sooner than the
// logsSubscribe the copy feed uses now? Watches the pump.fun curve program on both for 30 s and compares, per
// signature, when each arrived. Also opens both feeds on Gatekeeper (beta.helius-rpc.com) and compares its arrival
// with mainnet's for the same signatures. Prints counts and timings only, never the key.
//
//   node --env-file=.env scripts/probe-laserstream.mjs
const key = process.env.HELIUS_API_KEY?.trim();
if (!key) {
  console.error("HELIUS_API_KEY is not set");
  process.exit(1);
}
const PUMP = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const RUN_MS = 30_000;
const logsAt = new Map();
const txAt = new Map();
// Per host, first arrival of each signature: "mainnet logs", "beta tx", ...
const hostAt = { "mainnet logs": new Map(), "beta logs": new Map(), "mainnet tx": new Map(), "beta tx": new Map() };
const mark = (k, sig) => hostAt[k].has(sig) || hostAt[k].set(sig, Date.now());
let sample = null;

function open(url, label, request, onNote) {
  return new Promise((done) => {
    const ws = new WebSocket(url);
    let ok = false;
    const ping = setInterval(() => ws.readyState === 1 && ws.send(JSON.stringify({ jsonrpc: "2.0", id: 99, method: "ping" })), 20_000);
    ws.onopen = () => ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, ...request }));
    ws.onmessage = (m) => {
      const msg = JSON.parse(m.data);
      if (msg.id === 1) {
        if (msg.error) console.log(`${label}: refused: ${msg.error.message ?? JSON.stringify(msg.error)}`);
        else ok = true;
      }
      if (msg.params?.result) onNote(msg.params.result);
    };
    ws.onerror = () => console.log(`${label}: socket error`);
    setTimeout(() => {
      clearInterval(ping);
      ws.close();
      done(ok);
    }, RUN_MS);
  });
}

const host = (h) => `wss://${h}/?api-key=${key}`;
const logsReq = { method: "logsSubscribe", params: [{ mentions: [PUMP] }, { commitment: "processed" }] };
const logs = open(host("mainnet.helius-rpc.com"), "logsSubscribe", logsReq, (r) => {
  if (!logsAt.has(r.value.signature)) logsAt.set(r.value.signature, Date.now());
  mark("mainnet logs", r.value.signature);
});
const betaLogs = open(host("beta.helius-rpc.com"), "logsSubscribe (beta)", logsReq, (r) => mark("beta logs", r.value.signature));
const txReq = {
  method: "transactionSubscribe",
  params: [{ accountInclude: [PUMP], failed: false, vote: false }, { commitment: "processed", encoding: "jsonParsed", transactionDetails: "full", maxSupportedTransactionVersion: 1 }],
};
let errors = 0;
const onTx = (r) => {
  if (!txAt.has(r.signature)) txAt.set(r.signature, Date.now());
  if (r.error) errors++;
  else sample ??= r;
};
const [logsOk, txOk, betaOk, betaLogsOk] = await Promise.all([
  logs,
  open(host("mainnet.helius-rpc.com"), "transactionSubscribe (mainnet)", txReq, (r) => {
    onTx(r);
    mark("mainnet tx", r.signature);
  }),
  open(host("beta.helius-rpc.com"), "transactionSubscribe (beta)", txReq, (r) => {
    onTx(r);
    mark("beta tx", r.signature);
  }),
  betaLogs,
]);

console.log(`logsSubscribe: ${logsOk ? "ok" : "no"}, ${logsAt.size} txs`);
console.log(`transactionSubscribe: mainnet ${txOk ? "ok" : "no"}, beta ${betaOk ? "ok" : "no"}, ${txAt.size} txs, ${errors} came with an error instead of the tx`);
console.log(`logsSubscribe on beta: ${betaLogsOk ? "ok" : "no"}`);
for (const feed of ["logs", "tx"]) {
  const m = hostAt[`mainnet ${feed}`];
  const b = hostAt[`beta ${feed}`];
  const both = [...b.keys()].filter((s) => m.has(s));
  if (!both.length) continue;
  const d = both.map((s) => b.get(s) - m.get(s)).sort((x, y) => x - y);
  const q = (p) => d[Math.min(d.length - 1, Math.floor(p * d.length))];
  console.log(`${feed}: beta minus mainnet, ms over ${both.length}: p10 ${q(0.1)}, median ${q(0.5)}, p90 ${q(0.9)}; beta first on ${d.filter((x) => x < 0).length}, only on beta ${b.size - both.length}, only on mainnet ${m.size - [...m.keys()].filter((s) => b.has(s)).length}`);
}
const both = [...txAt.keys()].filter((s) => logsAt.has(s));
if (both.length) {
  const d = both.map((s) => txAt.get(s) - logsAt.get(s)).sort((a, b) => a - b);
  const q = (p) => d[Math.min(d.length - 1, Math.floor(p * d.length))];
  const sooner = d.filter((x) => x < 0).length;
  console.log(`seen on both: ${both.length}. tx minus logs, ms: p10 ${q(0.1)}, median ${q(0.5)}, p90 ${q(0.9)} (negative = transactionSubscribe first; first on ${sooner} of ${both.length})`);
}
if (sample) {
  // Key names only (3 levels), to see where meta and the message sit.
  const shape = (v, depth) => (v && typeof v === "object" && !Array.isArray(v) && depth > 0 ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shape(x, depth - 1)])) : Array.isArray(v) ? "[]" : typeof v);
  console.log("sample shape:", JSON.stringify(shape(sample, 4)));
  const meta = sample.transaction?.meta;
  const keys = sample.transaction?.transaction?.message?.accountKeys ?? [];
  console.log(`sample has: meta ${Boolean(meta)}, token balances ${Boolean(meta?.postTokenBalances)}, logs ${Boolean(meta?.logMessages)}, signer flags ${keys.some((k) => k.signer)}`);
}
for (const h of ["mainnet.helius-rpc.com", "beta.helius-rpc.com"]) {
  const ms = [];
  for (let i = 0; i < 11; i++) {
    const t0 = performance.now();
    const r = await fetch(`https://${h}/?api-key=${key}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [{ commitment: "processed" }] }) });
    await r.text();
    if (i > 0 && r.ok) ms.push(performance.now() - t0);
  }
  ms.sort((a, b) => a - b);
  console.log(`getSlot ${h}: median ${ms.length ? Math.round(ms[ms.length >> 1]) : "-"} ms over ${ms.length}`);
}
process.exit(0);
