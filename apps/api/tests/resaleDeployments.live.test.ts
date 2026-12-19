import "dotenv/config";
import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { zeroHash } from "viem";
import { verifyResaleDeployments } from "../src/blockchain/resaleDeployments.js";
import { verifiedResaleRegistry } from "../src/blockchain/resaleDeploymentRegistry.js";

test("verified local resale registry and tamper checks (read only)", {
  skip: process.env.RUN_RESALE_DEPLOYMENTS_LIVE_TESTS !== "true", timeout: 60000,
}, async () => {
  assert.equal(process.env.NODE_ENV, "development");
  assert.equal(process.env.PGHOST, "127.0.0.1");
  assert.equal(process.env.PGDATABASE, "proleticket");
  const pool = new pg.Pool();
  try {
    const v = await verifiedResaleRegistry(pool);
    assert.equal(new Set(v.markets.map(r => r.ticket_deployment_uuid)).size, 2);
    assert.equal(v.permissions.filter(p => p.granted).length, 6);
    const bad = structuredClone(v.manifest);
    bad.deployments[0].runtimeBytecodeHash = bad.deployments[1].runtimeBytecodeHash;
    await assert.rejects(verifyResaleDeployments(v.parent, bad), /runtime mismatch/);
    const stale = structuredClone(v.manifest);
    stale.genesisBlockHash = zeroHash.slice(0, -1).concat("1") as typeof stale.genesisBlockHash;
    await assert.rejects(verifyResaleDeployments(v.parent, stale), /Stale marketplace generation/);
    const fake = structuredClone(v.manifest);
    fake.deployments[0].deploymentGasUsed = "1";
    await assert.rejects(verifyResaleDeployments(v.parent, fake), /inconsistent deployment receipt/);
  } finally { await pool.end(); }
});
