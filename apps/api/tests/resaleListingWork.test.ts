import assert from "node:assert/strict";
import { test } from "node:test";
import type { PoolClient } from "pg";
import { hasResaleListingWork, runListingCycleWhenNeeded } from "../src/blockchain/resaleListingWork.js";

const signer = "0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" as const;
function fixture(rows: unknown[], error?: Error) {
  const calls: Array<{ sql: string; args: unknown[] }> = [];
  const db = {
    query: async (sql: string, args: unknown[]) => {
      calls.push({ sql, args });
      if (error) throw error;
      return { rows };
    },
  } as unknown as Pick<PoolClient, "query">;
  return { db, calls };
}

test("idle Sepolia cycle performs one local query and no blockchain work", async () => {
  const { db, calls } = fixture([{ has_work: false }]);
  let cycles = 0;
  assert.equal(await runListingCycleWhenNeeded(true, db, signer, async () => { cycles++; }), false);
  assert.equal(cycles, 0);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, [signer.toLowerCase()]);
});
test("work availability runs exactly one fully verified cycle", async () => {
  const { db, calls } = fixture([{ has_work: true }]);
  let cycles = 0;
  assert.equal(await runListingCycleWhenNeeded(true, db, signer, async () => { cycles++; }), true);
  assert.equal(cycles, 1);
  assert.equal(calls.length, 1);
});
test("Hardhat continues the existing cycle without the testnet work gate", async () => {
  const { db, calls } = fixture([], new Error("should not query"));
  let cycles = 0;
  assert.equal(await runListingCycleWhenNeeded(false, db, signer, async () => { cycles++; }), true);
  assert.equal(cycles, 1);
  assert.equal(calls.length, 0);
});
test("malformed or failed work lookup is not treated as idle or permission to write", async () => {
  for (const [rows, error] of [[[], undefined], [[{ has_work: null }], undefined],
    [[{ has_work: true }, { has_work: false }], undefined], [[], new Error("DB unavailable")]] as const) {
    const { db } = fixture([...rows], error);
    let cycles = 0;
    await assert.rejects(runListingCycleWhenNeeded(true, db, signer, async () => { cycles++; }));
    assert.equal(cycles, 0);
  }
});
test("work-cycle failure propagates to the existing worker cooldown handler", async () => {
  const { db } = fixture([{ has_work: true }]);
  await assert.rejects(runListingCycleWhenNeeded(true, db, signer, async () => {
    throw new Error("RPC rate limit");
  }), /RPC rate limit/);
});
test("work query covers unresolved attempts, pending listings, all expiry and captured cancellation branches", async () => {
  const { db, calls } = fixture([{ has_work: true }]);
  await hasResaleListingWork(db, signer);
  const sql = calls[0].sql;
  assert.match(sql, /a\.signer=\$1 AND a\.status='SIGNED'/);
  assert.match(sql, /l\.status='PENDING'/);
  assert.match(sql, /l\.expires_at<=statement_timestamp\(\)/);
  assert.match(sql, /r\.status IN \('HELD','CAPTURED'\)/);
  assert.match(sql, /c\.signature_deadline<=statement_timestamp\(\)/);
  assert.match(sql, /r\.kind='CANCEL' AND r\.status='CAPTURED'/);
  assert.doesNotMatch(sql, /\b(?:INSERT|UPDATE|DELETE)\b/i);
});
