import { safeNetworkError } from "./network.js";
import { assertWorkerEnvironment, assertRuntimeDatabase, network } from "./network.js";
import "dotenv/config";
import pg from "pg";
import { syncDeploymentRegistry } from "./deploymentRegistry.js";

async function main() {
  assertWorkerEnvironment();
  const pool = new pg.Pool();
  try {
    await assertRuntimeDatabase(pool);
    const rows = await syncDeploymentRegistry(pool);
    console.table(rows.map(d => ({ version: d.contract_version, variant: d.variant, address: d.contract_address, registryId: d.id, deploymentId: d.deployment_id })));
    console.log("Deployment registry synchronized; no blockchain writes performed.");
  } finally { await pool.end(); }
}
main().catch((e: unknown) => { console.error(safeNetworkError(e)); process.exitCode = 1; });
