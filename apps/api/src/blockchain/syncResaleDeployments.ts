import { safeNetworkError } from "./network.js";
import { assertWorkerEnvironment, assertRuntimeDatabase, network } from "./network.js";
import "dotenv/config";
import pg from "pg";
import { LOCAL_RPC_URL } from "./client.js";
import { ensure } from "./deploymentsV2.js";
import { grantMarkets, deployMarkets, withAdministrator } from "./resaleDeploymentAdmin.js";
import { syncResaleRegistry, verifiedResaleRegistry } from "./resaleDeploymentRegistry.js";

async function main() {
  const args = process.argv.slice(2);
  const mode = args[0];
  ensure((args.length === 1 && ["--sync", "--check", "--grant"].includes(mode)) ||
    (args.length === 3 && mode === "--deploy" && args.slice(1).every(s => /^0x[0-9a-f]{64}$/.test(s))),
    "Use --sync, --check, --grant or the Hardhat deployment script");
  assertWorkerEnvironment();
  ensure(!network.testnet || mode !== "--deploy", "Use S5-01 deployment tooling for testnet");
  const pool = new pg.Pool({ max: 3, connectionTimeoutMillis: 5000 });
  try {
    await assertRuntimeDatabase(pool);
    if (mode === "--deploy") {
      await withAdministrator(pool, lock => deployMarkets(pool, lock, args[1], args[2]));
      return;
    }
    const result = mode === "--sync" ? await syncResaleRegistry(pool)
      : mode === "--grant" ? await withAdministrator(pool, lock => grantMarkets(pool, lock))
      : await verifiedResaleRegistry(pool);
    console.table(result.markets.map(row => ({ variant: row.variant, id: row.id,
      ticket: row.ticket_address, marketplace: row.contract_address })));
    console.table(result.permissions.map(p => ({ variant: p.variant, role: p.label, account: p.account, granted: p.granted })));
    console.log(result.permissions.every(p => p.granted)
      ? "READY. Both marketplaces and six role assignments verified."
      : "REGISTERED. Review the missing roles before running resale-deployments:grant.");
  } finally { await pool.end(); }
}
main().catch((e: unknown) => {
  const message = safeNetworkError(e);
  console.error("[Resale deployment]", message);
  if (process.argv[2] === "--deploy") console.error("Inspect resale-marketplaces.json and any in-flight nonce before retrying.");
  process.exitCode = 1;
});
