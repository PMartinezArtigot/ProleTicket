import { currentSnapshot } from "../blockchain/client.js";
import { CHAIN_ID } from "../blockchain/network.js";
import type { Pool, PoolClient } from "pg";
import { parseEventLogs, zeroHash } from "viem";
import type { Hex, Address } from "viem";
import { publicClient } from "../blockchain/client.js";
import { verifiedTicketRegistry } from "../blockchain/ticketDeploymentRegistry.js";
import type { VerifiedTicketRegistry } from "../blockchain/ticketDeploymentRegistry.js";
import { createTicketAdapter, ticketAbi } from "../blockchain/ticketAdapter.js";
import { readEventV2 } from "../blockchain/eventManagerV2.js";
import { ResaleIntentError as EventError, equalHex as same } from "../blockchain/resaleIntents.js";
import { assertVersionSnapshots } from "../blockchain/deploymentRegistry.js";
import { verifyOwnershipHistory, resaleProofRegistry } from "./myTicketOwnership.js";
import { ticketAdmissionStatus } from "./admissionReceiptEvidence.js";
import { ticketSellerListings } from "./sellerListings.js";
import { readSession } from "../auth/session.js";
import type { AuthenticatedUser } from "../auth/session.js";
import {
  assistanceEditable,
  supportMask,
  supportSelections,
  nextAssistanceRevision,
} from "./myTicketPolicy.js";

const PAGE_SIZE = 10;
interface Row {
  id: string;
  customer_user_id: string;
  owner_user_id: string;
  owner_wallet: Address;
  generation: string;
  reservation_uuid: string | null;
  event_uuid: string;
  category_uuid: string;
  customer_wallet: Address;
  order_hash: Hex;
  event_id: string;
  category_id: string;
  seat_key: Hex;
  face_value_minor: string;
  ticket_deployment_uuid: string;
  manager_uuid: string;
  token_id: string;
  transaction_hash: Hex;
  receipt_block_number: string;
  receipt_block_hash: Hex;
  log_index: number;
  title: string;
  venue: string;
  category_name: string;
  resale_cap: string;
  benefits_mask: number;
  section_code: string | null;
  row_label: string | null;
  seat_label: string | null;
  wheelchair_accessible: boolean | null;
  companion_seat: boolean | null;
  seat_confirmed: boolean | null;
  registered_key: Hex | null;
  management_fee_minor: string;
  total_minor: string;
}
const select = `SELECT o.id,o.customer_user_id,curr.owner_user_id,curr.owner_wallet,curr.generation::text,curr.reservation_uuid,o.event_uuid,o.category_uuid,o.customer_wallet,o.order_hash,o.event_id::text,o.category_id::text,o.seat_key,o.face_value_minor::text,o.ticket_deployment_uuid,t.manager_deployment_uuid AS manager_uuid,
 i.token_id::text,i.transaction_hash,i.receipt_block_number::text,i.receipt_block_hash,i.log_index,
 e.title,e.venue,c.name AS category_name,c.max_resale_price_minor::text AS resale_cap,c.benefits_mask,
 s.section_code,s.row_label,s.seat_label,s.wheelchair_accessible,s.companion_seat,s.registration_confirmed AS seat_confirmed,s.seat_key AS registered_key,
 q.management_fee_minor::text,q.total_minor::text
 FROM current_ticket_ownership curr JOIN primary_orders o ON o.id=curr.primary_order_uuid JOIN primary_issuance_attempts i ON i.order_uuid=o.id AND i.status='CONFIRMED' AND i.ticket_deployment_uuid=o.ticket_deployment_uuid
 JOIN ticket_deployments t ON t.id=o.ticket_deployment_uuid JOIN events e ON e.id=o.event_uuid AND e.deployment_uuid=t.manager_deployment_uuid
 JOIN ticket_categories c ON c.id=o.category_uuid AND c.event_uuid=e.id
 JOIN primary_mock_payments p ON p.order_uuid=o.id JOIN primary_fee_quotes q ON q.id=p.quote_uuid
 LEFT JOIN event_seat_inventory s ON s.id=o.seat_uuid AND s.event_uuid=e.id AND s.category_uuid=c.id
 WHERE o.status='ISSUED' AND curr.owner_user_id=$1 AND curr.owner_wallet=$2 AND o.ticket_deployment_uuid=ANY($3::uuid[])`;
