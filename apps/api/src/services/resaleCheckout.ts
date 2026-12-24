import { getOperationalGasPrice, estimateOperationalGas } from "../blockchain/gasPricing.js";
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { encodeFunctionData } from "viem";
import type { Address, Hex } from "viem";
import { readSession } from "../auth/session.js";
import { publicClient } from "../blockchain/client.js";
import { SETTLER } from "../blockchain/resaleDeployments.js";
import {
  equalHex,
  parseIntent,
  requireIntent,
  RESALE_CHAIN_ID,
} from "../blockchain/resaleIntents.js";
import type { ResaleActor } from "./resaleAuthorization.js";
import { localMockOnly } from "./sellerListings.js";
import {
  verifyCheckoutListing,
  assertCheckoutHead,
} from "./publicResaleCatalogue.js";
import type { CheckoutProof } from "./publicResaleCatalogue.js";
import {
  reserveSchema,
  holdSchema,
  paymentSchema,
  settlementAbi,
  orderHash,
  quoteHash,
  assistanceMask,
  decision,
  feeConfig,
  settlementFee,
} from "./resaleCheckoutPolicy.js";

type Db = Pool | PoolClient;
type Actor = ResaleActor;
type Hold = {
  id: string;
  listing_uuid: string;
  actor_user_id: string;
  actor_wallet: Address;
  status: string;
  expires_at: Date;
  live: boolean;
  listing_status: string;
  seller_user_id: string;
  seller_wallet: Address;
  price_minor: string;
  listing_hash: Hex;
  marketplace_uuid: string;
  order_hash: Hex | null;
};
type Quote = {
  id: string;
  price_minor: string;
  gas_units: string;
  gas_price_wei: string;
  eth_eur_minor: string;
  buffer_bps: number;
  admin_minor: string;
  listing_allocation_minor: string;
  gas_fee_minor: string;
  total_minor: string;
  expires_at: Date;
  block_number: string;
  block_hash: Hex;
  live: boolean;
};
type Payment = {
  quote_uuid: string;
  amount_minor: string;
  decision: "CAPTURED" | "DECLINED";
  mock_reference: string;
  needs_mask: number | null;
};
export async function recheck(db: Db, a: Actor, token: unknown) {
  localMockOnly();
  const u = await readSession(db, token);
  requireIntent(
    u &&
      u.userId === a.userId &&
      equalHex(u.address, a.address) &&
      u.chainId === RESALE_CHAIN_ID &&
      u.roles.includes("CUSTOMER"),
    "Session expired or wallet changed",
    401,
  );
  requireIntent(
    (
      await db.query("SELECT resale_active_customer($1,$2) AS active", [
        a.userId,
        a.address.toLowerCase(),
      ])
    ).rows[0].active,
    "Customer is not eligible",
    403,
  );
}
export async function tx<T>(
  pool: Pool,
  a: Actor,
  token: unknown,
  fn: (db: PoolClient) => Promise<T>,
) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SET LOCAL lock_timeout='5s'");
    await db.query("SET LOCAL statement_timeout='5s'");
    await recheck(db, a, token);
    const value = await fn(db);
    await recheck(db, a, token);
    await db.query("COMMIT");
    return value;
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  } finally {
    db.release();
  }
}
const own = ["r.actor_user_id=$2", "r.actor_wallet=$3", "r.kind='BUY'"].join(
  " AND ",
);
const holdSelect = `SELECT r.id,r.listing_uuid,r.actor_user_id,r.actor_wallet,r.status,r.expires_at,
  r.expires_at>clock_timestamp() AS live,l.status AS listing_status,l.seller_user_id,l.seller_wallet,
  l.price_minor::text,l.listing_hash,l.marketplace_uuid,o.order_hash FROM resale_reservations r
  JOIN resale_listings l ON l.id=r.listing_uuid LEFT JOIN resale_orders o ON o.reservation_uuid=r.id`;
