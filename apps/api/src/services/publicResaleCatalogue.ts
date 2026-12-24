import { currentSnapshot } from "../blockchain/client.js";
import type { Pool, PoolClient } from "pg";
import { parseAbi, parseEventLogs, zeroHash } from "viem";
import type { Address, Hex } from "viem";
import { publicClient } from "../blockchain/client.js";
import { assertVersionSnapshots } from "../blockchain/deploymentRegistry.js";
import { verifiedResaleRegistry } from "../blockchain/resaleDeploymentRegistry.js";
import { createTicketAdapter, ticketAbi } from "../blockchain/ticketAdapter.js";
import { equalHex, resaleIntentAbi } from "../blockchain/resaleIntents.js";
import {
  listingTransaction,
  checkListingReceipt,
} from "../blockchain/resaleListingPolicy.js";
import type {
  ListingEvidence,
  SignedListingEvidence,
} from "../blockchain/resaleListingPolicy.js";
import {
  PAGE_SIZE,
  cursorFor,
  liveListingMatches,
  publicResaleListing,
} from "./publicResalePolicy.js";
import type {
  PublicResaleListing,
  PublicResaleQuery,
} from "./publicResalePolicy.js";

type Registry = Awaited<ReturnType<typeof verifiedResaleRegistry>>;
const policyAbi = parseAbi([
  "function getPolicy(uint256 eventId) view returns ((address organizer,uint8 status,(uint256 maxSupply,uint256 saleStartsAt,uint256 saleEndsAt,uint256 resaleEndsAt,uint256 admissionStartsAt,uint256 admissionEndsAt) config))",
  "function isValidSeat(uint256 eventId,uint256 categoryId,bytes32 seatKey) view returns (bool)",
  "event EventPublished(uint256 indexed eventId,address indexed organizer)",
]);
interface Row extends SignedListingEvidence {
  id: string;
  marketplace_uuid: string;
  seller_user_id: string;
  ticket_deployment_uuid: string;
  manager_uuid: string;
  deployment_id: string;
  token_id: string;
  seller_wallet: Address;
  listing_hash: Hex;
  price_minor: string;
  intent_nonce: string;
  signature: Hex;
  expires: string;
  deadline: string;
  verified_block_number: string;
  verified_block_hash: Hex;
  receipt_block_number: string;
  receipt_block_hash: Hex;
  gas_used: string;
  effective_gas_price: string;
  log_index: number;
  event_uuid: string;
  category_uuid: string;
  event_id: string;
  category_id: string;
  order_hash: Hex;
  original_wallet: Address;
  issue_hash: Hex;
  issue_block: string;
  issue_block_hash: Hex;
  issue_log_index: number;
  title: string;
  venue: string;
  category_name: string;
  publication_hash: Hex;
  publication_block: string;
  publication_block_hash: Hex;
  face_value_minor: string;
  resale_cap: string;
  benefits_mask: string | number;
  assigned_seating: boolean;
  seat_uuid: string | null;
  seat_key: Hex;
  registered_key: Hex | null;
  section_code: string | null;
  row_label: string | null;
  seat_label: string | null;
  registration_confirmed: boolean | null;
}
export interface PublicResaleReader {
  list(query: PublicResaleQuery): Promise<{
    listings: PublicResaleListing[];
    nextAfter: string | null;
    verifiedBlock: string;
  }>;
  detail(
    id: string,
  ): Promise<{ listing: PublicResaleListing; verifiedBlock: string } | null>;
}
function proof(ok: unknown): asserts ok {
  if (!ok) throw new Error("Resale catalogue evidence mismatch");
}

