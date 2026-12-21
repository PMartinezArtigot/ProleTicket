import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { readSession } from "../auth/session.js";
import type { AuthenticatedUser } from "../auth/session.js";
import { publicClient } from "../blockchain/client.js";
import {
  equalHex,
  listRequestSchema,
  signedListSchema,
  parseIntent,
  requireIntent,
  walletSchema,
  uuidSchema,
  RESALE_CHAIN_ID,
} from "../blockchain/resaleIntents.js";
import {
  inspectListingEligibility,
  prepareListingAuthorization,
  verifyListingAuthorization,
} from "./resaleAuthorization.js";
import type { ResaleActor } from "./resaleAuthorization.js";

export const listingSubmissionSchema = signedListSchema.extend({ requestKey: uuidSchema }).strict();
export const eligibilitySchema = z.object({ primaryOrderId: uuidSchema }).strict();
export const listingHistoryQuery = z.object({ after: uuidSchema.optional() }).strict();
export type ListingSubmission = z.output<typeof listingSubmissionSchema>;
type Db = Pool | PoolClient;
type Verifier = typeof verifyListingAuthorization;

export function localMockOnly() {
  requireIntent(
    process.env.NODE_ENV === "development" && process.env.MOCK_PAYMENTS_ONLY === "true",
    "Seller listing service is available only in the local mock development environment",
    503,
  );
}
export function trustedActor(a: AuthenticatedUser): ResaleActor {
  requireIntent(
    a.chainId === RESALE_CHAIN_ID && a.roles.includes("CUSTOMER"),
    "Connect and sign in as a local customer",
    403,
  );
  return {
    userId: parseIntent(uuidSchema, a.userId),
    address: parseIntent(walletSchema, a.address),
    chainId: a.chainId,
    roles: a.roles,
  };
}
async function recheck(db: Db, a: ResaleActor, token: unknown) {
  const u = await readSession(db, token);
  requireIntent(
    u &&
      u.userId === a.userId &&
      equalHex(u.address, a.address) &&
      u.chainId === RESALE_CHAIN_ID &&
      u.roles.includes("CUSTOMER"),
    "Session changed or expired; sign in again",
    401,
  );
  const r = await db.query<{ active: boolean }>("SELECT resale_active_customer($1,$2) AS active", [
    a.userId,
    a.address.toLowerCase(),
  ]);
  requireIntent(r.rows[0]?.active, "Customer or wallet is no longer eligible", 403);
}
async function transact<T>(pool: Pool, a: ResaleActor, token: unknown, fn: (db: PoolClient) => Promise<T>) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SET LOCAL lock_timeout='5s'");
    await db.query("SET LOCAL statement_timeout='5s'");
    await recheck(db, a, token);
    const result = await fn(db);
    await recheck(db, a, token);
    await db.query("COMMIT");
    return result;
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  } finally {
    db.release();
  }
}

// Only expired, unsigned PENDING registrations are cleaned up here.
// Active listings, holds, captured payments and signed attempts belong to later reconciliation.
async function expireOwnUnsigned(pool: Pool, a: ResaleActor, token: unknown, primaryOrderId: string) {
  return transact(pool, a, token, async (db) => {
    await db.query(
      `UPDATE resale_listings l SET status='EXPIRED'
      WHERE l.primary_order_uuid=$1 AND l.seller_user_id=$2 AND l.seller_wallet=$3
      AND l.status='PENDING' AND l.signature_deadline<=clock_timestamp()
      AND NOT EXISTS(SELECT 1 FROM resale_transaction_attempts t WHERE t.listing_uuid=l.id)`,
      [primaryOrderId, a.userId, a.address.toLowerCase()],
    );
  });
}

export async function listingEligibility(pool: Pool, a: ResaleActor, token: unknown, raw: unknown) {
  localMockOnly();
  const r = parseIntent(eligibilitySchema, raw);
  await expireOwnUnsigned(pool, a, token, r.primaryOrderId);
  const result = await inspectListingEligibility(pool, a, r.primaryOrderId);
  await recheck(pool, a, token);
  return result;
}
export async function prepareSellerListing(pool: Pool, a: ResaleActor, token: unknown, raw: unknown) {
  localMockOnly();
  const r = parseIntent(listRequestSchema, raw);
  await expireOwnUnsigned(pool, a, token, r.primaryOrderId);
  const result = await prepareListingAuthorization(pool, a, r);
  await recheck(pool, a, token);
  return result;
}