async function hold(db: Db, a: Actor, id: string, lock = false) {
  const args = [id, a.userId, a.address.toLowerCase()];
  if (lock) {
    // authorize before locking, then always acquire parent listing first.
    const exists = (
      await db.query(
        `SELECT r.id FROM resale_reservations r WHERE r.id=$1 AND ${own}`,
        args,
      )
    ).rows[0];
    requireIntent(exists, "Reservation not found", 404);
    await db.query("SELECT resale_lock_hold($1)", [id]);
  }
  const r = (
    await db.query<Hold>(holdSelect + ` WHERE r.id=$1 AND ${own}`, args)
  ).rows[0];
  requireIntent(r, "Reservation not found", 404);
  return r;
}
async function liveHold(db: Db, r: Hold) {
  requireIntent(
    r.status === "HELD" &&
      r.live &&
      r.listing_status === "ACTIVE" &&
      r.order_hash,
    "Reservation is no longer available",
  );
  requireIntent(
    (
      await db.query("SELECT resale_active_customer($1,$2) AS active", [
        r.seller_user_id,
        r.seller_wallet,
      ])
    ).rows[0].active,
    "Seller no longer eligible",
  );
}
async function payment(db: Db, id: string) {
  return (
    await db.query<Payment>(
      `SELECT p.quote_uuid,p.amount_minor::text,p.decision,p.mock_reference,s.needs_mask
    FROM resale_mock_payments p LEFT JOIN resale_pending_assistance s ON s.reservation_uuid=p.reservation_uuid WHERE p.reservation_uuid=$1`,
      [id],
    )
  ).rows[0];
}
async function quote(db: Db, id: string, quoteId?: string) {
  return (
    await db.query<Quote>(
      `SELECT q.*,q.expires_at>clock_timestamp() AS live FROM resale_fee_quotes q
    WHERE reservation_uuid=$1 AND ($2::uuid IS NULL OR id=$2) ORDER BY created_at DESC,id DESC LIMIT 1`,
      [id, quoteId ?? null],
    )
  ).rows[0];
}
function quoteView(q: Quote) {
  return {
    id: q.id,
    priceMinor: q.price_minor,
    gasUnits: q.gas_units,
    gasPriceWei: q.gas_price_wei,
    gasFeeMinor: q.gas_fee_minor,
    listingAllocationMinor: q.listing_allocation_minor,
    adminMinor: q.admin_minor,
    managementFeeMinor: String(
      BigInt(q.gas_fee_minor) +
        BigInt(q.admin_minor) +
        BigInt(q.listing_allocation_minor),
    ),
    totalMinor: q.total_minor,
    currency: "EUR" as const,
    expiresAt: q.expires_at.toISOString(),
    live: q.live,
  };
}
async function view(db: Db, r: Hold) {
  const p = await payment(db, r.id);
  const q = await quote(db, r.id, p?.quote_uuid);
  const t = (
    await db.query<{
      title: string;
      venue: string;
      category: string;
      variant: string;
      section_code: string | null;
      row_label: string | null;
      seat_label: string | null;
    }>(
      `
    SELECT e.title,e.venue,c.name AS category,m.variant,s.section_code,s.row_label,s.seat_label FROM resale_listings l
    JOIN resale_marketplaces m ON m.id=l.marketplace_uuid JOIN primary_orders o ON o.id=l.primary_order_uuid
    JOIN events e ON e.id=o.event_uuid JOIN ticket_categories c ON c.id=o.category_uuid
    LEFT JOIN event_seat_inventory s ON s.id=o.seat_uuid WHERE l.id=$1`,
      [r.listing_uuid],
    )
  ).rows[0];
  requireIntent(t, "Recorded ticket details unavailable", 503);
  return {
    id: r.id,
    listingId: r.listing_uuid,
    status: r.status === "HELD" && !r.live ? "EXPIRED" : r.status,
    expiresAt: r.expires_at.toISOString(),
    priceMinor: r.price_minor,
    ticket: {
      title: t.title,
      venue: t.venue,
      category: t.category,
      variant: t.variant,
      seat:
        t.seat_label === null
          ? null
          : { section: t.section_code, row: t.row_label, label: t.seat_label },
    },
    quote: q ? quoteView(q) : null,
    payment: p
      ? {
          decision: p.decision,
          reference: p.mock_reference,
          amountMinor: p.amount_minor,
          assistanceRequested: (p.needs_mask ?? 0) > 0,
        }
      : null,
  };
}
async function proofFor(pool: Pool, r: Hold) {
  const p = await verifyCheckoutListing(pool, r.listing_uuid, r.id);
  requireIntent(p, "Listing no longer verified or available");
  return p;
}
async function matchProof(db: PoolClient, r: Hold, p: CheckoutProof) {
  await liveHold(db, r);
  requireIntent(
    p.listing.id === r.listing_uuid &&
      p.market.id === r.marketplace_uuid &&
      equalHex(p.listingHash, r.listing_hash) &&
      p.listing.priceMinor === r.price_minor &&
      p.sellerUserId === r.seller_user_id &&
      equalHex(p.sellerWallet, r.seller_wallet),
    "Listing terms changed",
  );
  await assertCheckoutHead(p, db);
}
// Cleanup has no effect on existing signed bytes; the SQL function refuses unresolved attempts.
// BUY and CANCEL share the same exclusive hold.
export async function cleanup(db: Db, listingId: string) {
  await db.query(
    `SELECT expire_resale_listing(l.id) FROM resale_listings l WHERE l.id=$1
    AND l.status='ACTIVE' AND EXISTS(SELECT 1 FROM resale_reservations r WHERE r.listing_uuid=l.id
      AND r.status IN ('HELD','CAPTURED') AND (r.expires_at<=clock_timestamp()
      OR (r.status='CAPTURED' AND EXISTS(SELECT 1 FROM resale_cancellations c
      WHERE c.reservation_uuid=r.id AND c.signature_deadline<=clock_timestamp()))))`,
    [listingId],
  );
}
export async function resaleCheckoutStatus(
  pool: Pool,
  a: Actor,
  token: unknown,
  listingId: string,
) {
  return tx(pool, a, token, async (db) => {
    const r = (
      await db.query<Hold>(
        holdSelect +
          ` WHERE r.listing_uuid=$1 AND ${own} ORDER BY r.created_at DESC LIMIT 1`,
        [listingId, a.userId, a.address.toLowerCase()],
      )
    ).rows[0];
    return { reservation: r ? await view(db, r) : null };
  });
}
export async function reserveResale(
  pool: Pool,
  a: Actor,
  token: unknown,
  raw: unknown,
) {
  const b = parseIntent(reserveSchema, raw);
  await recheck(pool, a, token);
  // Idempotency: retry after response loss, including after payment, never starts a second purchase.
  async function replay(db: Db) {
    const row = (
      await db.query<Hold>(holdSelect + ` WHERE r.request_key=$1 AND ${own}`, [
        b.requestKey,
        a.userId,
        a.address.toLowerCase(),
      ])
    ).rows[0];
    if (row)
      requireIntent(
        row.listing_uuid === b.listingId,
        "Request key already used for another listing",
      );
    return row;
  }
  await cleanup(pool, b.listingId);
  const existing = await replay(pool);
  if (existing) {
    const result = await view(pool, existing);
    await recheck(pool, a, token);
    return result;
  }
  const p = await verifyCheckoutListing(pool, b.listingId);
  // A second tab with a different key may resume its own live hold.
  if (!p) {
    const ownHold = await resaleCheckoutStatus(pool, a, token, b.listingId);
    requireIntent(
      ownHold.reservation?.status === "HELD" ||
        ownHold.reservation?.status === "CAPTURED",
      "Listing is unavailable or already reserved",
    );
    return ownHold.reservation;
  }
  requireIntent(
    p.sellerUserId !== a.userId && !equalHex(p.sellerWallet, a.address),
    "You cannot purchase your own listing",
    403,
  );
  return tx(pool, a, token, async (db) => {
    await db.query("SELECT id FROM resale_listings WHERE id=$1 FOR UPDATE", [
      b.listingId,
    ]);
    const old = await replay(db);
    if (old) return view(db, old);
    const l = (
      await db.query(
        `SELECT * FROM resale_listings WHERE id=$1 AND status='ACTIVE' AND expires_at>clock_timestamp()
      AND resale_active_customer(seller_user_id,seller_wallet)
      AND NOT EXISTS(SELECT 1 FROM resale_transaction_attempts WHERE listing_uuid=$1 AND status='SIGNED')`,
        [b.listingId],
      )
    ).rows[0];
    requireIntent(
      l &&
        l.marketplace_uuid === p.market.id &&
        equalHex(l.listing_hash, p.listingHash) &&
        l.price_minor === p.listing.priceMinor,
      "Listing changed",
    );
    const mine = (
      await db.query<Hold>(
        holdSelect +
          ` WHERE r.listing_uuid=$1 AND ${own} AND (r.status='CAPTURED' OR (r.status='HELD' AND r.expires_at>clock_timestamp()))`,
        [b.listingId, a.userId, a.address.toLowerCase()],
      )
    ).rows[0];
    if (mine) return view(db, mine);
    await assertCheckoutHead(p, db);
    const id = randomUUID();
    await db.query(
      `INSERT INTO resale_reservations(id,listing_uuid,kind,actor_user_id,actor_wallet,request_key,expires_at)
      SELECT $1,id,'BUY',$2,$3,$4,least(expires_at,clock_timestamp()+interval '299 seconds') FROM resale_listings WHERE id=$5`,
      [id, a.userId, a.address.toLowerCase(), b.requestKey, b.listingId],
    );
    await db.query(
      "INSERT INTO resale_orders(reservation_uuid,order_hash) VALUES($1,$2)",
      [id, orderHash(id)],
    );
    return view(db, await hold(db, a, id));
  });
}
export async function quoteResale(
  pool: Pool,
  a: Actor,
  token: unknown,
  raw: unknown,
) {
  const b = parseIntent(holdSchema, raw);
  await recheck(pool, a, token);
  const r = await hold(pool, a, b.reservationId);
  await liveHold(pool, r);
  const p = await proofFor(pool, r);
  const cfg = feeConfig();
  const data = encodeFunctionData({
    abi: settlementAbi,
    functionName: "settleResaleOrder",
    args: [r.order_hash!, r.listing_hash, a.address, BigInt(r.price_minor)],
  });
  const [gas, price] = await Promise.all([
    estimateOperationalGas({
      account: SETTLER,
      to: p.market.contract_address,
      data,
      value: 0n,
    }),
    getOperationalGasPrice(),
  ]);
  const expectedGas = settlementFee(gas, price, cfg.rate, cfg.buffer);
  return tx(pool, a, token, async (db) => {
    const locked = await hold(db, a, r.id, true);
    await matchProof(db, locked, p);
    const allocation = (
      await db.query<{ cost_minor: string }>(
        `SELECT g.cost_minor::text FROM platform_gas_ledger g JOIN resale_transaction_attempts at ON at.id=g.attempt_uuid
      WHERE at.listing_uuid=$1 AND at.operation='LIST' AND at.status='CONFIRMED'`,
        [r.listing_uuid],
      )
    ).rows[0];
    requireIntent(allocation, "Listing gas ledger unavailable", 503);
    const id = randomUUID();
    await db.query(
      `INSERT INTO resale_fee_quotes(id,reservation_uuid,quote_hash,price_minor,gas_units,gas_price_wei,eth_eur_minor,buffer_bps,admin_minor,listing_allocation_minor,block_number,block_hash,expires_at)
      SELECT $1,r.id,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,least(r.expires_at,clock_timestamp()+interval '119 seconds') FROM resale_reservations r WHERE r.id=$12`,
      [
        id,
        quoteHash(id),
        r.price_minor,
        String(gas),
        String(price),
        String(cfg.rate),
        String(cfg.buffer),
        String(cfg.admin),
        allocation.cost_minor,
        String(p.blockNumber),
        p.blockHash,
        r.id,
      ],
    );
    const q = await quote(db, r.id, id);
    requireIntent(
      q &&
        BigInt(q.gas_fee_minor) === expectedGas &&
        BigInt(q.total_minor) > 0n,
      "Invalid computed quote",
      503,
    );
    return quoteView(q);
  });
}
export async function payResale(
  pool: Pool,
  a: Actor,
  token: unknown,
  raw: unknown,
) {
  const b = parseIntent(paymentSchema, raw),
    outcome = decision(b.scenario),
    mask = assistanceMask(b.assistance);
  await recheck(pool, a, token);
  const r = await hold(pool, a, b.reservationId);
  async function replay(db: Db, locked: Hold) {
    const prior = await payment(db, locked.id);
    if (!prior) return null;
    requireIntent(
      prior.quote_uuid === b.quoteId &&
        prior.amount_minor === b.totalMinor &&
        prior.decision === outcome &&
        (outcome === "DECLINED" || prior.needs_mask === mask),
      "Payment already decided with different terms",
    );
    return view(db, locked);
  }
  const prior = await replay(pool, r);
  if (prior) {
    await recheck(pool, a, token);
    return prior;
  }
  await liveHold(pool, r);
  let p: CheckoutProof;
  try {
    p = await proofFor(pool, r);
  } catch (e) {
    // Another exact request may have committed between the first read and chain verification.
    const current = await hold(pool, a, r.id);
    const committed = await replay(pool, current);
    if (committed) {
      await recheck(pool, a, token);
      return committed;
    }
    throw e;
  }
  return tx(pool, a, token, async (db) => {
    const locked = await hold(db, a, r.id, true);
    const again = await replay(db, locked);
    if (again) return again;
    await matchProof(db, locked, p);
    const q = await quote(db, r.id, b.quoteId);
    requireIntent(
      q?.live &&
        q.total_minor === b.totalMinor &&
        q.price_minor === locked.price_minor,
      "Quote has expired or total changed; request a new quote",
    );
    // Confirm quote is canonical and from this active chain generation.
    requireIntent(
      BigInt(q.block_number) <= p.blockNumber &&
        equalHex(
          (await publicClient.getBlock({ blockNumber: BigInt(q.block_number) }))
            .hash,
          q.block_hash,
        ),
      "Quote chain changed; request a new quote",
    );
    await assertCheckoutHead(p, db);
    requireIntent(
      outcome === "DECLINED" ||
        (
          await db.query(
            "SELECT expires_at>clock_timestamp()+interval '15 seconds' AS safe FROM resale_reservations WHERE id=$1",
            [r.id],
          )
        ).rows[0].safe,
      "Too little reservation time remains; reserve again",
    );
    await db.query(
      "INSERT INTO resale_mock_payments(reservation_uuid,quote_uuid,mock_reference,decision,amount_minor) VALUES($1,$2,$3,$4,$5)",
      [r.id, q.id, randomUUID(), outcome, q.total_minor],
    );
    if (outcome === "CAPTURED")
      await db.query(
        "INSERT INTO resale_pending_assistance(reservation_uuid,needs_mask) VALUES($1,$2)",
        [r.id, mask],
      );
    return view(db, await hold(db, a, r.id));
  });
}
