import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_CU_PRICE, feeFor, senderEndpoint } from "./sender-url.ts";

const s = { feePct: 0.5, tipMin: 5_000, tipLamports: 1_000_000 };

test("feeFor sizes the tip to the trade", () => {
  // 0.12 SOL: 0.0006 SOL budget, 0.00054 tip.
  assert.equal(feeFor(0.12, false, 250_000, s).tipLamports, 540_000);
  assert.ok(feeFor(0.12, false, 250_000, s).cuPrice <= MAX_CU_PRICE);
  // Big buy: capped at TIP_LAMPORTS.
  assert.equal(feeFor(0.5, false, 250_000, s).tipLamports, 1_000_000);
  // Tiny trim: Sender's floor.
  assert.deepEqual(feeFor(0.0005, false, 250_000, s), { tipLamports: 5_000, cuPrice: 10_000 });
});

test("feeFor pays the full fee on urgent sends, FEE_PCT 0 and unknown value", () => {
  const full = { tipLamports: 1_000_000, cuPrice: MAX_CU_PRICE };
  assert.deepEqual(feeFor(0.12, true, 250_000, s), full);
  assert.deepEqual(feeFor(0.12, false, 250_000, { ...s, feePct: 0 }), full);
  assert.deepEqual(feeFor(NaN, false, 250_000, s), full);
});

test("Sender choices: https on Gatekeeper or mainnet /fast, key added there, warmed at the bare origin", async () => {
  const { regionSenderUrl, senderPingUrl, isLegacySender, isSenderRegion } = await import("./sender-url.ts");
  assert.equal(regionSenderUrl("gatekeeper"), "https://beta.helius-rpc.com/fast");
  assert.equal(regionSenderUrl("mainnet"), "https://mainnet.helius-rpc.com/fast");
  assert.equal(senderEndpoint(regionSenderUrl("gatekeeper"), "k", 1_000_000), "https://beta.helius-rpc.com/fast?api-key=k");
  assert.equal(senderEndpoint(regionSenderUrl("mainnet"), "k", 5_000), "https://mainnet.helius-rpc.com/fast?api-key=k&swqos_only=true");
  assert.equal(senderPingUrl("https://beta.helius-rpc.com/fast?api-key=k"), "https://beta.helius-rpc.com/", "no legacy /ping, key never in the warm URL");
  assert.equal(isLegacySender("http://lon-sender.helius-rpc.com/fast"), true);
  assert.equal(isLegacySender("https://sender.helius-rpc.com/fast"), true);
  assert.equal(isLegacySender("https://mainnet.helius-rpc.com/fast"), false);
  assert.equal(isLegacySender("https://relay.example/fast"), false);
  assert.equal(isLegacySender("lon-sender.helius-rpc.com/fast"), false, "no scheme: not moved, never a throw");
  assert.equal(isSenderRegion("gatekeeper"), true);
  assert.equal(isSenderRegion("lon"), false, "a saved legacy region is dropped");
});

test("feeFor: a Sender Max tip always pays at least 10,000 lamports priority fee", () => {
  const f = feeFor(0.01, false, 250_000, { feePct: 0.5, tipMin: 1_000_000, tipLamports: 1_000_000 });
  assert.equal(f.tipLamports, 1_000_000);
  assert.ok((f.cuPrice * 250_000) / 1e6 >= 10_000);
  assert.ok((feeFor(0.01, false, 1_400_000, { feePct: 0.5, tipMin: 1_000_000, tipLamports: 1_000_000 }).cuPrice * 1_400_000) / 1e6 >= 10_000);
  assert.equal(feeFor(0.0005, false, 250_000, { feePct: 0.5, tipMin: 5_000, tipLamports: 1_000_000 }).cuPrice, 10_000, "swqos tier unchanged");
});

test("onGatekeeper moves only the mainnet Helius host", async () => {
  const { onGatekeeper } = await import("./sender-url.ts");
  assert.equal(onGatekeeper("https://mainnet.helius-rpc.com/?api-key=k"), "https://beta.helius-rpc.com/?api-key=k");
  assert.equal(onGatekeeper("https://rpc.example/?x=1"), "https://rpc.example/?x=1");
  assert.equal(onGatekeeper("not a url"), "not a url");
});

test("isGatekeeper reads the hostname only", async () => {
  const { isGatekeeper } = await import("./sender-url.ts");
  assert.equal(isGatekeeper("https://beta.helius-rpc.com"), true);
  assert.equal(isGatekeeper("wss://beta.helius-rpc.com/?api-key=k"), true);
  assert.equal(isGatekeeper("https://x.example/?u=//beta.helius-rpc.com/"), false);
  assert.equal(isGatekeeper(null), false);
  assert.equal(isGatekeeper("not a url"), false);
});

test("senderEndpoint: rebate-address only when set, on Helius https hosts, next to the other parameters", () => {
  const at = (base: string, tip: number, to?: string | null) => new URL(senderEndpoint(base, "k", tip, to)).searchParams;
  const max = at("https://beta.helius-rpc.com/fast", 1_000_000, "Wallet");
  assert.equal(max.get("rebate-address"), "Wallet");
  assert.equal(max.get("api-key"), "k");
  const cheap = at("https://mainnet.helius-rpc.com/fast", 5_000, "Wallet");
  assert.equal(cheap.get("rebate-address"), "Wallet");
  assert.equal(cheap.get("swqos_only"), "true");
  assert.equal(at("https://beta.helius-rpc.com/fast", 1_000_000, null).has("rebate-address"), false);
  assert.equal(at("https://relay.example/fast", 1_000_000, "Wallet").has("rebate-address"), false);
  assert.equal(at("http://beta.helius-rpc.com/fast", 1_000_000, "Wallet").has("rebate-address"), false);
});