// SQL is only a candidate index; native contract status and canonical logs are independently checked.
const source = `FROM resale_available_listings available
 JOIN resale_listings l ON l.id=available.id
 JOIN resale_marketplaces m ON m.id=l.marketplace_uuid
 JOIN resale_transaction_attempts a ON a.listing_uuid=l.id AND a.operation='LIST'
   AND a.status='CONFIRMED' AND a.deployment_id=m.deployment_id
 JOIN primary_orders o ON o.id=l.primary_order_uuid AND o.status='ISSUED' AND o.ticket_deployment_uuid=m.ticket_deployment_uuid
 JOIN primary_issuance_attempts i ON i.order_uuid=o.id AND i.ticket_deployment_uuid=o.ticket_deployment_uuid
   AND i.status='CONFIRMED' AND i.token_id=l.token_id
 JOIN ticket_deployments t ON t.id=o.ticket_deployment_uuid
 JOIN events e ON e.id=o.event_uuid AND e.deployment_uuid=t.manager_deployment_uuid AND e.contract_version=2
   AND e.event_id=o.event_id AND e.publication_tx_hash IS NOT NULL
 JOIN ticket_categories c ON c.id=o.category_uuid AND c.event_uuid=e.id AND c.category_id=o.category_id
 LEFT JOIN event_seat_inventory s ON s.id=o.seat_uuid AND s.event_uuid=e.id AND s.category_uuid=c.id
 LEFT JOIN LATERAL (SELECT h.buyer_user_id,h.buyer_wallet,h.generation FROM resale_ownership_history h
   WHERE h.primary_order_uuid=o.id ORDER BY generation DESC LIMIT 1) h ON true
 WHERE m.id=ANY($1::uuid[]) AND resale_active_customer(l.seller_user_id,l.seller_wallet)
 AND l.seller_user_id=coalesce(h.buyer_user_id,o.customer_user_id)
 AND l.seller_wallet=coalesce(h.buyer_wallet,o.customer_wallet)::text
 AND l.owner_generation=coalesce(h.generation,0)
 AND NOT EXISTS(SELECT 1 FROM resale_transaction_attempts p WHERE p.listing_uuid=l.id AND p.status='SIGNED')`;
const select = `SELECT l.id,l.marketplace_uuid,l.seller_user_id,l.token_id::text,l.seller_wallet,l.listing_hash,l.price_minor::text,l.intent_nonce::text,
 l.signature,extract(epoch FROM l.expires_at)::bigint::text AS expires,
 extract(epoch FROM l.signature_deadline)::bigint::text AS deadline,l.verified_block_number::text,l.verified_block_hash,
 a.deployment_id,a.signer,a.nonce::text,a.transaction_hash,a.signed_transaction,a.gas_limit::text,a.gas_price_wei::text,
 a.receipt_block_number::text,a.receipt_block_hash,a.gas_used::text,a.effective_gas_price::text,a.log_index,
 o.ticket_deployment_uuid,t.manager_deployment_uuid AS manager_uuid,o.event_uuid,o.category_uuid,o.event_id::text,o.category_id::text,
 o.order_hash,o.customer_wallet AS original_wallet,o.seat_uuid,o.seat_key,o.face_value_minor::text,
 i.transaction_hash AS issue_hash,i.receipt_block_number::text AS issue_block,i.receipt_block_hash AS issue_block_hash,i.log_index AS issue_log_index,
 e.title,e.venue,c.name AS category_name,e.publication_tx_hash AS publication_hash,e.publication_block_number::text AS publication_block,e.publication_block_hash,
 c.max_resale_price_minor::text AS resale_cap,c.benefits_mask,c.assigned_seating,
 s.seat_key AS registered_key,s.section_code,s.row_label,s.seat_label,s.registration_confirmed
 ${source}`;
