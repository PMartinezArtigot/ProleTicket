import "dotenv/config";
import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import type { Address, Hex } from "viem";
import { publicClient } from "../src/blockchain/client.js";
import { verifiedResaleRegistry } from "../src/blockchain/resaleDeploymentRegistry.js";
import { assertVersionSnapshots } from "../src/blockchain/deploymentRegistry.js";
import {
  checkSettlementBytes,
  checkSettlementReceipt,
} from "../src/blockchain/resaleSettlementPolicy.js";
import type { SettlementEvidence } from "../src/blockchain/resaleSettlementPolicy.js";
import type { SignedListingEvidence } from "../src/blockchain/resaleListingPolicy.js";
import { verifySettledOwnership } from "../src/blockchain/resaleSettlementRelayer.js";
import {
  orderHash,
  settlementFee,
} from "../src/services/resaleCheckoutPolicy.js";
interface Row extends SignedListingEvidence {
  reservation_uuid: string;
  marketplace_uuid: string;
  seller_wallet: Address;
  actor_wallet: Address;
  listing_hash: Hex;
  order_hash: Hex;
  token_id: string;
  price_minor: string;
  quote_block: string;
  quote_hash: Hex;
  listing_block: string;
  listing_block_hash: Hex;
  receipt_block_number: string;
  receipt_block_hash: Hex;
  log_index: number;
  ticket_log_index: number;
  gas_used: string;
  effective_gas_price: string;
  eth_eur_minor: string;
  actual_gas_wei: string;
  cost_minor: string;
  recovered_listing_minor: string;
  listing_allocation_minor: string;
  amount_minor: string;
  total_minor: string;
  hold_status: string;
  listing_status: string;
  owner_generation: string;
  generation: string;
  buyer_wallet: Address;
  reversal: boolean;
}
test(
  "live S3-09 audit: canonical confirmed resale settlement, exact historical ownership and accounting",
  {
    skip: process.env.RUN_RESALE_SETTLEMENT_LIVE_TESTS !== "true",
  },
  async () => {
    assert.equal(process.env.NODE_ENV, "development");
    assert.equal(process.env.MOCK_PAYMENTS_ONLY, "true");
    assert.equal(process.env.PGHOST, "127.0.0.1");
    assert.equal(process.env.PGDATABASE, "proleticket");
    assert.ok(!process.env.PGSERVICE);
    const pool = new pg.Pool({ max: 4, connectionTimeoutMillis: 5000 });
    try {
      const v = await verifiedResaleRegistry(pool);
      const rows = (
        await pool.query<Row>(
          `SELECT a.*,r.actor_wallet,r.status AS hold_status,l.marketplace_uuid,l.seller_wallet,l.status AS listing_status,l.listing_hash,l.token_id::text,l.price_minor::text,l.owner_generation,
      o.order_hash,q.block_number::text AS quote_block,q.block_hash AS quote_hash,registration.receipt_block_number::text AS listing_block,registration.receipt_block_hash AS listing_block_hash,
      g.actual_gas_wei::text,g.cost_minor::text,g.recovered_listing_minor,q.listing_allocation_minor,p.amount_minor,q.total_minor,
      h.generation,h.buyer_wallet,EXISTS(SELECT 1 FROM resale_payment_reversals x WHERE x.reservation_uuid=r.id) AS reversal
      FROM resale_transaction_attempts a JOIN resale_listings l ON l.id=a.listing_uuid
      JOIN resale_reservations r ON r.id=a.reservation_uuid JOIN resale_orders o ON o.reservation_uuid=r.id
      JOIN resale_mock_payments p ON p.reservation_uuid=r.id AND p.decision='CAPTURED' JOIN resale_fee_quotes q ON q.id=p.quote_uuid
      JOIN resale_transaction_attempts registration ON registration.listing_uuid=l.id AND registration.operation='LIST' AND registration.status='CONFIRMED'
      JOIN platform_gas_ledger g ON g.attempt_uuid=a.id JOIN resale_ownership_history h ON h.transaction_hash=a.transaction_hash AND h.marketplace_uuid=l.marketplace_uuid
      WHERE a.operation='BUY' AND a.status='CONFIRMED' AND l.marketplace_uuid=ANY($1::uuid[]) ORDER BY a.finished_at DESC LIMIT 20`,
          [v.markets.map((m) => m.id)],
        )
      ).rows;
      assert.ok(
        rows.length > 0,
        "Complete a resale through the S3-09 worker first",
      );
      for (const r of rows) {
        const m = v.markets.find((m) => m.id === r.marketplace_uuid)!;
        const e: SettlementEvidence = {
          market: m.contract_address,
          ticket: m.ticket_address,
          variant: m.variant,
          orderHash: r.order_hash,
          listingHash: r.listing_hash,
          tokenId: BigInt(r.token_id),
          seller: r.seller_wallet,
          buyer: r.actor_wallet,
          priceMinor: BigInt(r.price_minor),
          quoteBlock: BigInt(r.quote_block),
          listingBlock: BigInt(r.listing_block),
        };
        assert.equal(r.order_hash, orderHash(r.reservation_uuid));
        await checkSettlementBytes(e, r);
        const [tx, receipt, q, l] = await Promise.all([
          publicClient.getTransaction({ hash: r.transaction_hash }),
          publicClient.getTransactionReceipt({ hash: r.transaction_hash }),
          publicClient.getBlock({ blockNumber: e.quoteBlock }),
          publicClient.getBlock({ blockNumber: e.listingBlock }),
        ]);
        assert.equal(q.hash, r.quote_hash);
        assert.equal(l.hash, r.listing_block_hash);
        assert.equal(receipt.blockNumber, BigInt(r.receipt_block_number));
        assert.ok(receipt.blockNumber <= v.parent.versions.v2.blockNumber);
        assert.equal(receipt.blockHash, r.receipt_block_hash);
        const block = await publicClient.getBlock({
          blockNumber: receipt.blockNumber,
        });
        assert.deepEqual(
          checkSettlementReceipt(e, r, tx, receipt, block.hash),
          {
            outcome: "CONFIRMED",
            logIndex: r.log_index,
            ticketLogIndex: r.ticket_log_index,
          },
        );
        await verifySettledOwnership(e, receipt.blockNumber);
        assert.equal(r.hold_status, "COMPLETED");
        assert.equal(r.listing_status, "FILLED");
        assert.equal(r.reversal, false);
        assert.equal(r.buyer_wallet, r.actor_wallet);
        assert.equal(BigInt(r.generation), BigInt(r.owner_generation) + 1n);
        assert.equal(r.amount_minor, r.total_minor);
        assert.equal(BigInt(r.gas_used), receipt.gasUsed);
        assert.equal(BigInt(r.effective_gas_price), receipt.effectiveGasPrice);
        assert.equal(
          BigInt(r.actual_gas_wei),
          receipt.gasUsed * receipt.effectiveGasPrice,
        );
        assert.equal(
          BigInt(r.cost_minor),
          settlementFee(
            receipt.gasUsed,
            receipt.effectiveGasPrice,
            BigInt(r.eth_eur_minor),
            0n,
          ),
        );
        assert.equal(r.recovered_listing_minor, r.listing_allocation_minor);
      }
      await assertVersionSnapshots(v.parent.versions);
    } finally {
      await pool.end();
    }
  },
);