export type ListingStatus = "PENDING" | "ACTIVE" | "FAILED" | "FILLED" | "CANCELLED" | "EXPIRED";
type Row = {
  id: string;
  primary_order_uuid: string;
  marketplace_uuid: string;
  deployment_key: string;
  token_id: string;
  variant: "ERC721" | "ERC1155";
  ticket_address: string;
  request_key: string;
  listing_hash: string;
  price_minor: string;
  intent_nonce: string;
  signature: string;
  signature_deadline_seconds: string;
  expires_seconds: string;
  created_at: Date;
  status: ListingStatus;
  unresolved: boolean;
  deadline_passed: boolean;
  expiry_passed: boolean;
};
const projection = `SELECT l.id,l.owner_generation::text AS generation,l.primary_order_uuid,l.marketplace_uuid,m.deployment_key,l.token_id::text,
  m.variant,m.ticket_address,l.request_key,l.listing_hash,l.price_minor::text,l.intent_nonce::text,l.signature,
  extract(epoch FROM l.signature_deadline)::bigint::text AS signature_deadline_seconds,
  extract(epoch FROM l.expires_at)::bigint::text AS expires_seconds,l.created_at,l.status,
  EXISTS(SELECT 1 FROM resale_transaction_attempts t WHERE t.listing_uuid=l.id AND t.status='SIGNED') AS unresolved,
  l.signature_deadline<=clock_timestamp() AS deadline_passed,l.expires_at<=clock_timestamp() AS expiry_passed
  FROM resale_listings l JOIN resale_marketplaces m ON m.id=l.marketplace_uuid`;
export function publicListing(r: Row) {
  const registration = r.unresolved
    ? "RECONCILE"
    : r.status === "PENDING"
      ? r.deadline_passed
        ? "AUTHORIZATION_EXPIRED"
        : "AWAITING_RELAY"
      : r.status === "ACTIVE" && r.expiry_passed
        ? "EXPIRY_AWAITING_RECONCILIATION"
        : r.status;
  return {
    id: r.id,
    primaryOrderId: r.primary_order_uuid,
    marketplaceId: r.marketplace_uuid,
    tokenId: r.token_id,
    variant: r.variant,
    ticketAddress: r.ticket_address,
    requestKey: r.request_key,
    listingHash: r.listing_hash,
    priceMinor: r.price_minor,
    signatureDeadline: r.signature_deadline_seconds,
    expiresAt: r.expires_seconds,
    createdAt: r.created_at.toISOString(),
    status: r.status,
    registration,
    currency: "EUR" as const,
  };
}
export function sameSubmission(r: Row, b: ListingSubmission) {
  return (
    r.primary_order_uuid === b.primaryOrderId &&
    r.marketplace_uuid === b.marketplaceId &&
    equalHex(r.deployment_key, b.deploymentKey) &&
    r.request_key === b.requestKey &&
    r.price_minor === b.priceMinor &&
    r.intent_nonce === b.nonce &&
    r.signature_deadline_seconds === b.deadline &&
    r.expires_seconds === b.expiresAt &&
    equalHex(r.signature, b.signature)
  );
}
async function replay(db: Db, a: ResaleActor, b: ListingSubmission) {
  const r = (
    await db.query<Row>(
      projection + ` WHERE l.seller_user_id=$1 AND l.seller_wallet=$2 AND l.request_key=$3`,
      [a.userId, a.address.toLowerCase(), b.requestKey],
    )
  ).rows[0];
  if (!r) return null;
  requireIntent(sameSubmission(r, b), "Request key already belongs to different signed listing terms");
  return publicListing(r);
}
// A ticket's previous purchase can refer to a FILLED listing. Only a separate,
// current seller listing can be managed. Resolve the visible tickets in one read,
// independent of the history cursor and of the public catalogue's hold filter.
export async function ticketSellerListings(
  db: Db,
  actor: Pick<AuthenticatedUser, "userId" | "address">,
  tickets: readonly { orderId: string; ownerGeneration: string; tokenId: string; contractAddress: string }[],
) {
  const result = new Map<string, ReturnType<typeof publicListing>>();
  if (!tickets.length || process.env.NODE_ENV !== "development" || process.env.MOCK_PAYMENTS_ONLY !== "true")
    return result;
  const rows = (
    await db.query<Row & { generation: string }>(
      projection +
        ` JOIN primary_orders o ON o.id=l.primary_order_uuid AND o.ticket_deployment_uuid=m.ticket_deployment_uuid
        JOIN current_ticket_ownership curr ON curr.primary_order_uuid=l.primary_order_uuid
          AND curr.owner_user_id=l.seller_user_id AND curr.owner_wallet=l.seller_wallet
          AND curr.generation=l.owner_generation
        WHERE l.seller_user_id=$1 AND l.seller_wallet=$2
          AND l.primary_order_uuid=ANY($3::uuid[]) AND l.status IN ('PENDING','ACTIVE')`,
      [actor.userId, actor.address.toLowerCase(), tickets.map((t) => t.orderId)],
    )
  ).rows;
  for (const row of rows) {
    const t = tickets.find((x) => x.orderId === row.primary_order_uuid);
    if (
      t &&
      t.ownerGeneration === row.generation &&
      t.tokenId === row.token_id &&
      equalHex(t.contractAddress, row.ticket_address) &&
      (row.status === "PENDING" || row.status === "ACTIVE")
    ) {
      result.set(t.orderId, publicListing(row));
    }
  }
  return result;
}

