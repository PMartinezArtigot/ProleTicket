import { getOperationalGasPrice, estimateOperationalGas } from "../blockchain/gasPricing.js";
import { verifiedResaleRegistry } from "../blockchain/resaleDeploymentRegistry.js";
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { Address, Hex } from "viem";
import { publicClient } from "../blockchain/client.js";
import { RELAYER } from "../blockchain/resaleDeployments.js";
import {
  cancelRequestSchema,
  equalHex,
  parseIntent,
  requireIntent,
} from "../blockchain/resaleIntents.js";
import { MAX_GAS_PRICE } from "../blockchain/resaleListingPolicy.js";
import {
  prepareCancellationAuthorization,
  verifyCancellationAuthorization,
} from "./resaleAuthorization.js";
import type { ResaleActor } from "./resaleAuthorization.js";
import {
  verifyCancellationListing,
  assertCheckoutHead,
} from "./publicResaleCatalogue.js";
import type { CheckoutProof } from "./publicResaleCatalogue.js";
import { cleanup, recheck, tx } from "./resaleCheckout.js";
import {
  reserveSchema,
  holdSchema,
  quoteHash,
  feeConfig,
  decision,
} from "./resaleCheckoutPolicy.js";
import {
  cancellationPaymentSchema,
  cancellationFee,
  cancellationGas,
  CANCELLATION_GAS_BUDGET,
} from "./resaleCancellationPolicy.js";

type Db = Pool | PoolClient;
type Actor = ResaleActor;
type Hold = {
  id: string;
  listing_uuid: string;
  status: string;
  expires_at: Date;
  live: boolean;
  listing_status: string;
  marketplace_uuid: string;
  seller_user_id: string;
  seller_wallet: Address;
  listing_hash: Hex;
  intent_nonce: string;
  listing_expires: Date;
  token_id: string;
  contract_address: Address;
  ticket_address: Address;
  deployment_key: Hex;
  variant: string;
};
type Quote = {
  id: string;
  quote_hash: Hex;
  total_minor: string;
  gas_fee_minor: string;
  gas_units: string;
  gas_price_wei: string;
  eth_eur_minor: string;
  buffer_bps: number;
  price_minor: string;
  admin_minor: string;
  listing_allocation_minor: string;
  block_number: string;
  block_hash: Hex;
  expires_at: Date;
  live: boolean;
};
type Payment = {
  quote_uuid: string;
  amount_minor: string;
  decision: string;
  mock_reference: string;
  signature: Hex;
  intent_nonce: string;
  deadline: string;
  reason: string | null;
};
const own =
  "r.actor_user_id=$2 AND r.actor_wallet=$3 AND r.kind='CANCEL' AND l.seller_user_id=$2 AND l.seller_wallet=$3";
const select = `SELECT r.id,r.listing_uuid,r.status,r.expires_at,r.expires_at>clock_timestamp() AS live,
 l.status AS listing_status,l.marketplace_uuid,l.seller_user_id,l.seller_wallet,l.listing_hash,
 l.intent_nonce::text,l.expires_at AS listing_expires,l.token_id::text,m.contract_address,m.ticket_address,m.deployment_key,m.variant
 FROM resale_reservations r JOIN resale_listings l ON l.id=r.listing_uuid JOIN resale_marketplaces m ON m.id=l.marketplace_uuid`;