async function clock(pool: Pool | PoolClient) {
  return BigInt(
    (
      await pool.query<{ seconds: string }>(
        "SELECT floor(extract(epoch FROM clock_timestamp()))::bigint::text AS seconds",
      )
    ).rows[0].seconds,
  );
}
async function canonical(number: bigint, hash: Hex, max: bigint, min: bigint) {
  proof(number >= min && number <= max);
  proof(
    equalHex((await publicClient.getBlock({ blockNumber: number })).hash, hash),
  );
}
async function verify(
  v: Registry,
  r: Row,
  chainTime: bigint,
  dbTime: bigint,
): Promise<PublicResaleListing | null> {
  const m = v.markets.find((x) => x.id === r.marketplace_uuid);
  proof(
    m &&
      m.deployment_id === r.deployment_id &&
      m.ticket_deployment_uuid === r.ticket_deployment_uuid,
  );
  const a = createTicketAdapter(v.parent, r.manager_uuid);
  proof(
    a.deployment.id === r.ticket_deployment_uuid &&
      equalHex(a.deployment.contract_address, m.ticket_address),
  );
  const managerDep = v.parent.managers.find((d) => d.id === r.manager_uuid);
  proof(
    managerDep &&
      equalHex(
        managerDep.contract_address,
        a.deployment.manager_contract_address,
      ),
  );
  const block = a.blockNumber,
    tokenId = BigInt(r.token_id),
    eventId = BigInt(r.event_id),
    categoryId = BigInt(r.category_id);
  const o = {
    address: m.contract_address,
    abi: resaleIntentAbi,
    blockNumber: block,
  } as const;
  const terms = {
    seller: r.seller_wallet,
    tokenId,
    priceMinor: BigInt(r.price_minor),
    expiresAt: BigInt(r.expires),
    listingHash: r.listing_hash,
    intentNonce: BigInt(r.intent_nonce),
  };
  const [listing, latest, nonce] = await Promise.all([
    publicClient.readContract({
      ...o,
      functionName: "getListing",
      args: [r.listing_hash],
    }),
    publicClient.readContract({
      ...o,
      functionName: "latestListingId",
      args: [tokenId],
    }),
    publicClient.readContract({
      ...o,
      functionName: "nonces",
      args: [tokenId],
    }),
  ]);
  if (!liveListingMatches(terms, listing, latest, nonce, chainTime, dbTime))
    return null;
  const manager = {
    address: a.deployment.manager_contract_address,
    abi: policyAbi,
    blockNumber: block,
  } as const;
  const [ticket, mapping, policy, validSeat] = await Promise.all([
    a.getTicket(tokenId),
    a.getOrderToken(r.order_hash),
    publicClient.readContract({
      ...manager,
      functionName: "getPolicy",
      args: [eventId],
    }),
    publicClient.readContract({
      ...manager,
      functionName: "isValidSeat",
      args: [eventId, categoryId, r.seat_key],
    }),
  ]);
  if (
    !ticket ||
    ticket.state !== "ISSUED" ||
    ticket.redeemed ||
    !equalHex(ticket.holder, r.seller_wallet) ||
    policy.status !== 1 ||
    dbTime < policy.config.saleStartsAt ||
    dbTime >= policy.config.resaleEndsAt ||
    chainTime < policy.config.saleStartsAt ||
    chainTime >= policy.config.resaleEndsAt
  )
    return null;
  proof(
    mapping === tokenId &&
      ticket.eventId === eventId &&
      ticket.categoryId === categoryId &&
      equalHex(ticket.seatKey, r.seat_key) &&
      ticket.faceValueMinor === BigInt(r.face_value_minor) &&
      ticket.maxResalePriceMinor === BigInt(r.resale_cap) &&
      ticket.benefitsMask === BigInt(r.benefits_mask) &&
      terms.priceMinor <= ticket.maxResalePriceMinor &&
      terms.expiresAt <= policy.config.resaleEndsAt &&
      validSeat,
  );
  const assigned = !equalHex(r.seat_key, zeroHash);
  proof(assigned === r.assigned_seating && assigned === (r.seat_uuid !== null));
  let seat: PublicResaleListing["seat"] = null;
  if (assigned) {
    proof(
      r.registration_confirmed &&
        equalHex(r.registered_key, r.seat_key) &&
        r.section_code &&
        r.row_label &&
        r.seat_label,
    );
    proof((await a.getSeatTicket(eventId, r.seat_key)) === tokenId);
    seat = { section: r.section_code, row: r.row_label, label: r.seat_label };
  }

  // Publication and initial ticket issue must still be canonical.
  const [publication, issue] = await Promise.all([
    publicClient.getTransactionReceipt({ hash: r.publication_hash }),
    publicClient.getTransactionReceipt({ hash: r.issue_hash }),
  ]);
  proof(
    publication.status === "success" &&
      equalHex(publication.to, manager.address) &&
      publication.blockNumber === BigInt(r.publication_block) &&
      equalHex(publication.transactionHash, r.publication_hash) &&
      equalHex(publication.blockHash, r.publication_block_hash),
  );
  const published = parseEventLogs({
    abi: policyAbi,
    eventName: "EventPublished",
    strict: true,
    logs: publication.logs.filter((l) => equalHex(l.address, manager.address)),
  });
  proof(
    published.length === 1 &&
      published[0].args.eventId === eventId &&
      equalHex(published[0].args.organizer, policy.organizer),
  );
  proof(
    issue.status === "success" &&
      equalHex(issue.to, m.ticket_address) &&
      issue.blockNumber === BigInt(r.issue_block) &&
      equalHex(issue.transactionHash, r.issue_hash) &&
      equalHex(issue.blockHash, r.issue_block_hash) &&
      issue.blockNumber >= publication.blockNumber,
  );
  const issued = parseEventLogs({
    abi: ticketAbi,
    eventName: "TicketIssued",
    strict: true,
    logs: issue.logs.filter((l) => equalHex(l.address, m.ticket_address)),
  });
  proof(
    issued.length === 1 &&
      issued[0].logIndex === r.issue_log_index &&
      equalHex(issued[0].args.orderHash, r.order_hash) &&
      issued[0].args.tokenId === tokenId &&
      issued[0].args.eventId === eventId &&
      issued[0].args.categoryId === categoryId &&
      equalHex(issued[0].args.recipient, r.original_wallet) &&
      equalHex(issued[0].args.seatKey, r.seat_key),
  );
  await Promise.all([
    canonical(
      publication.blockNumber,
      r.publication_block_hash,
      block,
      BigInt(managerDep.deployment_block_number),
    ),
    canonical(
      issue.blockNumber,
      r.issue_block_hash,
      block,
      BigInt(a.deployment.deployment_block_number),
    ),
    canonical(
      BigInt(r.verified_block_number),
      r.verified_block_hash,
      block,
      BigInt(m.deployment_block_number),
    ),
  ]);

  // Reuse S3-06's exact EIP-155 signature and event verification, without ever returning private evidence.
  const evidence: ListingEvidence = {
    binding: {
      chainId: m.chain_id,
      marketplace: m.contract_address,
      ticket: m.ticket_address,
      deploymentKey: m.deployment_key,
    },
    intent: {
      seller: terms.seller,
      tokenId,
      priceMinor: terms.priceMinor,
      expiresAt: terms.expiresAt,
      nonce: terms.intentNonce,
      deadline: BigInt(r.deadline),
    },
    signature: r.signature,
    listingHash: r.listing_hash,
  };
  await listingTransaction(evidence, r);
  const [tx, receipt] = await Promise.all([
    publicClient.getTransaction({ hash: r.transaction_hash }),
    publicClient.getTransactionReceipt({ hash: r.transaction_hash }),
  ]);
  proof(
    receipt.blockNumber === BigInt(r.receipt_block_number) &&
      receipt.blockNumber <= block &&
      equalHex(receipt.blockHash, r.receipt_block_hash) &&
      receipt.gasUsed === BigInt(r.gas_used) &&
      receipt.effectiveGasPrice === BigInt(r.effective_gas_price),
  );
  const mined = await publicClient.getBlock({
    blockNumber: receipt.blockNumber,
  });
  const result = checkListingReceipt(
    evidence,
    r,
    tx,
    receipt,
    mined.hash,
    BigInt(r.verified_block_number),
  );
  proof(result.outcome === "CONFIRMED" && result.logIndex === r.log_index);
  return publicResaleListing({
    id: r.id,
    eventId: r.event_uuid,
    categoryId: r.category_uuid,
    title: r.title,
    venue: r.venue,
    category: r.category_name,
    variant: m.variant,
    priceMinor: r.price_minor,
    faceValueMinor: r.face_value_minor,
    expiresAt: r.expires,
    admissionStartsAt: String(policy.config.admissionStartsAt),
    benefitsMask: Number(ticket.benefitsMask & ~ticket.consumedBenefitsMask),
    seat,
  });
}
async function snapshot(pool: Pool, selected?: Registry) {
  const v = selected ?? await verifiedResaleRegistry(pool),
    s = v.parent.versions.v2;
  const block = await publicClient.getBlock({ blockNumber: s.blockNumber });
  proof(equalHex(block.hash, s.blockHash));
  return {
    v,
    ids: v.markets.map((m) => m.id),
    time: block.timestamp,
    wall: await clock(pool),
    verifiedBlock: String(s.blockNumber),
  };
}
async function finish(
  pool: Pool,
  v: Registry,
  ids: string[],
  listings: PublicResaleListing[],
) {
  // Refresh SQL availability after expensive RPC checks, then refuse a changed chain head.
  const current = new Set(
    (
      await pool.query<{ id: string }>(
        `SELECT l.id ${source} AND l.id=ANY($2::uuid[])`,
        [ids, listings.map((x) => x.id)],
      )
    ).rows.map((r) => r.id),
  );
  const wall = await clock(pool);
  await assertVersionSnapshots(v.parent.versions);
  await currentSnapshot(v.parent.versions.v2.blockNumber, v.parent.versions.v2.blockHash);
  return listings.filter(
    (l) => current.has(l.id) && BigInt(l.expiresAt) > wall,
  );
}
export function createPublicResaleReader(pool: Pool): PublicResaleReader {
  return {
    async list(q) {
      const s = await snapshot(pool);
      const rows = (
        await pool.query<Row>(
          `${select}
        AND ($2='' OR strpos(lower(e.title||' '||e.venue),lower($2))>0)
        AND ($3='' OR strpos(lower(c.name),lower($3))>0)
        AND ($4::uuid IS NULL OR e.id=$4) AND ($5::uuid IS NULL OR c.id=$5)
        AND ($6::text IS NULL OR m.variant=$6)
        AND ($7::bigint IS NULL OR l.price_minor >= $7)
        AND ($8::bigint IS NULL OR l.price_minor <= $8)
        AND ($9::bigint IS NULL OR (l.price_minor,l.id)>($9::bigint,$10::uuid))
        ORDER BY l.price_minor,l.id LIMIT $11`,
          [
            s.ids,
            q.q,
            q.category,
            q.eventId ?? null,
            q.categoryId ?? null,
            q.variant ?? null,
            q.minPriceMinor ?? null,
            q.maxPriceMinor ?? null,
            q.after?.price ?? null,
            q.after?.id ?? null,
            PAGE_SIZE + 1,
          ],
        )
      ).rows;
      const candidates = rows.slice(0, PAGE_SIZE),
        listings: PublicResaleListing[] = [];
      for (let i = 0; i < candidates.length; i += 3) {
        const result = await Promise.all(
          candidates.slice(i, i + 3).map((r) => verify(s.v, r, s.time, s.wall)),
        );
        for (const l of result) if (l) listings.push(l);
      }
      return {
        listings: await finish(pool, s.v, s.ids, listings),
        nextAfter:
          rows.length > PAGE_SIZE
            ? cursorFor(candidates[candidates.length - 1])
            : null,
        verifiedBlock: s.verifiedBlock,
      };
    },
    async detail(id) {
      const s = await snapshot(pool);
      const r = (await pool.query<Row>(`${select} AND l.id=$2`, [s.ids, id]))
        .rows[0];
      if (!r) return null;
      const l = await verify(s.v, r, s.time, s.wall);
      if (!l) return null;
      const checked = await finish(pool, s.v, s.ids, [l]);
      return checked[0]
        ? { listing: checked[0], verifiedBlock: s.verifiedBlock }
        : null;
    },
  };
}

