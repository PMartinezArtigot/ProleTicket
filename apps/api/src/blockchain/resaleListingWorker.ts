import { network, assertRuntimeDatabase, safeNetworkError } from "./network.js";
import "dotenv/config";
import pg from "pg";
import { WorkerPacing, pauseWorker } from "./workerPacing.js";
import { runListingCycleWhenNeeded } from "./resaleListingWork.js";
import {
  assertListingNetwork,
  listingConfig,
  listingCycle,
} from "./resaleListingRelayer.js";
import { verifiedResaleRegistry } from "./resaleDeploymentRegistry.js";
import { requireListing } from "./resaleListingPolicy.js";
let startupStage = "configuration and dedicated signing account";
async function main() {
  const config = listingConfig();
  const args = process.argv.slice(2);
  requireListing(
    args.length === 0 || (args.length === 1 && args[0] === "--once"),
    "Usage: resaleListingWorker.ts [--once]",
  );
  const pool = new pg.Pool({ max: 4 });
  pool.on("error", () =>
    console.error("[Resale listing] Idle DB connection lost"),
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
        "SELECT pg_try_advisory_lock(604218,17) AS locked,current_database() AS database,host(inet_server_addr()) AS host",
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
      // The public-network cycle verifies the registry before doing any work.
      // Avoid a duplicate full verification at startup and when idle.
      if (!network.testnet) {
        startupStage = "verified resale registry and on-chain permissions";
        await verifiedResaleRegistry(pool);
      }
      console.log("[Resale listing] Selected-network dedicated relayer started");
      if (network.testnet) console.log("[Resale listing] Registry and permissions verified on demand");
      while (!stopping) {
        let failed = false, idle = false;
        try {
          idle = !await runListingCycleWhenNeeded(
            network.testnet, db, config.account.address, () => listingCycle(pool, db, config),
          );
          if (idle && args[0] === "--once") console.log("[Resale listing] No pending work");
        } catch (error) {
          failed = true;
          console.error(
            "[Resale listing] Cycle deferred; no replacement transaction or fabricated receipt",
          );
          if (network.testnet) console.error("[Resale listing]", safeNetworkError(error));
          if (args[0] === "--once") process.exitCode = 1;
        }
        if (stopping || args[0] === "--once") break;
        const delay = pacing.nextDelay(failed);
        if (failed && network.testnet) console.log(`[Resale listing] Cooldown: ${Math.ceil(delay / 1000)} seconds`);
        // Poll the local database promptly when idle; never accelerate an RPC
        // cycle or bypass the existing error cooldown.
        await pauseWorker(idle && !failed ? 2_000 : delay, shutdown.signal);
      }
    } finally {
      db.removeListener("error", lost);
      if (locked && !discard) {
        try {
          await db.query("SELECT pg_advisory_unlock(604218,17)");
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
  console.error("[Resale listing] Startup failed at " + startupStage);
  if (network.testnet) console.error("[Resale listing]", safeNetworkError(error));
  process.exitCode = 1;
});
