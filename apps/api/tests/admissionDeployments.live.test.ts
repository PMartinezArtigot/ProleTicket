import "dotenv/config";
import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { zeroHash } from "viem";
import { verifyAdmissionDeployments } from "../src/blockchain/admissionDeployments.js";
import { verifiedAdmissionRegistry } from "../src/blockchain/admissionDeploymentRegistry.js";

test(
  "verified local admission registry and tamper checks (read only)",
  {
    skip: process.env.RUN_ADMISSION_DEPLOYMENTS_LIVE_TESTS !== "true",
    timeout: 60000,
  },
  async () => {
    assert.equal(process.env.NODE_ENV, "development");
    assert.equal(process.env.PGHOST, "127.0.0.1");
    assert.equal(process.env.PGDATABASE, "proleticket");
    const pool = new pg.Pool();
    try {
      const v = await verifiedAdmissionRegistry(pool);
      assert.equal(new Set(v.controllers.map((r) => r.ticket_deployment_uuid)).size, 2);
      assert.equal(v.permissions.filter((p) => p.granted).length, 2);
      assert.equal(new Set(v.controllers.map((r) => r.deployment_key)).size, 2);
      assert.equal(
        v.permissions.every((p) => p.granted && p.label === "ADMISSION_ROLE"),
        true,
      );
      for (const p of v.permissions) {
        const row = v.controllers.find((r) => r.variant === p.variant)!;
        assert.equal(row.contract_address, p.account.toLowerCase());
        assert.equal(row.ticket_address, p.address.toLowerCase());
        assert.equal(row.controller_version, 1);
      }
      const bad = structuredClone(v.manifest);
      bad.deployments[0].runtimeBytecodeHash = bad.deployments[1].runtimeBytecodeHash;
      await assert.rejects(verifyAdmissionDeployments(v.parent, bad), /runtime mismatch/);
      const stale = structuredClone(v.manifest);
      stale.genesisBlockHash = zeroHash.slice(0, -1).concat("1") as typeof stale.genesisBlockHash;
      await assert.rejects(verifyAdmissionDeployments(v.parent, stale), /Stale controller generation/);
      const fake = structuredClone(v.manifest);
      fake.deployments[0].deploymentGasUsed = "1";
      await assert.rejects(verifyAdmissionDeployments(v.parent, fake), /inconsistent deployment receipt/);
    } finally {
      await pool.end();
    }
  },
);
