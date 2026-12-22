import "dotenv/config";
import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import { getAddress } from "viem";
import { publicClient } from "../src/blockchain/client.js";
import { verifyStaffScope } from "../src/blockchain/venueStaffChain.js";
import { loadEvent, freshScope, verifyStaffAssignmentAtScope } from "../src/services/venueStaff.js";
import { verifyAdmissionOwner } from "../src/services/myTickets.js";
import { resaleProofRegistry } from "../src/services/myTicketOwnership.js";
import {
  admissionAbi,
  digestOf,
  challengeKey,
  newChallenge,
} from "../src/blockchain/admissionCredentialPolicy.js";
import type { Credential } from "../src/blockchain/admissionCredentialPolicy.js";

test(
  "live controller digest, current ownership and exact staff assignment (read-only)",
  {
    skip: process.env.RUN_ADMISSION_CREDENTIAL_LIVE_TESTS !== "true",
    timeout: 60000,
  },
  async () => {
    assert.equal(process.env.NODE_ENV, "development");
    assert.equal(process.env.PGHOST, "127.0.0.1");
    assert.equal(process.env.PGDATABASE, "proleticket");
    const event = process.env.ADMISSION_TEST_EVENT_UUID,
      order = process.env.ADMISSION_TEST_ORDER_UUID;
    assert.ok(
      event && order,
      "Set ADMISSION_TEST_EVENT_UUID and ADMISSION_TEST_ORDER_UUID to a current published event and issued order",
    );
    const pool = new pg.Pool();
    try {
      const scope = await verifyStaffScope(pool, await loadEvent(pool, event));
      const owner = (
        await pool.query(
          "SELECT owner_user_id,owner_wallet,generation::text FROM current_ticket_ownership WHERE primary_order_uuid=$1",
          [order],
        )
      ).rows[0];
      assert.ok(owner, "No current ticket ownership for the order");
      const assignments = (
        await pool.query(
          "SELECT id,staff_user_id,staff_wallet FROM event_venue_staff_assignments WHERE event_uuid=$1 AND approved AND ($2::text IS NULL OR staff_wallet=lower($2)) ORDER BY block_number DESC, log_index DESC",
          [event, process.env.ADMISSION_TEST_STAFF_WALLET ?? null],
        )
      ).rows;
      assert.ok(assignments.length, "Reconcile an active venue staff assignment first");
      const parent = scope.registry.parent,
        registry = resaleProofRegistry(pool, parent);
      await registry();
      const db = await pool.connect();
      try {
        await db.query("BEGIN");
        await db.query("SET LOCAL lock_timeout='5s'");
        const staff = assignments[0],
          scanner = getAddress(staff.staff_wallet);
        // Test identity/digest even before admission opens; no live credential is produced.
        await verifyStaffAssignmentAtScope(db, scope, staff.staff_user_id, scanner, staff.id, false);
        const p = await verifyAdmissionOwner(
          db,
          parent,
          registry,
          { userId: owner.owner_user_id, address: owner.owner_wallet },
          order,
          owner.generation,
        );
        assert.equal(p.eventUuid, event);
        assert.equal(p.eventId, scope.eventId);
        assert.equal(p.managerUuid, scope.managerDeploymentUuid);
        assert.equal(p.state, "ISSUED");
        const controller = scope.registry.controllers.find(
          (c) => c.ticket_deployment_uuid === p.ticketDeploymentUuid,
        );
        assert.ok(controller);
        const binding = {
          controller: getAddress(controller.contract_address),
          ticket: getAddress(controller.ticket_address),
          deploymentKey: controller.deployment_key,
        };
        const block = await publicClient.getBlock({ blockNumber: scope.blockNumber });
        const credential: Credential = {
          eventId: p.eventId,
          tokenId: p.tokenId,
          holder: getAddress(p.holder),
          scanner,
          challenge: newChallenge(),
          benefitBit: 0n,
          issuedAt: block.timestamp,
          deadline: block.timestamp + 90n,
        };
        const o = { address: binding.controller, abi: admissionAbi, blockNumber: scope.blockNumber } as const;
        assert.equal(
          await publicClient.readContract({ ...o, functionName: "credentialDigest", args: [credential] }),
          digestOf(binding, credential),
        );
        assert.equal(
          await publicClient.readContract({
            ...o,
            functionName: "challengeKey",
            args: [credential.eventId, scanner, credential.challenge],
          }),
          challengeKey(credential),
        );
        assert.equal(
          await publicClient.readContract({
            ...o,
            functionName: "usedChallenges",
            args: [challengeKey(credential)],
          }),
          false,
        );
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
