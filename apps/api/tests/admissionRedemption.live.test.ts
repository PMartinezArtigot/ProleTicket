import "dotenv/config";
import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import { getAddress } from "viem";
import { verifyStaffScope } from "../src/blockchain/venueStaffChain.js";
import { loadEvent, freshScope } from "../src/services/venueStaff.js";
import { verifyAdmissionOwner } from "../src/services/myTickets.js";
import { resaleProofRegistry } from "../src/services/myTicketOwnership.js";
import {
  readIntent,
  readReceipt,
  intentEvidence,
  checkIntentBlocks,
  readMinedAdmission,
  matchReceipt,
  assertConsumed,
} from "../src/services/admissionReceiptEvidence.js";
import { challengeSchema } from "../src/blockchain/admissionCredentialPolicy.js";

test(
  "live recorded admission receipt and ownership proof (read only)",
  {
    skip: process.env.RUN_ADMISSION_REDEMPTION_LIVE_TESTS !== "true",
    timeout: 60000,
  },
  async () => {
    assert.equal(process.env.NODE_ENV, "development");
    assert.equal(process.env.PGHOST, "127.0.0.1");
    assert.equal(process.env.PGDATABASE, "proleticket");
    const key = challengeSchema.safeParse(process.env.ADMISSION_TEST_CHALLENGE);
    assert.ok(key.success, "Set ADMISSION_TEST_CHALLENGE to a reconciled intent");
    const pool = new pg.Pool();
    try {
      const row = await readIntent(pool, key.data),
        receipt = await readReceipt(pool, key.data);
      assert.ok(row && receipt, "A confirmed admission record is required");
      const scope = await verifyStaffScope(pool, await loadEvent(pool, row.event_uuid));
      const controller = scope.registry.controllers.find(
        (c) => c.id === row.controller_uuid && c.ticket_deployment_uuid === row.ticket_deployment_uuid,
      );
      assert.ok(controller);
      assert.equal(controller.contract_address.toLowerCase(), row.controller_address.toLowerCase());
      assert.equal(controller.deployment_key, row.deployment_key);
      assert.equal(scope.eventId, BigInt(row.event_id));
      assert.equal(scope.managerDeploymentUuid, row.manager_deployment_uuid);
      const e = intentEvidence(row);
      await checkIntentBlocks(row, scope.blockNumber);
      const mined = await readMinedAdmission(e, receipt.transaction_hash, scope.blockNumber);
      assert.ok(mined);
      matchReceipt(receipt, row, mined);
      await assertConsumed(e, mined.blockNumber);
      await assertConsumed(e, scope.blockNumber);
      const registry = resaleProofRegistry(pool, scope.registry.parent);
      await registry();
      const db = await pool.connect();
      try {
        await db.query("BEGIN");
        await db.query("SET LOCAL lock_timeout='5s'");
        const proof = await verifyAdmissionOwner(
          db,
          scope.registry.parent,
          registry,
          { userId: row.owner_user_id, address: getAddress(row.owner_wallet) },
          row.primary_order_uuid,
          row.owner_generation,
        );
        assert.equal(proof.state, "REDEEMED");
        if (e.credential.benefitBit !== 0n) {
          assert.equal(proof.benefitsMask & e.credential.benefitBit,e.credential.benefitBit);
          assert.equal(proof.consumedBenefitsMask & e.credential.benefitBit,e.credential.benefitBit);
        }
        assert.equal(proof.tokenId, e.credential.tokenId);
        assert.equal(proof.eventUuid, row.event_uuid);
        assert.equal(proof.ticketDeploymentUuid, row.ticket_deployment_uuid);
        assert.equal(proof.managerUuid, row.manager_deployment_uuid);
        await freshScope(scope);
      } finally {
        await db.query("ROLLBACK");
        db.release();
      }
    } finally {
      await pool.end();
    }
  },
);
