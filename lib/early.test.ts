import assert from "node:assert/strict";
import test from "node:test";
import { EarlyReads } from "./early.ts";

test("an early read is handed over once, and only while young", async () => {
  const reads = new EarlyReads<number>(1_500);
  reads.put("A", Promise.resolve(1), 1_000);
  assert.equal(reads.take("B", 1_100), undefined); // another coin
  assert.equal(await reads.take("A", 2_000), 1); // 1 s old: used
  assert.equal(reads.take("A", 2_000), undefined); // once
  reads.put("A", Promise.resolve(2), 1_000);
  assert.equal(reads.take("A", 2_600), undefined); // 1.6 s old: too old, read again
  reads.put("C", Promise.reject(new Error("rpc")), 1_000); // never an unhandled rejection
  await assert.rejects(reads.take("C", 1_100)!);
});
