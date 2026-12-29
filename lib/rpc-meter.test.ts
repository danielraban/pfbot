import assert from "node:assert/strict";
import test from "node:test";
import { noteRpc, rpcCounts } from "./rpc-meter.ts";

test("rpcCounts: last minute only, 429s counted", () => {
  noteRpc("trade", false, 0);
  noteRpc("trade", true, 50_000);
  noteRpc("trade", false, 70_000);
  assert.deepEqual(rpcCounts(70_000).trade, { calls: 2, limited: 1 });
});