// Internal checkout proof. Do not mount this as a public endpoint or serialize its result.
// A held listing is hidden from the catalogue; only its own live BUY hold may replace that filter.
const heldSelect = select.replace(
  "FROM resale_available_listings available\n JOIN resale_listings l ON l.id=available.id",
  "FROM resale_listings l JOIN resale_reservations hold ON hold.listing_uuid=l.id",
);
async function verifyPrivateListing(
  pool: Pool,
  listingId: string,
  holdId?: string,
  captured = false,
  kind: "BUY" | "CANCEL" = "BUY",
  selected?: Registry,
) {
  const s = await snapshot(pool, selected);
  const r = (
    await pool.query<Row>(
      holdId
        ? (captured
            ? heldSelect.replace(
                "AND p.status='SIGNED')",
                "AND p.status='SIGNED' AND NOT (p.operation=hold.kind AND p.reservation_uuid=hold.id))",
              )
            : heldSelect) +
            " AND l.id=$2 AND hold.id=$3 AND hold.kind=$5 AND hold.status=$4 AND hold.expires_at>clock_timestamp() AND l.status='ACTIVE' AND l.expires_at>clock_timestamp()"
        : select + " AND l.id=$2",
      holdId
        ? [s.ids, listingId, holdId, captured ? "CAPTURED" : "HELD", kind]
        : [s.ids, listingId],
    )
  ).rows[0];
  if (!r) return null;
  const listing = await verify(s.v, r, s.time, s.wall);
  if (!listing) return null;
  const market = s.v.markets.find((m) => m.id === r.marketplace_uuid)!;
  return {
    listing,
    market,
    sellerUserId: r.seller_user_id,
    sellerWallet: r.seller_wallet,
    listingHash: r.listing_hash,
    tokenId: r.token_id,
    intentNonce: r.intent_nonce,
    listingBlock: BigInt(r.receipt_block_number),
    blockNumber: s.v.parent.versions.v2.blockNumber,
    blockHash: s.v.parent.versions.v2.blockHash,
  };
}
export function verifyCheckoutListing(
  pool: Pool,
  listingId: string,
  holdId?: string,
) {
  return verifyPrivateListing(pool, listingId, holdId);
}
// Internal settlement only. A matching durable BUY may recheck its own live hold.
export function verifyCapturedResaleListing(
  pool: Pool,
  listingId: string,
  holdId: string,
  selected?: Registry,
) {
  return verifyPrivateListing(pool, listingId, holdId, true, "BUY", selected);
}
export function verifyCancellationListing(
  pool: Pool,
  listingId: string,
  holdId?: string,
  captured = false,
  selected?: Registry,
) {
  return verifyPrivateListing(pool, listingId, holdId, captured, "CANCEL", selected);
}
export type CheckoutProof = NonNullable<
  Awaited<ReturnType<typeof verifyCheckoutListing>>
>;
// Use after the caller has acquired the listing lock and rechecked the hold.
export async function assertCheckoutHead(p: CheckoutProof, db: PoolClient) {
  const head = await currentSnapshot(p.blockNumber, p.blockHash);
  proof(
    BigInt(p.listing.expiresAt) > (await clock(db)) &&
      BigInt(p.listing.expiresAt) > head.timestamp,
  );
}
