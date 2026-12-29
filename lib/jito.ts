import { type Connection, PublicKey, SystemProgram, type TransactionInstruction, type VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import { randomInt } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

/** Jito bundles: up to 5 signed txs that run in order in one slot, or not at all. Launches (launch.ts) and group buys (group-buy.ts). */

const JITO_URL = "https://mainnet.block-engine.jito.wtf/api/v1";
/** Jito's tip accounts (getTipAccounts; "have remained constant", docs.jito.wtf). Never through a lookup table. */
const JITO_TIP_ACCOUNTS = [
  "96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5",
  "HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe",
  "Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY",
  "ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49",
  "DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh",
  "ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt",
  "DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL",
  "3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT",
];
const JITO_MIN_TIP = 1_000;
const LAND_WAIT_MS = 40_000;
export const JITO_MAX_TXS = 5;

/** Jito answered and said no: nothing went out. Any other error from sendBundle leaves that open. */
export class JitoRefused extends Error {}

/** The tip for a bundle: ours (TIP_LAMPORTS), never under Jito's minimum. */
export const jitoTip = (lamports: number): number => Math.max(JITO_MIN_TIP, lamports);

/** Put it in the bundle's last tx: a tip there is only paid if every tx before it ran. */
export function jitoTipIx(payer: PublicKey, lamports: number): TransactionInstruction {
  return SystemProgram.transfer({ fromPubkey: payer, toPubkey: new PublicKey(JITO_TIP_ACCOUNTS[randomInt(JITO_TIP_ACCOUNTS.length)]!), lamports });
}

export const signatureOf = (tx: VersionedTransaction): string => bs58.encode(tx.signatures[0]!);

async function jito<T>(method: string, params: unknown[]): Promise<T> {
  const r = await fetch(`${JITO_URL}/${method === "sendBundle" ? "bundles" : method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = (await r.json().catch(() => null)) as { result?: T; error?: { message?: string } } | null;
  if (body?.error) throw new JitoRefused(`Jito ${method}: ${body.error.message ?? `HTTP ${r.status}`}`);
  if (!r.ok || !body) throw new Error(`Jito ${method}: HTTP ${r.status}`);
  return body.result as T;
}

export type BundleSent = { ok: boolean; bundleId: string; signatures: string[]; error?: string; note?: string; pending?: boolean };

/**
 * Send signed txs as one Jito bundle and wait for it: Jito's in-flight status every 2 s for LAND_WAIT_MS, then the last
 * tx's signature on our RPC has the last word. `base` rides along in every result; `notes` words the result.
 */
export async function landBundle<T extends object>(conn: Connection, txs: VersionedTransaction[], base: T, notes: { landed: string; unseen: string }): Promise<T & BundleSent> {
  const signatures = txs.map(signatureOf);
  const bundleId = await jito<string>("sendBundle", [txs.map((tx) => Buffer.from(tx.serialize()).toString("base64")), { encoding: "base64" }]);
  const sent = { ...base, bundleId, signatures };
  for (const until = Date.now() + LAND_WAIT_MS; Date.now() < until; ) {
    // Jito allows 1 request a second per IP: every 2 s.
    await sleep(2_000);
    const st = await jito<{ value: { status: string }[] } | null>("getInflightBundleStatuses", [[bundleId]]).catch(() => null);
    const status = st?.value?.[0]?.status;
    if (status === "Landed") return { ...sent, ok: true, note: notes.landed };
    if (status === "Failed") return { ...sent, ok: false, error: "Jito marked the bundle failed: nothing landed" };
    // "Invalid" early on means not in Jito's system yet; the chain read below has the last word.
  }
  const s = (await conn.getSignatureStatuses([signatures.at(-1)!]).catch(() => null))?.value[0];
  if (s && !s.err) return { ...sent, ok: true, note: notes.landed };
  if (s?.err) return { ...sent, ok: false, error: `landed with an error: ${JSON.stringify(s.err)}` };
  return { ...sent, ok: true, pending: true, note: `sent, not seen landed in ${LAND_WAIT_MS / 1000}s: ${notes.unseen}` };
}
