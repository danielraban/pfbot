import assert from "node:assert/strict";
import test from "node:test";
import { ed25519 } from "@noble/curves/ed25519";
import { Keypair, type MessageV1, PublicKey, SystemProgram, TransactionInstruction, VersionedMessage, VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import { compileV1, signV1, V1_MAX_BYTES } from "./tx-v1.ts";

const payer = Keypair.generate();
const blockhash = bs58.encode(new Uint8Array(32).fill(7));
const ix = (n: number) =>
  new TransactionInstruction({
    programId: new PublicKey(new Uint8Array(32).fill(n + 1)),
    keys: [
      { pubkey: payer.publicKey, isSigner: true, isWritable: true },
      { pubkey: new PublicKey(new Uint8Array(32).fill(200 - n)), isSigner: false, isWritable: n % 2 === 0 },
    ],
    data: Buffer.from([n, 1, 2, 3]),
  });

test("v1 message round-trips through web3.js's own decoder", () => {
  const ixs = [ix(1), ix(2), SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: new PublicKey(new Uint8Array(32).fill(9)), lamports: 5_000 })];
  const msg = compileV1(payer.publicKey, blockhash, ixs, { computeUnitLimit: 900_000, priorityFeeLamports: 12_345 });
  const back = VersionedMessage.deserialize(msg) as MessageV1;
  assert.equal(back.version, 1);
  assert.equal(back.recentBlockhash, blockhash);
  assert.equal(back.staticAccountKeys[0]!.toBase58(), payer.publicKey.toBase58());
  assert.equal(back.compiledInstructions.length, 3);
  assert.deepEqual(Array.from(back.compiledInstructions[0]!.data), [1, 1, 2, 3]);
  assert.equal(back.transactionConfig.computeUnitLimit, 900_000);
  assert.equal(back.transactionConfig.priorityFee, 12_345);
  assert.equal(back.transactionConfig.loadedAccountsDataSizeLimit, 64 * 1024 * 1024);
});

test("signed v1 tx: decodes, its signature verifies, and is the tx id", () => {
  const msg = compileV1(payer.publicKey, blockhash, [ix(3)], { computeUnitLimit: 200_000, priorityFeeLamports: 1 });
  const { bytes, signature } = signV1(msg, payer);
  const tx = VersionedTransaction.deserialize(bytes);
  assert.equal(tx.message.version, 1);
  assert.equal(bs58.encode(tx.signatures[0]!), signature);
  assert.ok(ed25519.verify(bs58.decode(signature), msg, payer.publicKey.toBytes()));
});

test("over the v1 size limit throws, nothing to send", () => {
  const big = Array.from({ length: 40 }, (_, i) => new TransactionInstruction({ programId: new PublicKey(new Uint8Array(32).fill(i + 1)), keys: [{ pubkey: payer.publicKey, isSigner: true, isWritable: true }], data: Buffer.alloc(80) }));
  const msg = compileV1(payer.publicKey, blockhash, big, { computeUnitLimit: 1, priorityFeeLamports: 1 });
  assert.ok(msg.length > V1_MAX_BYTES);
  assert.throws(() => signV1(msg, payer), /too large/);
});
