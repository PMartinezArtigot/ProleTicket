import "dotenv/config";
import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import type { Address, Hex, TransactionSerialized } from "viem";
import { publicClient } from "../src/blockchain/client.js";
import { verifiedResaleRegistry } from "../src/blockchain/resaleDeploymentRegistry.js";
import {
  checkListingReceipt,
  listingTransaction,
} from "../src/blockchain/resaleListingPolicy.js";
import type {
  ListingEvidence,
  SignedListingEvidence,
} from "../src/blockchain/resaleListingPolicy.js";

test(
  "current-generation finalized LIST attempt has canonical receipt and exact gas posting",
  {
    skip: process.env.RUN_RESALE_LISTING_LIVE_TESTS !== "true",
  },
  async () => {
    assert.equal(process.env.NODE_ENV, "development");
    assert.equal(process.env.PGHOST, "127.0.0.1");
    assert.equal(process.env.PGDATABASE, "proleticket");
    const pool = new pg.Pool({ max: 2 });
    try {
      const v = await verifiedResaleRegistry(pool);
      const rows = (
        await pool.query<
          SignedListingEvidence & {
            marketplace_uuid: string;
            seller_wallet: Address;
            token_id: string;
            price_minor: string;
            expires: string;
            deadline: string;
            intent_nonce: string;
            signature: Hex;
            listing_hash: Hex;
            verified_block_number: string;
            status: string;
            receipt_block_number: string;
            receipt_block_hash: Hex;
            gas_used: string;
            effective_gas_price: string;
            eth_eur_minor: string;
            actual_gas_wei: string;
            cost_minor: string;
            recovered_listing_minor: string;
            log_index: number | null;
            signed_transaction: TransactionSerialized;
          }
        >(
          `SELECT a.*,l.marketplace_uuid,l.seller_wallet,l.token_id,l.price_minor,l.intent_nonce,l.signature,l.listing_hash,l.verified_block_number,
      extract(epoch FROM l.expires_at)::bigint::text AS expires,
      extract(epoch FROM l.signature_deadline)::bigint::text AS deadline,
      g.actual_gas_wei::text,g.cost_minor::text,g.recovered_listing_minor::text
      FROM resale_transaction_attempts a JOIN resale_listings l ON l.id=a.listing_uuid
      LEFT JOIN platform_gas_ledger g ON g.attempt_uuid=a.id
      WHERE a.deployment_id=$1 AND a.operation='LIST' AND a.status IN ('CONFIRMED','REVERTED')
      ORDER BY a.created_at DESC LIMIT 20`,
          [v.manifest.deploymentId],
        )
      ).rows;
      assert.ok(
        rows.some((a) => a.status === "CONFIRMED"),
        "Register a fresh sponsored listing first",
      );
      for (const a of rows) {
        const m = v.markets.find((m) => m.id === a.marketplace_uuid);
        assert.ok(m);
        const e: ListingEvidence = {
          binding: {
            chainId: m.chain_id,
            marketplace: m.contract_address,
            ticket: m.ticket_address,
            deploymentKey: m.deployment_key,
          },
          intent: {
            seller: a.seller_wallet,
            tokenId: BigInt(a.token_id),
            priceMinor: BigInt(a.price_minor),
            expiresAt: BigInt(a.expires),
            nonce: BigInt(a.intent_nonce),
            deadline: BigInt(a.deadline),
          },
          signature: a.signature,
          listingHash: a.listing_hash,
        };
        await listingTransaction(e, a);
        const [tx, r] = await Promise.all([
          publicClient.getTransaction({ hash: a.transaction_hash }),
          publicClient.getTransactionReceipt({ hash: a.transaction_hash }),
        ]);
        const canonical = await publicClient.getBlock({
          blockNumber: r.blockNumber,
        });
        const result = checkListingReceipt(
          e,
          a,
          tx,
          r,
          canonical.hash,
          BigInt(a.verified_block_number),
        );
        assert.equal(a.status, result.outcome);
        assert.equal(a.log_index, result.logIndex);
        assert.equal(a.receipt_block_number, String(r.blockNumber));
        assert.equal(a.receipt_block_hash, r.blockHash);
        assert.equal(a.gas_used, String(r.gasUsed));
        assert.equal(a.effective_gas_price, String(r.effectiveGasPrice));
        const wei = r.gasUsed * r.effectiveGasPrice;
        assert.equal(a.actual_gas_wei, String(wei));
        assert.equal(
          a.cost_minor,
          String(
            (wei * BigInt(a.eth_eur_minor) + 10n ** 18n - 1n) / 10n ** 18n,
          ),
        );
        assert.equal(a.recovered_listing_minor, "0");
      }
    } finally {
      await pool.end();
    }
  },
);
