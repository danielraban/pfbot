import assert from "node:assert/strict";
import test from "node:test";
import { KEEP_ALIVE, parseNote, signers, subscribeRequest, type PushedTx } from "./tx-stream.ts";

test("keep-alive is getHealth (Helius never answers method ping), and its answer is not a subscribe", () => {
  assert.equal(JSON.parse(KEEP_ALIVE).method, "getHealth");
  assert.equal(parseNote(JSON.stringify({ jsonrpc: "2.0", result: "ok", id: 2 })), null);
});

const W = "HWn17xiEndG4o5uSADhgHtupW8T2q4YMM4zf481EWWsm";
const OTHER = "9z332Pxs4xaz7CdE4sYPEHu9a9qrxcUTkbvMXVo1q1Q8";

const tx = (keys: { pubkey: string; signer: boolean }[]): PushedTx => ({
  signature: "sig",
  slot: 1,
  transaction: { transaction: { message: { accountKeys: keys } }, meta: { err: null, logMessages: [] } },
});

test("the subscribe asks for processed, version 1 txs of these wallets, failed ones left out", () => {
  const req = JSON.parse(subscribeRequest([W]));
  assert.equal(req.method, "transactionSubscribe");
  assert.deepEqual(req.params[0].accountInclude, [W]);
  assert.equal(req.params[0].failed, false);
  assert.equal(req.params[1].commitment, "processed");
  assert.equal(req.params[1].maxSupportedTransactionVersion, 1, "version 0 came back as UnsupportedTransactionVersion (probe 2026-11-01)");
});

test("socket messages: the ack, a tx, and what is neither", () => {
  assert.deepEqual(parseNote(JSON.stringify({ jsonrpc: "2.0", id: 1, result: 42 })), { subId: 42 });
  const pushed = tx([{ pubkey: W, signer: true }]);
  assert.equal(parseNote(JSON.stringify({ method: "transactionNotification", params: { result: pushed } }))?.tx?.signature, "sig");
  assert.equal(parseNote(JSON.stringify({ params: { result: { signature: "s", slot: 1, error: { UnsupportedTransactionVersion: 1 } } } })), null, "a tx Helius could not encode");
  assert.equal(parseNote(JSON.stringify({ jsonrpc: "2.0", id: 2, result: "pong" })), null);
  assert.equal(parseNote("not json"), null);
  assert.deepEqual(parseNote(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "Method not found" } })), { refused: "Method not found" }, "a plan without Enhanced WebSockets");
});

test("only a copied wallet that signed the tx counts", () => {
  const copied = new Set([W, OTHER]);
  assert.deepEqual(signers(tx([{ pubkey: W, signer: true }, { pubkey: OTHER, signer: false }]), copied), [W]);
  assert.deepEqual(signers(tx([{ pubkey: "x", signer: true }, { pubkey: W, signer: false }]), copied), [], "a transfer into the wallet is not its trade");
});
