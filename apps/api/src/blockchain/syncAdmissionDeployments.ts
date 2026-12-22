import "dotenv/config";
import pg from "pg";
import { LOCAL_RPC_URL } from "./client.js";
import { ensure } from "./deploymentsV2.js";
import { grantControllers, deployControllers, withAdministrator } from "./admissionDeploymentAdmin.js";
import {
  syncAdmissionRegistry,
  inspectAdmissionRegistry,
  verifiedAdmissionRegistry,
} from "./admissionDeploymentRegistry.js";

async function main() {
  const args = process.argv.slice(2);
  const mode = args[0];
  ensure(
    (args.length === 1 && ["--sync", "--inspect", "--check", "--grant"].includes(mode)) ||
      (args.length === 3 && mode === "--deploy" && args.slice(1).every((s) => /^0x[0-9a-f]{64}$/.test(s))),
    "Use --sync, --inspect, --check, --grant or the Hardhat deployment script",
  );
  ensure(
    process.env.NODE_ENV === "development" &&
      process.env.PGHOST === "127.0.0.1" &&
      process.env.PGDATABASE === "proleticket" &&
      LOCAL_RPC_URL === "http://127.0.0.1:8545",
    "Expected the local ProleTicket development environment",
  );
  const pool = new pg.Pool({ max: 3, connectionTimeoutMillis: 5000 });
  try {
    if (mode === "--deploy") {
      await withAdministrator(pool, (lock) => deployControllers(pool, lock, args[1], args[2]));
      return;
    }
    const result =
      mode === "--sync"
        ? await syncAdmissionRegistry(pool)
        : mode === "--grant"
          ? await withAdministrator(pool, (lock) => grantControllers(pool, lock))
          : mode === "--inspect"
            ? await inspectAdmissionRegistry(pool)
            : await verifiedAdmissionRegistry(pool);
    console.table(
      result.controllers.map((row) => ({
        variant: row.variant,
        id: row.id,
        ticket: row.ticket_address,
        controller: row.contract_address,
      })),
    );
    console.table(
      result.permissions.map((p) => ({
        variant: p.variant,
        role: p.label,
        account: p.account,
        granted: p.granted,
      })),
    );
    console.log(
      result.permissions.every((p) => p.granted)
        ? "READY. Both controllers and two exclusive admission role assignments verified."
        : "REGISTERED. Review the missing roles before running syncAdmissionDeployments.ts --grant.",
    );
  } finally {
    await pool.end();
  }
}
main().catch((e: unknown) => {
  const message = e instanceof Error ? e.message.split("\n")[0].slice(0, 240) : "Unknown failure";
  console.error("[Admission deployment]", message);
  if (process.argv[2] === "--deploy")
    console.error("Inspect admission-controllers.json and any in-flight nonce before retrying.");
  process.exitCode = 1;
});
