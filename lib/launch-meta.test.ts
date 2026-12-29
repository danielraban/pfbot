import assert from "node:assert/strict";
import test from "node:test";
import { coinMetadata, cumulativeShares, parseLaunchLog, tokenAccountAmount, validateMetadata, validateShares } from "./launch-meta.ts";

test("validateMetadata takes pump.fun's limits and refuses past them", () => {
  validateMetadata("Swordcat", "SWORD", "https://example.com/m.json");
  assert.throws(() => validateMetadata("", "SWORD", "https://example.com/m.json"), /name/);
  assert.throws(() => validateMetadata("x".repeat(33), "SWORD", "https://example.com/m.json"), /name/);
  assert.throws(() => validateMetadata("Swordcat", "ELEVENCHARS", "https://example.com/m.json"), /ticker/);
  assert.throws(() => validateMetadata("Swordcat", "SWORD", "ipfs://abc"), /uri/);
  assert.throws(() => validateMetadata("Swordcat", "SWORD", `https://example.com/${"a".repeat(190)}`), /uri/);
  // Bytes, not characters: 11 emoji are 44 bytes.
  assert.throws(() => validateMetadata("🐱".repeat(11), "SWORD", "https://example.com/m.json"), /name/);
});

test("coinMetadata leaves empty socials out", () => {
  const m = coinMetadata({ name: "Swordcat", symbol: "SWORD", description: "d", image: "https://example.com/i.png", twitter: "", website: "https://s.cat" });
  assert.equal(m.showName, true);
  assert.equal("twitter" in m, false);
  assert.equal(m.website, "https://s.cat");
});

test("cumulativeShares: later buys get fewer tokens per SOL, and the parts add up to one big buy", () => {
  // A toy constant-product curve: 1,000 SOL virtual, 1e9 tokens virtual.
  const quote = (l: bigint) => 1_000_000_000n - (1_000_000_000n * 1_000n) / (1_000n + l);
  const parts = cumulativeShares([10n, 0n, 10n, 10n], quote);
  assert.equal(parts[1], 0n);
  assert.ok(parts[0]! > parts[2]! && parts[2]! > parts[3]!);
  assert.equal(parts.reduce((a, b) => a + b, 0n), quote(30n));
  assert.deepEqual(cumulativeShares([0n], quote), [0n]);
});

test("validateShares: 100% over 1 to 10 distinct wallets, each above 0", () => {
  validateShares([{ address: "a", bps: 6_000 }, { address: "b", bps: 4_000 }]);
  validateShares([{ address: "a", bps: 10_000 }]);
  assert.throws(() => validateShares([]), /1 to 10/);
  assert.throws(() => validateShares(Array.from({ length: 11 }, (_, i) => ({ address: String(i), bps: i ? 909 : 910 }))), /1 to 10/);
  assert.throws(() => validateShares([{ address: "a", bps: 5_000 }, { address: "a", bps: 5_000 }]), /twice/);
  assert.throws(() => validateShares([{ address: "a", bps: 10_000 }, { address: "b", bps: 0 }]), /above 0/);
  assert.throws(() => validateShares([{ address: "a", bps: 50.5 }, { address: "b", bps: 9_949.5 }]), /0.01%/);
  assert.throws(() => validateShares([{ address: "a", bps: 6_000 }, { address: "b", bps: 3_000 }]), /90%/);
});

test("tokenAccountAmount reads the u64 at byte 64; short or missing data is 0", () => {
  const data = new Uint8Array(165);
  new DataView(data.buffer).setBigUint64(64, 351_369_621_395n, true);
  assert.equal(tokenAccountAmount(data), 351_369_621_395n);
  assert.equal(tokenAccountAmount(data.subarray(0, 40)), 0n);
  assert.equal(tokenAccountAmount(null), 0n);
});

test("parseLaunchLog keeps coins that went on chain, newest first, past a torn line", () => {
  const text = [
    JSON.stringify({ at: 1, mint: "A", ok: true }),
    JSON.stringify({ at: 3, mint: "B", ok: false, pending: true }),
    JSON.stringify({ at: 2, mint: "C", ok: false, error: "Jito marked the bundle failed" }),
    '{"at":4,"mint":"D","ok":tr',
    "",
  ].join("\n");
  assert.deepEqual(parseLaunchLog<{ mint: string }>(text).map((r) => r.mint), ["B", "A"]);
});
