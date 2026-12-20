import "dotenv/config";
import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import { orderHash } from "../src/services/resaleCheckoutPolicy.js";
test(
  "live S3-08 audit: captured mock purchases retain exact quote and private preferences; no settlement attempt",
  {
    skip: process.env.RUN_RESALE_CHECKOUT_LIVE_TESTS !== "true",
  },
  async () => {
    assert.equal(process.env.NODE_ENV, "development");
    assert.equal(process.env.PGHOST, "127.0.0.1");
    assert.equal(process.env.PGDATABASE, "proleticket");
    const pool = new pg.Pool({ max: 2, connectionTimeoutMillis: 5000 });
    try {
      const { rows } =
        await pool.query(`SELECT r.id,r.status,r.actor_wallet,l.seller_wallet,l.status AS listing_status,l.price_minor::text AS listing_price,
    o.order_hash,p.amount_minor::text,q.total_minor::text,q.price_minor::text,q.gas_fee_minor::text,q.admin_minor::text,q.listing_allocation_minor::text,
    s.needs_mask,g.cost_minor::text,
    EXISTS(SELECT 1 FROM resale_transaction_attempts a WHERE a.reservation_uuid=r.id) AS attempted,
    EXISTS(SELECT 1 FROM resale_available_listings v WHERE v.id=l.id) AS advertised
    FROM resale_reservations r JOIN resale_listings l ON l.id=r.listing_uuid
    JOIN resale_orders o ON o.reservation_uuid=r.id
    JOIN resale_mock_payments p ON p.reservation_uuid=r.id JOIN resale_fee_quotes q ON q.id=p.quote_uuid
    JOIN resale_pending_assistance s ON s.reservation_uuid=r.id
    JOIN resale_transaction_attempts a ON a.listing_uuid=l.id AND a.operation='LIST' AND a.status='CONFIRMED'
    JOIN platform_gas_ledger g ON g.attempt_uuid=a.id
    WHERE r.kind='BUY' AND r.status='CAPTURED' AND p.decision='CAPTURED'`);
      assert.ok(
        rows.length > 0,
        "Capture a mock resale purchase through the UI first; run before its hold expires and before S3-09",
      );
      for (const r of rows) {
        assert.notEqual(r.actor_wallet, r.seller_wallet);
        assert.equal(r.listing_status, "ACTIVE");
        assert.equal(r.attempted, false);
        assert.equal(r.advertised, false);
        assert.equal(r.order_hash, orderHash(r.id));
        assert.equal(r.amount_minor, r.total_minor);
        assert.equal(r.price_minor, r.listing_price);
        assert.equal(r.cost_minor, r.listing_allocation_minor);
        assert.equal(
          BigInt(r.total_minor),
          BigInt(r.price_minor) +
            BigInt(r.gas_fee_minor) +
            BigInt(r.admin_minor) +
            BigInt(r.listing_allocation_minor),
        );
        assert.ok(
          Number.isInteger(r.needs_mask) &&
            r.needs_mask >= 0 &&
            r.needs_mask <= 127,
        );
      }
    } finally {
      await pool.end();
    }
  },
);