async function recheck(db: Pool | PoolClient, a: AuthenticatedUser, token: unknown) {
  const current = await readSession(db, token);
  if (
    !current ||
    current.userId !== a.userId ||
    !same(current.address, a.address) ||
    current.chainId !== CHAIN_ID ||
    !current.roles.includes("CUSTOMER")
  )
    throw new EventError(401, "Session changed or expired");
}
function proof(ok: unknown): asserts ok {
  if (!ok) throw new EventError(503, "Ticket evidence could not be verified");
}
async function assertCurrent(v: VerifiedTicketRegistry) {
  await assertVersionSnapshots(v.versions);
  const head = await currentSnapshot(v.versions.v2.blockNumber, v.versions.v2.blockHash);
  return head.timestamp;
}
async function verify(
  db: Pool | PoolClient,
  v: VerifiedTicketRegistry,
  registry: ReturnType<typeof resaleProofRegistry>,
  r: Row,
  actor: Pick<AuthenticatedUser, "userId" | "address">,
) {
  const adapter = createTicketAdapter(v, r.manager_uuid);
  proof(adapter.deployment.id === r.ticket_deployment_uuid);
  const id = BigInt(r.token_id);
  const ticket = await adapter.getTicket(id);
  proof(ticket);
  // No assistance read before native ownership and initial ownership generation checks.
  if (!same(ticket.holder, actor.address)) return null;
  proof(r.owner_user_id === actor.userId && same(r.owner_wallet, actor.address));
  const block = BigInt(r.receipt_block_number);
  proof(block >= BigInt(adapter.deployment.deployment_block_number) && block <= adapter.blockNumber);
  const receipt = await publicClient.getTransactionReceipt({
    hash: r.transaction_hash,
  });
  const canonical = await publicClient.getBlock({ blockNumber: block });
  proof(
    receipt.status === "success" &&
      same(receipt.transactionHash, r.transaction_hash) &&
      same(receipt.to, adapter.deployment.contract_address) &&
      receipt.blockNumber === block &&
      same(receipt.blockHash, r.receipt_block_hash) &&
      same(canonical.hash, r.receipt_block_hash),
  );
  const logs = parseEventLogs({
    abi: ticketAbi,
    eventName: "TicketIssued",
    logs: receipt.logs.filter((l) => same(l.address, adapter.deployment.contract_address)),
    strict: true,
  });
  proof(logs.length === 1);
  const log = logs[0];
  proof(
    log.logIndex === r.log_index &&
      same(log.args.orderHash, r.order_hash) &&
      log.args.tokenId === id &&
      log.args.eventId === BigInt(r.event_id) &&
      log.args.categoryId === BigInt(r.category_id) &&
      same(log.args.recipient, r.customer_wallet) &&
      same(log.args.seatKey, r.seat_key),
  );
  const purchase = await verifyOwnershipHistory(db, v, registry, {
    orderId: r.id,
    ticketDeploymentId: r.ticket_deployment_uuid,
    ticketAddress: adapter.deployment.contract_address,
    tokenId: id,
    issueBlock: block,
    original: {
      userId: r.customer_user_id,
      wallet: r.customer_wallet,
      generation: "0",
      reservationId: null,
    },
    expected: {
      userId: r.owner_user_id,
      wallet: r.owner_wallet,
      generation: r.generation,
      reservationId: r.reservation_uuid,
    },
  });
  proof((await adapter.getOrderToken(r.order_hash)) === id);
  proof(
    ticket.eventId === BigInt(r.event_id) &&
      ticket.categoryId === BigInt(r.category_id) &&
      same(ticket.seatKey, r.seat_key) &&
      ticket.faceValueMinor === BigInt(r.face_value_minor) &&
      ticket.maxResalePriceMinor === BigInt(r.resale_cap) &&
      ticket.benefitsMask === BigInt(r.benefits_mask),
  );
  const assigned = !same(ticket.seatKey, zeroHash);
  proof(
    !assigned ||
      (r.seat_confirmed &&
        same(r.registered_key, ticket.seatKey) &&
        r.section_code &&
        r.row_label &&
        r.seat_label),
  );
  const event = await readEventV2(v.versions.v2, adapter.deployment.variant, ticket.eventId);
  proof(event && event.status !== "DRAFT");
  return {
    ticket,
    event,
    adapter,
    purchase,
    seat: assigned
      ? {
          section: r.section_code!,
          row: r.row_label!,
          label: r.seat_label!,
          accessible: !!r.wheelchair_accessible,
          companion: !!r.companion_seat,
        }
      : null,
  };
}
async function preference(db: Pool | PoolClient, r: Pick<Row, "id" | "owner_user_id" | "owner_wallet" | "generation" | "reservation_uuid">) {
  const current = (
    await db.query<{ generation: string; reservation_uuid: string | null }>(
      "SELECT generation::text,reservation_uuid FROM current_ticket_ownership WHERE primary_order_uuid=$1 AND owner_user_id=$2 AND owner_wallet=$3",
      [r.id, r.owner_user_id, r.owner_wallet],
    )
  ).rows[0];
  proof(current && current.generation === r.generation && current.reservation_uuid === r.reservation_uuid);
  if (r.reservation_uuid) {
    const value = (
      await db.query<{ assistance_mask: number; revision: number }>(
        "SELECT coalesce(a.assistance_mask,p.needs_mask) AS assistance_mask,coalesce(a.revision,1) AS revision FROM resale_pending_assistance p LEFT JOIN resale_ticket_assistance a ON a.reservation_uuid=p.reservation_uuid WHERE p.reservation_uuid=$1",
        [r.reservation_uuid],
      )
    ).rows[0];
    proof(value);
    return value;
  }
  return (
    (
      await db.query<{ assistance_mask: number; revision: number }>(
        "SELECT assistance_mask,revision FROM primary_ticket_assistance WHERE order_uuid=$1",
        [r.id],
      )
    ).rows[0] ?? { assistance_mask: 0, revision: 0 }
  );
}
async function wall(db: Pool | PoolClient) {
  return BigInt(
    (
      await db.query<{ seconds: string }>(
        "SELECT floor(extract(epoch FROM clock_timestamp()))::bigint::text AS seconds",
      )
    ).rows[0].seconds,
  );
}
export async function listMyTickets(pool: Pool, a: AuthenticatedUser, token: unknown, after?: string) {
  await recheck(pool, a, token);
  const v = await verifiedTicketRegistry(pool);
  const time = await assertCurrent(v);
  const registry = resaleProofRegistry(pool, v);
  const rows = (
    await pool.query<Row>(
      `${select} AND ($4::uuid IS NULL OR o.id>$4::uuid) ORDER BY o.id LIMIT ${PAGE_SIZE + 1}`,
      [a.userId, a.address.toLowerCase(), v.tickets.map((t) => t.id), after ?? null],
    )
  ).rows;
  const page = rows.slice(0, PAGE_SIZE);
  const tickets = [];
  for (const row of page) {
    const p = await verify(pool, v, registry, row, a);
    if (!p) continue;
    const canEdit = assistanceEditable(
      p.event.status,
      BigInt(p.event.config.admissionEndsAt),
      time,
      await wall(pool),
    );
    const pref = canEdit ? await preference(pool, row) : null;
    tickets.push({
      orderId: row.id,
      ownerGeneration: row.generation,
      purchaseSource: p.purchase ? "RESALE" : "PRIMARY",
      resaleListingId: p.purchase?.listingId ?? null,
      settlementTransactionHash: p.purchase?.transactionHash ?? null,
      purchasePriceMinor: p.purchase?.priceMinor ?? row.face_value_minor,
      eventId: row.event_uuid,
      title: row.title,
      venue: row.venue,
      category: row.category_name,
      variant: p.adapter.deployment.variant,
      contractAddress: p.adapter.deployment.contract_address,
      tokenId: row.token_id,
      transactionHash: row.transaction_hash,
      state: p.ticket.state,
      eventStatus: p.event.status,
      redeemed: p.ticket.redeemed,
      admission: await ticketAdmissionStatus(pool, {
        orderId: row.id,
        ownerUserId: a.userId,
        ownerWallet: row.owner_wallet,
        generation: row.generation,
        ticketDeploymentUuid: row.ticket_deployment_uuid,
        tokenId: row.token_id,
        ticketAddress: p.adapter.deployment.contract_address,
        redeemed: p.ticket.redeemed,
        head: v.versions.v2.blockNumber,
      }),
      admissionStartsAt: p.event.config.admissionStartsAt,
      admissionEndsAt: p.event.config.admissionEndsAt,
      seat: p.seat,
      faceValueMinor: row.face_value_minor,
      maxResalePriceMinor: row.resale_cap,
      managementFeeMinor: p.purchase?.managementFeeMinor ?? row.management_fee_minor,
      totalMinor: p.purchase?.totalMinor ?? row.total_minor,
      benefitsMask: Number(p.ticket.benefitsMask),
      consumedBenefitsMask: Number(p.ticket.consumedBenefitsMask),
      assistance: pref
        ? {
            selections: supportSelections(pref.assistance_mask),
            revision: pref.revision,
          }
        : null,
      canEditAssistance: canEdit,
    });
  }
  const sellerListings = await ticketSellerListings(pool, a, tickets);
  await assertCurrent(v);
  await recheck(pool, a, token);
  return {
    tickets: tickets.map((t) => ({
      ...t,
      sellerListing: sellerListings.get(t.orderId) ?? null,
    })),
    nextCursor: rows.length > PAGE_SIZE ? page[page.length - 1].id : null,
    verifiedBlock: v.versions.v2.blockNumber.toString(),
    verifiedBlockHash: v.versions.v2.blockHash,
  };
}
export async function updateAssistance(
  pool: Pool,
  a: AuthenticatedUser,
  token: unknown,
  id: string,
  selections: number[],
  expectedRevision: number,
  expectedOwnerGeneration: string,
) {
  const mask = supportMask(selections);
  await recheck(pool, a, token);
  const v = await verifiedTicketRegistry(pool);
  const registry = resaleProofRegistry(pool, v);
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SET LOCAL lock_timeout='5s'");
    const locked = await db.query(
      "SELECT id FROM primary_orders WHERE id=$1 AND status='ISSUED' AND EXISTS (SELECT 1 FROM current_ticket_ownership c WHERE c.primary_order_uuid=primary_orders.id AND c.owner_user_id=$2 AND c.owner_wallet=$3) FOR UPDATE",
      [id, a.userId, a.address.toLowerCase()],
    );
    if (!locked.rowCount) throw new EventError(404, "Ticket not found");
    const row = (
      await db.query<Row>(`${select} AND o.id=$4`, [
        a.userId,
        a.address.toLowerCase(),
        v.tickets.map((t) => t.id),
        id,
      ])
    ).rows[0];
    if (!row) throw new EventError(404, "Current ticket not found");
    if (row.generation !== expectedOwnerGeneration)
      throw new EventError(409, "Ownership changed; reload your ticket");
    const p = await verify(db, v, registry, row, a);
    if (!p) throw new EventError(404, "Current ticket not found");
    const time = await assertCurrent(v);
    if (!assistanceEditable(p.event.status, BigInt(p.event.config.admissionEndsAt), time, await wall(db)))
      throw new EventError(409, "Assistance editing is closed for this event");
    const old = await preference(db, row);
    let revision: number;
    try {
      revision = nextAssistanceRevision(old.revision, expectedRevision, mask);
    } catch {
      throw new EventError(409, "Assistance changed; reload your ticket");
    }
    if (row.reservation_uuid) {
      if (old.revision === 1)
        await db.query(
          "INSERT INTO resale_ticket_assistance(reservation_uuid,assistance_mask,revision) VALUES($1,$2,$3)",
          [row.reservation_uuid, mask, revision],
        );
      else
        await db.query(
          "UPDATE resale_ticket_assistance SET assistance_mask=$2,revision=$3 WHERE reservation_uuid=$1",
          [row.reservation_uuid, mask, revision],
        );
    } else if (old.revision === 0 && revision === 1)
      await db.query("INSERT INTO primary_ticket_assistance(order_uuid,assistance_mask) VALUES($1,$2)", [
        id,
        mask,
      ]);
    else if (old.revision !== 0)
      await db.query(
        "UPDATE primary_ticket_assistance SET assistance_mask=$2,revision=$3 WHERE order_uuid=$1",
        [id, mask, revision],
      );
    await assertCurrent(v);
    await recheck(db, a, token);
    if (!assistanceEditable(p.event.status, BigInt(p.event.config.admissionEndsAt), time, await wall(db)))
      throw new EventError(409, "Assistance editing is closed for this event");
    await db.query("COMMIT");
    return { revision };
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  } finally {
    db.release();
  }
}

