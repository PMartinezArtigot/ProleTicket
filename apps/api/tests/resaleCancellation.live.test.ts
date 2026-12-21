import "dotenv/config";
import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import type { Address, Hex } from "viem";
import { publicClient } from "../src/blockchain/client.js";
import { verifiedResaleRegistry } from "../src/blockchain/resaleDeploymentRegistry.js";
import { assertVersionSnapshots } from "../src/blockchain/deploymentRegistry.js";
import {
  checkCancellationBytes,
  checkCancellationReceipt,
} from "../src/blockchain/resaleCancellationPolicy.js";
import type { CancellationEvidence } from "../src/blockchain/resaleCancellationPolicy.js";
import type { SignedListingEvidence } from "../src/blockchain/resaleListingPolicy.js";
import { verifyCancelled } from "../src/blockchain/resaleCancellationRelayer.js";
import { cancellationFee } from "../src/services/resaleCancellationPolicy.js";
import {
  quoteHash,
  settlementFee,
} from "../src/services/resaleCheckoutPolicy.js";
interface Row extends SignedListingEvidence {
  reservation_uuid: string;
  marketplace_uuid: string;
  seller_wallet: Address;
  actor_wallet: Address;
  listing_hash: Hex;
  token_id: string;
  listing_price: string;
  listing_nonce: string;
  intent_nonce: string;
  deadline: string;
  intent_hash: Hex;
  signature: Hex;
  quote_id: string;
  quote_hash: Hex;
  quote_block: string;
  quote_block_hash: Hex;
  listing_block: string;
  listing_block_hash: Hex;
  receipt_block_number: string;
  receipt_block_hash: Hex;
  log_index: number;
  ticket_log_index: number | null;
  gas_used: string;
  effective_gas_price: string;
  eth_eur_minor: string;
  actual_gas_wei: string;
  cost_minor: string;
  recovered_listing_minor: string;
  amount_minor: string;
  total_minor: string;
  gas_fee_minor: string;
  price_minor: string;
  admin_minor: string;
  listing_allocation_minor: string;
  quoted_gas_price: string;
  buffer_bps: number;
  hold_status: string;
  listing_status: string;
  reversal: boolean;
  transferred: boolean;
}
test(
  "live S3-10 audit: canonical confirmed cancellation, unchanged historical holder and gas-only accounting",
  { skip: process.env.RUN_RESALE_CANCELLATION_LIVE_TESTS !== "true" },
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
          `SELECT a.*,l.marketplace_uuid,l.seller_wallet,r.actor_wallet,l.listing_hash,l.token_id::text,l.price_minor::text AS listing_price,
        l.intent_nonce::text AS listing_nonce,c.intent_nonce::text,extract(epoch FROM c.signature_deadline)::bigint::text AS deadline,c.intent_hash,c.signature,
        q.id AS quote_id,q.quote_hash,q.block_number::text AS quote_block,q.block_hash AS quote_block_hash,registration.receipt_block_number::text AS listing_block,
        registration.receipt_block_hash AS listing_block_hash,g.actual_gas_wei::text,g.cost_minor::text,g.recovered_listing_minor,q.price_minor,q.admin_minor,q.listing_allocation_minor,
        q.gas_price_wei AS quoted_gas_price,q.buffer_bps,p.amount_minor,q.total_minor,q.gas_fee_minor,r.status AS hold_status,l.status AS listing_status,
        EXISTS(SELECT 1 FROM resale_payment_reversals x WHERE x.reservation_uuid=r.id) AS reversal,
        EXISTS(SELECT 1 FROM resale_ownership_history h WHERE h.transaction_hash=a.transaction_hash) AS transferred
        FROM resale_transaction_attempts a JOIN resale_listings l ON l.id=a.listing_uuid JOIN resale_reservations r ON r.id=a.reservation_uuid
        JOIN resale_mock_payments p ON p.reservation_uuid=r.id AND p.decision='CAPTURED' JOIN resale_fee_quotes q ON q.id=p.quote_uuid
        JOIN resale_cancellations c ON c.reservation_uuid=r.id AND c.quote_uuid=q.id
        JOIN resale_transaction_attempts registration ON registration.listing_uuid=l.id AND registration.operation='LIST' AND registration.status='CONFIRMED'
        JOIN platform_gas_ledger g ON g.attempt_uuid=a.id
        WHERE a.operation='CANCEL' AND a.status='CONFIRMED' AND l.marketplace_uuid=ANY($1::uuid[]) ORDER BY a.finished_at DESC LIMIT 20`,
          [v.markets.map((m) => m.id)],
        )
      ).rows;
      assert.ok(
        rows.length,
        "Complete at least one current listing cancellation before running this read-only audit",
      );
      for (const r of rows) {
        const m = v.markets.find((m) => m.id === r.marketplace_uuid)!;
        const e: CancellationEvidence = {
          binding: {
            chainId: m.chain_id,
            marketplace: m.contract_address,
            ticket: m.ticket_address,
            deploymentKey: m.deployment_key,
          },
          variant: m.variant,
          seller: r.seller_wallet,
          intent: {
            listingId: r.listing_hash,
            quoteId: r.quote_hash,
            nonce: BigInt(r.intent_nonce),
            deadline: BigInt(r.deadline),
          },
          signature: r.signature,
          digest: r.intent_hash,
          tokenId: BigInt(r.token_id),
          priceMinor: BigInt(r.listing_price),
          quoteBlock: BigInt(r.quote_block),
          listingBlock: BigInt(r.listing_block),
        };
        assert.equal(r.quote_hash, quoteHash(r.quote_id));
        assert.equal(BigInt(r.intent_nonce), BigInt(r.listing_nonce) + 1n);
        await checkCancellationBytes(e, r);
        const [tx, receipt, q, l] = await Promise.all([
          publicClient.getTransaction({ hash: r.transaction_hash }),
          publicClient.getTransactionReceipt({ hash: r.transaction_hash }),
          publicClient.getBlock({ blockNumber: e.quoteBlock }),
          publicClient.getBlock({ blockNumber: e.listingBlock }),
        ]);
        assert.equal(q.hash, r.quote_block_hash);
        assert.equal(l.hash, r.listing_block_hash);
        assert.equal(receipt.blockNumber, BigInt(r.receipt_block_number));
        assert.ok(receipt.blockNumber <= v.parent.versions.v2.blockNumber);
        assert.equal(receipt.blockHash, r.receipt_block_hash);
        const block = await publicClient.getBlock({
          blockNumber: receipt.blockNumber,
        });
        assert.deepEqual(
          checkCancellationReceipt(e, r, tx, receipt, block.hash),
          { outcome: "CONFIRMED", logIndex: r.log_index },
        );
        await verifyCancelled(e, receipt.blockNumber);
        assert.equal(r.hold_status, "COMPLETED");
        assert.equal(r.listing_status, "CANCELLED");
        assert.equal(r.actor_wallet, r.seller_wallet);
        assert.equal(r.reversal, false);
        assert.equal(r.transferred, false);
        assert.equal(r.ticket_log_index, null);
        assert.equal(r.amount_minor, r.total_minor);
        assert.equal(r.total_minor, r.gas_fee_minor);
        assert.deepEqual(
          [
            r.price_minor,
            r.admin_minor,
            r.listing_allocation_minor,
            r.recovered_listing_minor,
          ],
          ["0", "0", "0", "0"],
        );
        assert.equal(
          BigInt(r.total_minor),
          cancellationFee(
            BigInt(r.quoted_gas_price),
            BigInt(r.eth_eur_minor),
            BigInt(r.buffer_bps),
          ),
        );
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
        assert.ok(BigInt(r.cost_minor) <= BigInt(r.amount_minor));
      }
      await assertVersionSnapshots(v.parent.versions);
    } finally {
      await pool.end();
    }
  },
);
