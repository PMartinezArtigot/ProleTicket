import { network, assertRuntimeDatabase } from "./network.js";
import "dotenv/config";
import pg from "pg";
import { setTimeout as sleep } from "node:timers/promises";
import {
  settlementConfig,
  settlementCycle,
} from "./resaleSettlementRelayer.js";
import { assertListingNetwork } from "./resaleListingRelayer.js";
import { verifiedResaleRegistry } from "./resaleDeploymentRegistry.js";
import { requireListing } from "./resaleListingPolicy.js";
async function main() {
  const config = settlementConfig();
  const args = process.argv.slice(2);
  requireListing(
    args.length === 0 || (args.length === 1 && args[0] === "--once"),
    "Usage: resaleSettlementWorker.ts [--once]",
  );
  const pool = new pg.Pool({ max: 4 });
  pool.on("error", () =>
    console.error("[Resale settlement] Idle DB connection lost"),
  );
  let stopping = false,
    discard = false;
  const stop = () => {
    stopping = true;
  };
  const lost = () => {
    discard = true;
    stopping = true;
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    const db = await pool.connect();
    let locked = false;
    db.on("error", lost);
    try {
      await assertRuntimeDatabase(db);
      const r = await db.query<{
        locked: boolean;
        database: string;
        host: string;
      }>(
        "SELECT pg_try_advisory_lock(604218,18) AS locked,current_database() AS database,host(inet_server_addr()) AS host",
      );
      locked = r.rows[0].locked;
      requireListing(
        locked &&
          r.rows[0].database === network.database &&
          r.rows[0].host === "127.0.0.1",
        "Relayer lock busy or wrong database",
      );
      await assertListingNetwork();
      await verifiedResaleRegistry(pool);
      console.log("[Resale settlement] Selected-network dedicated relayer started");
      while (!stopping) {
        try {
          await settlementCycle(pool, db, config);
        } catch {
          console.error(
            "[Resale settlement] Cycle deferred; no replacement transaction or fabricated receipt",
          );
          if (args[0] === "--once") process.exitCode = 1;
        }
        if (stopping || args[0] === "--once") break;
        await sleep(2000);
      }
    } finally {
      db.removeListener("error", lost);
      if (locked && !discard) {
        try {
          await db.query("SELECT pg_advisory_unlock(604218,18)");
        } catch {
          discard = true;
        }
      }
      db.release(discard);
    }
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    await pool.end();
  }
}
main().catch(() => {
  console.error(
    "[Resale settlement] Startup failed; verify local opt-in, dedicated account #7, registry and worker lock",
  );
  process.exitCode = 1;
});