// This read is called ONLY after the exact scanner and signed entry have been
// verified in the same transaction, with the primary order lock held by verifyAdmissionOwner.
export async function readVerifiedEntryAssistance(
  db: PoolClient, orderId: string, owner: {userId: string; address: Address}, generation: string,
) {
  const r = (await db.query<{generation: string; reservation_uuid: string | null}>(
    "SELECT generation::text,reservation_uuid FROM current_ticket_ownership WHERE primary_order_uuid=$1 AND owner_user_id=$2 AND owner_wallet=$3",
    [orderId, owner.userId, owner.address.toLowerCase()],
  )).rows;
  proof(r.length === 1 && r[0].generation === generation);
  const pref = await preference(db, {
    id: orderId, owner_user_id: owner.userId, owner_wallet: owner.address.toLowerCase() as Address,
    generation, reservation_uuid: r[0].reservation_uuid,
  });
  return supportSelections(pref.assistance_mask);
}

// Proof only: no assistance, pricing or seller-history payload is returned to the admission API.
export async function verifyAdmissionOwner(
  db: Pool | PoolClient,
  v: VerifiedTicketRegistry,
  registry: ReturnType<typeof resaleProofRegistry>,
  owner: Pick<AuthenticatedUser, "userId" | "address">,
  orderId: string,
  generation: string,
) {
  const locked = await db.query(
    "SELECT id FROM primary_orders WHERE id=$1 AND status='ISSUED' AND EXISTS (SELECT 1 FROM current_ticket_ownership c WHERE c.primary_order_uuid=primary_orders.id AND c.owner_user_id=$2 AND c.owner_wallet=$3) FOR UPDATE",
    [orderId, owner.userId, owner.address.toLowerCase()],
  );
  if (!locked.rowCount) throw new EventError(404, "Current ticket not found");
  const rows = (
    await db.query<Row>(`${select} AND o.id=$4`, [
      owner.userId,
      owner.address.toLowerCase(),
      v.tickets.map((t) => t.id),
      orderId,
    ])
  ).rows;
  if (rows.length !== 1) throw new EventError(404, "Current ticket not found");
  const row = rows[0];
  if (row.generation !== generation) throw new EventError(409, "Ownership changed; reload your ticket");
  const proof = await verify(db, v, registry, row, owner);
  if (!proof) throw new EventError(404, "Current ticket not found");
  return {
    eventUuid: row.event_uuid,
    managerUuid: row.manager_uuid,
    ticketDeploymentUuid: row.ticket_deployment_uuid,
    tokenId: proof.ticket.tokenId,
    holder: proof.ticket.holder,
    state: proof.ticket.state,
    benefitsMask: proof.ticket.benefitsMask,
    consumedBenefitsMask: proof.ticket.consumedBenefitsMask,
    eventId: proof.ticket.eventId,
  };
}
