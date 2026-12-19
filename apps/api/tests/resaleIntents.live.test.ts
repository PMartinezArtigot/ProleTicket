import "dotenv/config";
import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { publicClient } from "../src/blockchain/client.js";
import { verifiedResaleRegistry } from "../src/blockchain/resaleDeploymentRegistry.js";
import { assertVersionSnapshots } from "../src/blockchain/deploymentRegistry.js";
import {
  intentDigest,
  listingTypedData,
  resaleIntentAbi,
  verifySellerSignature,
} from "../src/blockchain/resaleIntents.js";
import type { MarketBinding } from "../src/blockchain/resaleIntents.js";

test(
  "both current deployed marketplaces agree with the API listing digest (read only)",
  {
    skip: process.env.RUN_RESALE_INTENTS_LIVE_TESTS !== "true",
    timeout: 60000,
  },
  async () => {
    assert.equal(process.env.NODE_ENV, "development");
    assert.equal(process.env.MOCK_PAYMENTS_ONLY, "true");
    assert.equal(process.env.PGHOST, "127.0.0.1");
    assert.equal(process.env.PGDATABASE, "proleticket");
    const pool = new pg.Pool({ connectionTimeoutMillis: 5000 });
    try {
      const v = await verifiedResaleRegistry(pool);
      const snapshot = v.parent.versions.v2;
      const block = await publicClient.getBlock({ blockNumber: snapshot.blockNumber });
      const account = privateKeyToAccount(generatePrivateKey());
      const digests = new Set<string>();
      for (const m of v.markets) {
        const b: MarketBinding = {
          chainId: m.chain_id,
          marketplace: m.contract_address,
          ticket: m.ticket_address,
          deploymentKey: m.deployment_key,
        };
        // listingDigest is a pure message calculation in the deployed contract.
        // No registered user, minted token, payment or role change is required.
        const intent = {
          seller: account.address,
          tokenId: (1n << 200n) + 1n,
          priceMinor: 0n,
          expiresAt: block.timestamp + 300n,
          nonce: 0n,
          deadline: block.timestamp + 100n,
        };
        const data = listingTypedData(b, intent);
        const digest = intentDigest(data);
        assert.equal(
          await publicClient.readContract({
            address: b.marketplace,
            abi: resaleIntentAbi,
            blockNumber: snapshot.blockNumber,
            functionName: "listingDigest",
            args: [intent],
          }),
          digest,
        );
        assert.equal((await verifySellerSignature(data, await account.signTypedData(data))).digest, digest);
        digests.add(digest);
      }
      assert.equal(digests.size, 2);
      await assertVersionSnapshots(v.parent.versions);
    } finally {
      await pool.end();
    }
  },
);