export async function sellerListingHistory(pool: Pool, a: ResaleActor, token: unknown, raw: unknown) {
  localMockOnly();
  const q = parseIntent(listingHistoryQuery, raw);
  await recheck(pool, a, token);
  const rows = (
    await pool.query<Row>(
      projection +
        ` WHERE l.seller_user_id=$1 AND l.seller_wallet=$2
    AND ($3::uuid IS NULL OR l.id>$3::uuid) ORDER BY l.id LIMIT 21`,
      [a.userId, a.address.toLowerCase(), q.after ?? null],
    )
  ).rows;
  await recheck(pool, a, token);
  return {
    listings: rows.slice(0, 20).map(publicListing),
    nextCursor: rows.length === 21 ? rows[19].id : null,
  };
}

export async function submitSellerListing(pool: Pool, a: ResaleActor, token: unknown, raw: unknown) {
  localMockOnly();
  const b = parseIntent(listingSubmissionSchema, raw);
  const { requestKey, ...intent } = b;
  await recheck(pool, a, token);
  const earlier = await replay(pool, a, b);
  if (earlier) {
    await recheck(pool, a, token);
    return { created: false, listing: earlier };
  }
  await expireOwnUnsigned(pool, a, token, b.primaryOrderId);
  let proof: Awaited<ReturnType<Verifier>>;
  try {
    proof = await verifyListingAuthorization(pool, a, intent);
  } catch (e) {
    // Another request may have committed while this one was verifying.
    await recheck(pool, a, token);
    const existing = await replay(pool, a, b);
    if (existing) return { created: false, listing: existing };
    throw e;
  }
  requireIntent(
    proof.primaryOrderId === b.primaryOrderId &&
      proof.marketplaceId === b.marketplaceId &&
      equalHex(proof.deploymentKey, b.deploymentKey) &&
      proof.nonce === b.nonce &&
      proof.deadline === b.deadline &&
      proof.expiresAt === b.expiresAt &&
      proof.priceMinor === b.priceMinor &&
      proof.sellerUserId === a.userId &&
      equalHex(proof.sellerWallet, a.address) &&
      equalHex(proof.signature, b.signature),
    "Verified request identity mismatch",
    503,
  );
  // No RPC calls while holding SQL write locks. The registration worker must verify again.
  const head = await publicClient.getBlock({ blockTag: "latest" });
  requireIntent(
    head.number?.toString() === proof.verifiedBlock && equalHex(head.hash, proof.verifiedBlockHash),
    "Blockchain advanced during authorization; retry the same request",
    503,
  );
  try {
    return await transact(pool, a, token, async (db) => {
      // Serialize reuse of the same seller/request UUID, even across linked wallets.
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        `resale-listing:${a.userId}:${requestKey}`,
      ]);
      const previous = await replay(db, a, b);
      if (previous) return { created: false, listing: previous };
      const r = await db.query<{ id: string }>(
        `INSERT INTO resale_listings
        (marketplace_uuid,primary_order_uuid,token_id,owner_generation,seller_user_id,seller_wallet,request_key,
         listing_hash,price_minor,intent_nonce,signature,signature_deadline,expires_at,verified_block_number,verified_block_hash)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,to_timestamp($12::double precision),to_timestamp($13::double precision),$14,$15)
        RETURNING id`,
        [
          proof.marketplaceId,
          proof.primaryOrderId,
          proof.tokenId,
          proof.ownerGeneration,
          proof.sellerUserId,
          proof.sellerWallet.toLowerCase(),
          requestKey,
          proof.digest,
          proof.priceMinor,
          proof.nonce,
          proof.signature,
          proof.deadline,
          proof.expiresAt,
          proof.verifiedBlock,
          proof.verifiedBlockHash,
        ],
      );
      const row = (
        await db.query<Row>(projection + " WHERE l.id=$1 AND l.seller_user_id=$2 AND l.seller_wallet=$3", [
          r.rows[0].id,
          a.userId,
          a.address.toLowerCase(),
        ])
      ).rows[0];
      requireIntent(row, "Stored listing not found", 503);
      return { created: true, listing: publicListing(row) };
    });
  } catch (e) {
    await recheck(pool, a, token);
    const existing = await replay(pool, a, b);
    if (existing) return { created: false, listing: existing };
    throw e;
  }
}
