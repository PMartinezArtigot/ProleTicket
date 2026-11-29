import "dotenv/config";
import pg from "pg";
import { syncDeploymentRegistry } from "./deploymentRegistry.js";

async function main() {
  if (process.env.NODE_ENV !== "development" || process.env.PGHOST !== "127.0.0.1" || process.env.PGDATABASE !== "proleticket") {
    throw new Error("Deployment import is restricted to the local ProleTicket development database");
  }
  const pool = new pg.Pool();
  try {
    const rows = await syncDeploymentRegistry(pool);
    console.table(rows.map(d => ({ version: d.contract_version, variant: d.variant, address: d.contract_address, registryId: d.id, deploymentId: d.deployment_id })));
    console.log("Deployment registry synchronized; no blockchain writes performed.");
  } finally { await pool.end(); }
}
main().catch((e: unknown) => { console.error(e); process.exitCode = 1; });
