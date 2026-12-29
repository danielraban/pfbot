import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { toRoute, TX_MAX_BYTES, txSize, type BuildResponse } from "./jupiter.ts";
import { isTradeTx, swapsOffCurve } from "./copy-logs.ts";

// A real /swap/v2/build reply: 1000 PUMP -> SOL, routed PUMP -> USDC -> SOL.
const BUILD = JSON.parse(readFileSync(new URL("./fixtures/jup-build-pump-sol.json", import.meta.url), "utf8")) as BuildResponse;

test("a Jupiter build reply becomes instructions, lookup tables and route facts", () => {
  const route = toRoute(BUILD);
  assert.equal(route.hops, 2); // PUMP -> USDC, then USDC -> SOL
  assert.equal(route.outAmount, 41_828_242n);
  assert.equal(route.minOut, 39_736_830n);
  assert.ok(route.impactPct >= 0 && route.impactPct < 1);
  // setup + swap + cleanup; Jupiter's compute budget is dropped (send() sets its own).
  assert.equal(route.ixs.length, 3);
  assert.ok(route.ixs.every((ix) => !ix.programId.equals(ComputeBudgetProgram.programId)));
  assert.equal(route.alts.length, 2);
});

test("our compute budget and Sender tip still fit in one transaction with the route", () => {
  const route = toRoute(BUILD);
  const payer = new PublicKey(BUILD.swapInstruction.accounts.find((a) => a.isSigner)!.pubkey);
  const message = new TransactionMessage({
    payerKey: payer,
    recentBlockhash: "11111111111111111111111111111111",
    instructions: [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 200_000 }),
      ...route.ixs,
      SystemProgram.transfer({ fromPubkey: payer, toPubkey: Keypair.generate().publicKey, lamports: 1_000_000 }),
    ],
  }).compileToV0Message(route.alts);
  const size = txSize(new VersionedTransaction(message));
  assert.ok(size <= TX_MAX_BYTES, `tx is ${size} bytes`);
});

test("a tx past the packet limit reads as too large, not a crash (bridge buys hit Sender HTTP 500)", () => {
  const route = toRoute(BUILD);
  const payer = new PublicKey(BUILD.swapInstruction.accounts.find((a) => a.isSigner)!.pubkey);
  // 40 transfers to fresh accounts: 40 extra keys outside any lookup table.
  const transfers = Array.from({ length: 40 }, () => SystemProgram.transfer({ fromPubkey: payer, toPubkey: Keypair.generate().publicKey, lamports: 1 }));
  const message = new TransactionMessage({ payerKey: payer, recentBlockhash: "11111111111111111111111111111111", instructions: [...route.ixs, ...transfers] }).compileToV0Message(route.alts);
  assert.ok(txSize(new VersionedTransaction(message)) > TX_MAX_BYTES);
});

test("copy detection sees curve trades and AMM/router swaps, and knows when to read the tx", () => {
  const curve = ["Program 6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P invoke [1]", "Program log: Instruction: BuyExactQuoteInV3"];
  const jup = ["Program JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4 invoke [1]", "Program log: Instruction: Route"];
  const axiom = ["Program FLASHX8DrLbgeR8FcfNV1F5krxYcYMUdBkrP1EPBtxB9 invoke [1]"];
  const gmgn = ["Program GMgnVFR8Jb39LoXsEVzb3DvBy3ywCmdmJquHUy1Lrkqb invoke [1]"];
  const truncated = ["Program FLASHX8DrLbgeR8FcfNV1F5krxYcYMUdBkrP1EPBtxB9 invoke [1]", "Log truncated"];
  const rewards = ["Program log: Instruction: DistributeFeeToHolders"];
  assert.equal(isTradeTx(curve), true);
  assert.equal(swapsOffCurve(curve), false);
  assert.equal(isTradeTx(jup), true);
  assert.equal(swapsOffCurve(jup), true);
  assert.equal(isTradeTx(axiom), true);
  assert.equal(swapsOffCurve(axiom), true);
  assert.equal(isTradeTx(gmgn), true);
  assert.equal(swapsOffCurve(gmgn), true);
  assert.equal(isTradeTx(truncated), true);
  assert.equal(swapsOffCurve(truncated), true);
  // PumpSwap alone decodes from its events: no tx read needed.
  assert.equal(swapsOffCurve(["Program pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA invoke [1]", "Program log: Instruction: Buy"]), false);
  assert.equal(isTradeTx(rewards), false);
});
