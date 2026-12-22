import "dotenv/config";
import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import { getAddress } from "viem";
import {
  verifyStaffScope,
  scannerLogs,
  chainPermission,
  verifyScannerReceipt,
} from "../src/blockchain/venueStaffChain.js";
import type { EventRow } from "../src/blockchain/venueStaffChain.js";
import { matchesEvidence } from "../src/blockchain/venueStaffPolicy.js";
import type { Evidence } from "../src/blockchain/venueStaffPolicy.js";

test(
  "read-only verification of registered venue staff evidence on the live local chain",
  {
    skip: process.env.RUN_VENUE_STAFF_LIVE_TESTS !== "true",
    timeout: 60000,
  },
  async () => {
    assert.equal(process.env.NODE_ENV, "development");
    assert.equal(process.env.PGHOST, "127.0.0.1");
    assert.equal(process.env.PGDATABASE, "proleticket");
    const pool = new pg.Pool();
    try {
      // Test the current event generation only, not archived evidence from a previous chain.
      const event = process.env.VENUE_STAFF_TEST_EVENT_UUID;
      assert.ok(
        event && /^[0-9a-f-]{36}$/i.test(event),
        "Set VENUE_STAFF_TEST_EVENT_UUID to a current event with a verified staff change",
      );
      const result = await pool.query<EventRow>(
        `SELECT id,contract_version,deployment_uuid,event_id::text,organizer_user_id,
      organizer_wallet,variant,chain_id,contract_address,genesis_block_hash,deployment_block_hash,creation_data,
      creation_tx_hash,creation_block_number::text,creation_block_hash,title,venue,config FROM events WHERE id=$1`,
        [event],
      );
      assert.equal(result.rows.length, 1);
      const scope = await verifyStaffScope(pool, result.rows[0]);
      const rows = (
        await pool.query<Evidence>(
          `SELECT id,event_uuid,manager_deployment_uuid,event_id::text,staff_wallet,staff_user_id,
      approved,tx_hash,block_number::text,block_hash,log_index,tx_sender FROM event_venue_staff_assignments WHERE event_uuid=$1`,
          [event],
        )
      ).rows;
      assert.ok(rows.length > 0, "Confirm at least one grant or revoke first");
      let verified = 0;
      for (const row of rows) {
        const wallet = getAddress(row.staff_wallet),
          latest = (await scannerLogs(scope, wallet)).get(wallet.toLowerCase());
        if (!matchesEvidence(row, latest, scope)) continue; // An external change deliberately makes old evidence inactive.
        assert.ok(latest);
        assert.equal(await chainPermission(scope, wallet), row.approved);
        assert.equal((await verifyScannerReceipt(scope, latest)).toLowerCase(), row.tx_sender.toLowerCase());
        verified++;
      }
      assert.ok(verified > 0, "Reconcile the latest permission change before testing");
    } finally {
      await pool.end();
    }
  },
);
