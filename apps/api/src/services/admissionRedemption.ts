import { CHAIN_ID } from "../blockchain/network.js";
import type { Pool, PoolClient } from "pg";
import type { Hex } from "viem";
import type { AuthenticatedUser } from "../auth/session.js";
import { readSession } from "../auth/session.js";
import { demand, equal } from "../blockchain/venueStaffPolicy.js";
import { verifyStaffScope } from "../blockchain/venueStaffChain.js";
import { loadEvent, freshScope, localStaffOnly } from "./venueStaff.js";
import { verifyAdmissionOwner } from "./myTickets.js";
import { resaleProofRegistry } from "./myTicketOwnership.js";
import {
  readIntent,
  readReceipt,
  intentEvidence,
  checkIntentBlocks,
  discoverAdmissionHash,
  readMinedAdmission,
  matchReceipt,
  assertConsumed,
} from "./admissionReceiptEvidence.js";
import type { IntentRow } from "./admissionReceiptEvidence.js";
import type { EventRow } from "../blockchain/venueStaffChain.js";

function authorized(a: AuthenticatedUser, row: IntentRow, event: EventRow) {
  // Reconciliation is historical bookkeeping. An active original staff account or
  // exact owning organizer can reconcile without current admission permission.
  return (
    (a.roles.includes("VENUE_STAFF") &&
      a.userId === row.scanner_user_id &&
      equal(a.address, row.scanner_wallet)) ||
    (a.roles.includes("ORGANIZER") &&
      a.userId === event.organizer_user_id &&
      equal(a.address, event.organizer_wallet))
  );
}
async function recheck(
  db: PoolClient,
  a: AuthenticatedUser,
  token: unknown,
  row: IntentRow,
  event: EventRow,
) {
  const u = await readSession(db, token);
  demand(
    u && u.chainId === CHAIN_ID && u.userId === a.userId && equal(u.address, a.address),
    "Session changed; sign in again",
    401,
  );
  demand(authorized(u, row, event), "Admission intent not found or unavailable", 404);
}