const args = (id: string, a: Actor) => [id, a.userId, a.address.toLowerCase()];
async function owner(db: Db, a: Actor, id: string) {
  requireIntent(
    (
      await db.query(
        "SELECT 1 FROM resale_listings WHERE id=$1 AND seller_user_id=$2 AND seller_wallet=$3",
        args(id, a),
      )
    ).rowCount,
    "Listing not found",
    404,
  );
}
async function hold(db: Db, a: Actor, id: string, lock = false) {
  let r = (
    await db.query<Hold>(select + " WHERE r.id=$1 AND " + own, args(id, a))
  ).rows[0];
  requireIntent(r, "Cancellation reservation not found", 404);
  if (lock) {
    await db.query("SELECT resale_lock_hold($1)", [id]);
    r = (
      await db.query<Hold>(select + " WHERE r.id=$1 AND " + own, args(id, a))
    ).rows[0];
    requireIntent(r, "Cancellation reservation not found", 404);
  }
  return r;
}
async function latest(db: Db, a: Actor, id: string) {
  return (
    await db.query<Hold>(
      select +
        " WHERE r.listing_uuid=$1 AND " +
        own +
        " ORDER BY r.created_at DESC,r.id DESC LIMIT 1",
      args(id, a),
    )
  ).rows[0];
}
async function payment(db: Db, id: string) {
  return (
    await db.query<Payment>(
      `SELECT p.quote_uuid,p.amount_minor::text,p.decision,p.mock_reference,
   c.signature,c.intent_nonce::text,extract(epoch FROM c.signature_deadline)::bigint::text AS deadline,v.reason
   FROM resale_mock_payments p JOIN resale_cancellations c ON c.reservation_uuid=p.reservation_uuid
   LEFT JOIN resale_payment_reversals v ON v.reservation_uuid=p.reservation_uuid WHERE p.reservation_uuid=$1`,
      [id],
    )
  ).rows[0];
}
async function quote(db: Db, id: string, q?: string) {
  return (
    await db.query<Quote>(
      "SELECT *,expires_at>clock_timestamp() AS live FROM resale_fee_quotes WHERE reservation_uuid=$1 AND ($2::uuid IS NULL OR id=$2) ORDER BY created_at DESC,id DESC LIMIT 1",
      [id, q ?? null],
    )
  ).rows[0];
}
function quoteView(q: Quote) {
  return {
    id: q.id,
    quoteHash: q.quote_hash,
    totalMinor: q.total_minor,
    gasFeeMinor: q.gas_fee_minor,
    gasUnits: q.gas_units,
    gasPriceWei: q.gas_price_wei,
    expiresAt: q.expires_at.toISOString(),
    live: q.live,
    currency: "EUR",
  };
}
async function view(db: Db, r: Hold) {
  const p = await payment(db, r.id),
    q = await quote(db, r.id, p?.quote_uuid);
  return {
    id: r.id,
    listingId: r.listing_uuid,
    status: r.status === "HELD" && !r.live ? "EXPIRED" : r.status,
    expiresAt: r.expires_at.toISOString(),
    listingStatus: r.listing_status,
    listingHash: r.listing_hash,
    marketplaceId: r.marketplace_uuid,
    marketplaceAddress: r.contract_address,
    ticketAddress: r.ticket_address,
    deploymentKey: r.deployment_key,
    variant: r.variant,
    tokenId: r.token_id,
    nonce: String(BigInt(r.intent_nonce) + 1n),
    quote: q ? quoteView(q) : null,
    payment: p
      ? {
          decision: p.decision,
          reference: p.mock_reference,
          amountMinor: p.amount_minor,
          reversalReason: p.reason,
        }
      : null,
  };
}
function live(r: Hold) {
  requireIntent(
    r.status === "HELD" && r.live && r.listing_status === "ACTIVE",
    "Cancellation hold expired or unavailable",
  );
}
async function proof(pool: Pool, r: Hold, selected?: Awaited<ReturnType<typeof verifiedResaleRegistry>>) {
  const p = await verifyCancellationListing(pool, r.listing_uuid, r.id, false, selected);
  requireIntent(p, "Listing no longer verified or available");
  return p;
}
async function match(db: PoolClient, r: Hold, p: CheckoutProof) {
  live(r);
  requireIntent(
    p.listing.id === r.listing_uuid &&
      p.market.id === r.marketplace_uuid &&
      equalHex(p.listingHash, r.listing_hash) &&
      p.sellerUserId === r.seller_user_id &&
      equalHex(p.sellerWallet, r.seller_wallet) &&
      p.intentNonce === r.intent_nonce,
    "Cancellation listing changed",
  );
  await assertCheckoutHead(p, db);
}
export async function cancellationStatus(
  pool: Pool,
  a: Actor,
  token: unknown,
  id: string,
) {
  return tx(pool, a, token, async (db) => {
    await owner(db, a, id);
    await cleanup(db, id);
    const r = await latest(db, a, id);
    return { reservation: r ? await view(db, r) : null };
  });
}
export async function reserveCancellation(
  pool: Pool,
  a: Actor,
  token: unknown,
  raw: unknown,
) {
  const b = parseIntent(reserveSchema, raw);
  await recheck(pool, a, token);
  await owner(pool, a, b.listingId);
  await cleanup(pool, b.listingId);
  async function replay(db: Db) {
    const r = (
      await db.query<Hold>(
        select + " WHERE r.request_key=$1 AND " + own,
        args(b.requestKey, a),
      )
    ).rows[0];
    if (r)
      requireIntent(r.listing_uuid === b.listingId, "Request key already used");
    return r;
  }
  const old = await replay(pool);
  if (old) {
    const result = await view(pool, old);
    await recheck(pool, a, token);
    return result;
  }
  const existing = await latest(pool, a, b.listingId);
  if (
    existing &&
    (existing.status === "CAPTURED" ||
      (existing.status === "HELD" && existing.live))
  ) {
    const result = await view(pool, existing);
    await recheck(pool, a, token);
    return result;
  }
  const p = await verifyCancellationListing(pool, b.listingId);
  requireIntent(
    p && p.sellerUserId === a.userId && equalHex(p.sellerWallet, a.address),
    "Listing unavailable or reserved by a buyer",
  );
  return tx(pool, a, token, async (db) => {
    await db.query("SELECT id FROM resale_listings WHERE id=$1 FOR UPDATE", [
      b.listingId,
    ]);
    const old = await replay(db);
    if (old) return view(db, old);
    const current = await latest(db, a, b.listingId);
    if (
      current &&
      (current.status === "CAPTURED" ||
        (current.status === "HELD" && current.live))
    )
      return view(db, current);
    requireIntent(
      (
        await db.query(
          `SELECT 1 FROM resale_listings WHERE id=$1 AND seller_user_id=$2 AND seller_wallet=$3
      AND status='ACTIVE' AND expires_at>clock_timestamp() AND listing_hash=$4 AND marketplace_uuid=$5
      AND NOT EXISTS(SELECT 1 FROM resale_transaction_attempts WHERE listing_uuid=$1 AND status='SIGNED')`,
          [...args(b.listingId, a), p.listingHash, p.market.id],
        )
      ).rowCount,
      "Listing changed",
    );
    await assertCheckoutHead(p, db);
    const id = randomUUID();
    await db.query(
      `INSERT INTO resale_reservations(id,listing_uuid,kind,actor_user_id,actor_wallet,request_key,expires_at)
      SELECT $1,id,'CANCEL',$2,$3,$4,least(expires_at,clock_timestamp()+interval '299 seconds') FROM resale_listings WHERE id=$5`,
      [id, a.userId, a.address.toLowerCase(), b.requestKey, b.listingId],
    );
    return view(db, await hold(db, a, id));
  });
}
export async function quoteCancellation(
  pool: Pool,
  a: Actor,
  token: unknown,
  raw: unknown,
) {
  const b = parseIntent(holdSchema, raw);
  await recheck(pool, a, token);
  const r = await hold(pool, a, b.reservationId);
  live(r);
  const p = await proof(pool, r),
    cfg = feeConfig(),
    price = await getOperationalGasPrice();
  requireIntent(
    price > 0n && price <= MAX_GAS_PRICE,
    "Gas price outside local budget",
    503,
  );
  const fee = cancellationFee(price, cfg.rate, cfg.buffer);
  return tx(pool, a, token, async (db) => {
    const locked = await hold(db, a, r.id, true);
    await match(db, locked, p);
    const id = randomUUID();
    await db.query(
      `INSERT INTO resale_fee_quotes(id,reservation_uuid,quote_hash,price_minor,gas_units,gas_price_wei,eth_eur_minor,buffer_bps,admin_minor,listing_allocation_minor,block_number,block_hash,expires_at)
      SELECT $1,id,$2,0,$3,$4,$5,$6,0,0,$7,$8,least(expires_at,clock_timestamp()+interval '119 seconds') FROM resale_reservations WHERE id=$9`,
      [
        id,
        quoteHash(id),
        String(CANCELLATION_GAS_BUDGET),
        String(price),
        String(cfg.rate),
        String(cfg.buffer),
        String(p.blockNumber),
        p.blockHash,
        r.id,
      ],
    );
    const q = await quote(db, r.id, id);
    requireIntent(
      q && BigInt(q.total_minor) === fee && q.total_minor === q.gas_fee_minor,
      "Invalid cancellation fee",
      503,
    );
    return quoteView(q);
  });
}
export async function prepareCancellation(
  pool: Pool,
  a: Actor,
  token: unknown,
  raw: unknown,
) {
  const b = parseIntent(cancelRequestSchema, raw);
  await recheck(pool, a, token);
  const result = await prepareCancellationAuthorization(pool, a, b);
  await recheck(pool, a, token);
  return result;
}
export async function payCancellation(
  pool: Pool,
  a: Actor,
  token: unknown,
  raw: unknown,
) {
  const b = parseIntent(cancellationPaymentSchema, raw),
    outcome = decision(b.scenario);
  const { totalMinor, scenario, accepted, ...signed } = b;
  void scenario;
  void accepted;
  await recheck(pool, a, token);
  const r = await hold(pool, a, b.reservationId);
  async function replay(db: Db, locked: Hold) {
    const prior = await payment(db, locked.id);
    if (!prior) return null;
    requireIntent(
      prior.quote_uuid === b.quoteId &&
        prior.amount_minor === totalMinor &&
        prior.decision === outcome &&
        prior.intent_nonce === b.nonce &&
        prior.deadline === b.deadline &&
        equalHex(prior.signature, b.signature) &&
        locked.marketplace_uuid === b.marketplaceId &&
        equalHex(locked.deployment_key, b.deploymentKey),
      "Payment already decided with different terms",
    );
    return view(db, locked);
  }
  const old = await replay(pool, r);
  if (old) {
    await recheck(pool, a, token);
    return old;
  }
  live(r);
  let p: CheckoutProof,
    consent: Awaited<ReturnType<typeof verifyCancellationAuthorization>>;
  try {
    const selected = await verifiedResaleRegistry(pool);
    p = await proof(pool, r, selected);
    consent = await verifyCancellationAuthorization(pool, a, signed, selected);
  } catch (e) {
    const old = await replay(pool, await hold(pool, a, r.id));
    if (old) {
      await recheck(pool, a, token);
      return old;
    }
    throw e;
  }
  requireIntent(
    consent.listingId === r.listing_uuid &&
      consent.totalMinor === totalMinor &&
      equalHex(consent.quoteHash, quoteHash(b.quoteId)) &&
      BigInt(consent.verifiedBlock) === p.blockNumber &&
      equalHex(consent.verifiedBlockHash, p.blockHash),
    "Authorization terms changed",
  );
  const [estimate, gasPrice] = await Promise.all([
    estimateOperationalGas({
      account: RELAYER,
      to: consent.call.to,
      data: consent.call.data,
      value: 0n,
    }),
    getOperationalGasPrice(),
  ]);
  return tx(pool, a, token, async (db) => {
    const locked = await hold(db, a, r.id, true),
      old = await replay(db, locked);
    if (old) return old;
    await match(db, locked, p);
    const q = await quote(db, r.id, b.quoteId);
    requireIntent(
      q?.live &&
        q.total_minor === totalMinor &&
        q.total_minor === q.gas_fee_minor &&
        q.price_minor === "0" &&
        q.admin_minor === "0" &&
        q.listing_allocation_minor === "0" &&
        equalHex(q.quote_hash, consent.quoteHash) &&
        BigInt(q.gas_units) === CANCELLATION_GAS_BUDGET &&
        BigInt(q.total_minor) ===
          cancellationFee(
            BigInt(q.gas_price_wei),
            BigInt(q.eth_eur_minor),
            BigInt(q.buffer_bps),
          ),
      "Quote changed or expired",
    );
    cancellationGas(
      estimate,
      gasPrice,
      BigInt(q.eth_eur_minor),
      BigInt(q.total_minor),
    );
    requireIntent(
      (
        await db.query(
          "SELECT to_timestamp($1::double precision)>clock_timestamp()+interval '15 seconds' AS safe",
          [b.deadline],
        )
      ).rows[0].safe,
      "Too little signature time; request a fresh quote",
    );
    await assertCheckoutHead(p, db);
    await db.query(
      "INSERT INTO resale_cancellations(reservation_uuid,quote_uuid,intent_nonce,signature_deadline,intent_hash,signature) VALUES($1,$2,$3,to_timestamp($4::double precision),$5,$6)",
      [r.id, q.id, b.nonce, b.deadline, consent.digest, consent.signature],
    );
    await db.query(
      "INSERT INTO resale_mock_payments(reservation_uuid,quote_uuid,mock_reference,decision,amount_minor) VALUES($1,$2,$3,$4,$5)",
      [r.id, q.id, randomUUID(), outcome, q.total_minor],
    );
    return view(db, await hold(db, a, r.id));
  });
}
