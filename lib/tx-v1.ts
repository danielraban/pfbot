import { ed25519 } from "@noble/curves/ed25519";
import { type Keypair, type PublicKey, type TransactionInstruction, TransactionMessage } from "@solana/web3.js";
import bs58 from "bs58";

/**
 * Version 1 transactions: up to 4096 bytes with every account named in the tx (no lookup table), the compute budget
 * in the message itself. What pump.fun sends for a coin priced in a coin priced in another coin (LTC: 2366 bytes, 58
 * accounts). web3.js 1.99 reads them but cannot write them (MessageV1.serialize throws), so this encodes the inverse
 * of its MessageV1.deserialize: message, then the signatures.
 */
export const V1_MAX_BYTES = 4096;
// Config mask bits (web3.js message/v1.ts).
const PRIORITY_FEE_BITS = 0b00011;
const COMPUTE_UNIT_LIMIT_BIT = 0b00100;
const LOADED_ACCOUNTS_DATA_BIT = 0b01000;
// A v1 tx must declare it: 16 MiB failed a 3-hop pump route plus Jupiter with MaxLoadedAccountsDataSizeExceeded.
const LOADED_ACCOUNTS_DATA_LIMIT = 64 * 1024 * 1024;

export type V1Budget = { computeUnitLimit: number; priorityFeeLamports: number };

/** The unsigned v1 message for these instructions (no ComputeBudget instructions in them: the budget goes in the message). */
export function compileV1(payer: PublicKey, blockhash: string, ixs: TransactionInstruction[], budget: V1Budget): Uint8Array {
  const m = new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message([]);
  if (m.header.numRequiredSignatures !== 1) throw new Error(`v1 tx expects the payer as its only signer, got ${m.header.numRequiredSignatures}`);
  if (m.staticAccountKeys.length > 255 || m.compiledInstructions.length > 255) throw new Error("v1 tx has too many accounts or instructions");
  const out: number[] = [];
  const u32 = (n: number) => out.push(n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255);
  const u64 = (n: number) => {
    let v = BigInt(Math.round(n));
    for (let i = 0; i < 8; i++) {
      out.push(Number(v & 255n));
      v >>= 8n;
    }
  };
  out.push(0x81, m.header.numRequiredSignatures, m.header.numReadonlySignedAccounts, m.header.numReadonlyUnsignedAccounts);
  u32(PRIORITY_FEE_BITS | COMPUTE_UNIT_LIMIT_BIT | LOADED_ACCOUNTS_DATA_BIT);
  out.push(...bs58.decode(m.recentBlockhash));
  out.push(m.compiledInstructions.length, m.staticAccountKeys.length);
  for (const k of m.staticAccountKeys) out.push(...k.toBytes());
  // Config values in mask-bit order: priority fee, compute unit limit, loaded accounts data size.
  u64(budget.priorityFeeLamports);
  u32(budget.computeUnitLimit);
  u32(LOADED_ACCOUNTS_DATA_LIMIT);
  for (const ix of m.compiledInstructions) {
    if (ix.data.length > 65_535 || ix.accountKeyIndexes.length > 255) throw new Error("v1 instruction too large");
    out.push(ix.programIdIndex, ix.accountKeyIndexes.length, ix.data.length & 255, ix.data.length >> 8);
  }
  for (const ix of m.compiledInstructions) out.push(...ix.accountKeyIndexes, ...ix.data);
  return Uint8Array.from(out);
}

/** The signed tx bytes (message, then the payer's signature) and its signature (the tx id). Throws past V1_MAX_BYTES. */
export function signV1(message: Uint8Array, payer: Keypair): { bytes: Uint8Array; signature: string } {
  const sig = ed25519.sign(message, payer.secretKey.slice(0, 32));
  const bytes = new Uint8Array(message.length + sig.length);
  bytes.set(message);
  bytes.set(sig, message.length);
  if (bytes.length > V1_MAX_BYTES) throw new Error(`tx too large (${bytes.length} bytes, v1 limit ${V1_MAX_BYTES}): nothing sent`);
  return { bytes, signature: bs58.encode(sig) };
}