export async function confirmAdmission(
  pool: Pool,
  actor: AuthenticatedUser,
  token: unknown,
  request: { challenge: Hex; txHash?: Hex },
) {
  localStaffOnly();
  demand(
    actor.chainId === CHAIN_ID && (actor.roles.includes("VENUE_STAFF") || actor.roles.includes("ORGANIZER")),
    "Insufficient permissions",
    403,
  );
  const initial = await readIntent(pool, request.challenge);
  demand(initial, "Admission intent not found or unavailable", 404);
  const event = await loadEvent(pool, initial.event_uuid);
  demand(authorized(actor, initial, event), "Admission intent not found or unavailable", 404);
  const scope = await verifyStaffScope(pool, event);
  const registry = resaleProofRegistry(pool, scope.registry.parent);
  await registry();
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SET LOCAL lock_timeout='5s'");
    await db.query("SELECT pg_advisory_xact_lock(604218,1)");
    await db.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [actor.userId]);
    const current = await loadEvent(db, event.id, undefined, true);
    demand(JSON.stringify(current) === JSON.stringify(event), "Event identity changed; refresh");
    const row = await readIntent(db, request.challenge, true);
    demand(row, "Admission intent not found or unavailable", 404);
    await recheck(db, actor, token, row, current);
    await freshScope(scope);
    const controller = scope.registry.controllers.find(
      (c) => c.id === row.controller_uuid && c.ticket_deployment_uuid === row.ticket_deployment_uuid,
    );
    const ticket = scope.registry.parent.tickets.find(
      (t) => t.id === row.ticket_deployment_uuid && t.manager_deployment_uuid === scope.managerDeploymentUuid,
    );
    demand(
      controller &&
        ticket &&
        row.event_uuid === scope.eventUuid &&
        row.manager_deployment_uuid === scope.managerDeploymentUuid &&
        row.event_id === String(scope.eventId) &&
        equal(controller.contract_address, row.controller_address) &&
        equal(controller.ticket_address, row.ticket_address) &&
        equal(controller.deployment_key, row.deployment_key) &&
        equal(ticket.contract_address, row.ticket_address),
      "Admission intent belongs to a stale deployment",
    );
    const e = intentEvidence(row);
    demand(
      BigInt(row.created_block_number) >= scope.creationBlock &&
        e.credential.issuedAt >= BigInt(current.config.admissionStartsAt) &&
        e.credential.deadline <= scope.admissionEndsAt,
      "Admission intent outside event policy",
    );
    await checkIntentBlocks(row, scope.blockNumber);

    // The ticket proof includes its current owner generation, issuance receipt and
    // resale history. REDEEMED is required only for a successful scan.
    const owner = await verifyAdmissionOwner(
      db,
      scope.registry.parent,
      registry,
      { userId: row.owner_user_id, address: row.owner_wallet },
      row.primary_order_uuid,
      row.owner_generation,
    );
    demand(
      owner.eventUuid === scope.eventUuid &&
        owner.managerUuid === scope.managerDeploymentUuid &&
        owner.ticketDeploymentUuid === row.ticket_deployment_uuid &&
        owner.eventId === scope.eventId &&
        owner.tokenId === e.credential.tokenId &&
        equal(owner.holder, e.credential.holder),
      "Admission ticket identity mismatch",
    );

    const previous = await readReceipt(db, row.challenge);
    if (previous && request.txHash)
      demand(
        equal(previous.transaction_hash, request.txHash),
        "Admission already reconciled with a different transaction",
      );
    const hash =
      previous?.transaction_hash ?? request.txHash ?? (await discoverAdmissionHash(e, scope.blockNumber));
    const mined = hash ? await readMinedAdmission(e, hash, scope.blockNumber) : null;
    let result;
    if (!mined) {
      demand(!previous, "Stored admission receipt is no longer available on the current chain");
      result = { status: "UNCONFIRMED", challenge: row.challenge, eventUuid: scope.eventUuid };
    } else if (mined.proof.outcome === "REVERTED") {
      demand(!previous, "Stored admission receipt is no longer successful");
      result = {
        status: "REVERTED",
        challenge: row.challenge,
        eventUuid: scope.eventUuid,
        transactionHash: mined.hash,
        blockNumber: String(mined.blockNumber),
      };
    } else {
      demand(owner.state === "REDEEMED", "Ticket is not redeemed on the current chain");
      const bit = e.credential.benefitBit;
      demand(bit === 0n || ((owner.benefitsMask & bit) === bit && (owner.consumedBenefitsMask & bit) === bit),
        "Benefit is not consumed on the current chain");
      await assertConsumed(e, mined.blockNumber);
      await assertConsumed(e, scope.blockNumber);
      await db.query(
        `INSERT INTO admission_redemption_receipts(challenge,controller_uuid,ticket_deployment_uuid,token_id,transaction_hash,
      receipt_block_number,receipt_block_hash,chain_timestamp,redemption_log_index,admission_log_index,reconciled_by,benefit_bit)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT(challenge) DO NOTHING`,
        [
          row.challenge,
          row.controller_uuid,
          row.ticket_deployment_uuid,
          row.token_id,
          mined.hash,
          String(mined.blockNumber),
          mined.blockHash,
          String(mined.timestamp),
          mined.proof.redemptionLogIndex,
          mined.proof.admissionLogIndex,
          actor.userId,
          row.benefit_bit,
        ],
      );
      const stored = await readReceipt(db, row.challenge);
      demand(stored, "Admission receipt was not stored");
      matchReceipt(stored, row, mined);
      result = {
        status: "CONFIRMED",
        challenge: row.challenge,
        eventUuid: scope.eventUuid,
        variant: ticket.variant,
        transactionHash: stored.transaction_hash,
        admittedAt: stored.chain_timestamp,
        ...(row.benefit_bit ? { benefitBit: row.benefit_bit } : {}),
        blockNumber: stored.receipt_block_number,
        blockHash: stored.receipt_block_hash,
      };
    }
    await recheck(db, actor, token, row, current);
    await freshScope(scope);
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
  }
}
