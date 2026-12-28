import { network, assertRuntimeDatabase, safeNetworkError } from "./network.js";
import "dotenv/config";
import pg from "pg";
import { WorkerPacing, pauseWorker } from "./workerPacing.js";
import {
  settlementConfig,
  settlementCycle,
} from "./resaleSettlementRelayer.js";
import { assertListingNetwork } from "./resaleListingRelayer.js";
import { verifiedResaleRegistry } from "./resaleDeploymentRegistry.js";
import { requireListing } from "./resaleListingPolicy.js";
let startupStage = "configuration and dedicated signing account";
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
  const shutdown = new AbortController();
  const pacing = new WorkerPacing(network.testnet, 2000, 15_000);
  let stopping = false,
    discard = false;
  const stop = () => {
    stopping = true;
    shutdown.abort();
  };
  const lost = () => {
    discard = true;
    stop();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    startupStage = "PostgreSQL connection";
    const db = await pool.connect();
    let locked = false;
    db.on("error", lost);
    try {
      startupStage = "database profile and schema";
      await assertRuntimeDatabase(db);
      startupStage = "worker advisory lock";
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
      startupStage = "RPC chain identity";
      await assertListingNetwork();
      startupStage = "verified resale registry and on-chain permissions";
      await verifiedResaleRegistry(pool);
      console.log("[Resale settlement] Selected-network dedicated relayer started");
      while (!stopping) {
        let failed = false;
        try {
          await settlementCycle(pool, db, config);
        } catch (error) {
          failed = true;
          console.error(
            "[Resale settlement] Cycle deferred; no replacement transaction or fabricated receipt",
          );
          if (network.testnet) console.error("[Resale settlement]", safeNetworkError(error));
          if (args[0] === "--once") process.exitCode = 1;
        }
        if (stopping || args[0] === "--once") break;
        const delay = pacing.nextDelay(failed);
        if (failed && network.testnet) console.log(`[Resale settlement] Cooldown: ${Math.ceil(delay / 1000)} seconds`);
        await pauseWorker(delay, shutdown.signal);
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
main().catch((error: unknown) => {
  console.error("[Resale settlement] Startup failed at " + startupStage);
  if (network.testnet) console.error("[Resale settlement]", safeNetworkError(error));
  process.exitCode = 1;
});
