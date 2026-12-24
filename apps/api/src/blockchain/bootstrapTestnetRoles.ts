import pg from "pg";
import { network, assertRuntimeDatabase, safeNetworkError } from "./network.js";
import { verifiedRegistry } from "./deploymentRegistry.js";

async function main() {
  if (!network.testnet || process.env.PT_TESTNET_BOOTSTRAP !== "YES")
    throw new Error("Explicit testnet bootstrap opt-in required");
  const pool = new pg.Pool({ max: 3, connectionTimeoutMillis: 5000 });
  try {
    await assertRuntimeDatabase(pool);
    const registry = await verifiedRegistry(pool);
    const organizers = new Set(
      registry.v1.manifest.deployments.map((d) => d.organizer.toLowerCase()),
    );
    const organizer = [...organizers][0];
    if (
      organizers.size !== 1 ||
      Object.values(network.accounts).some((a) => a.toLowerCase() === organizer)
    )
      throw new Error(
        "Expected separate bootstrap organizer in both v1 manifests",
      );
    const roles = [
      { wallet: network.accounts.admin.toLowerCase(), role: "ADMINISTRATOR" },
      { wallet: organizer, role: "ORGANIZER" },
    ];
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      // Bootstrap must precede all user registrations. Prevent concurrent registration
      // while checking emptiness, and never regrant roles on an existing account.
      await db.query("LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE");
      const existing = await db.query(
        "SELECT count(*)::int AS count FROM users",
      );
      if (existing.rows[0].count !== 0)
        throw new Error(
          "Bootstrap is only for a fresh testnet user database; use normal RBAC thereafter",
        );
      for (const { wallet, role } of roles) {
        const created = await db.query(
          "INSERT INTO users DEFAULT VALUES RETURNING id",
        );
        const id = created.rows[0].id;
        await db.query(
          "INSERT INTO wallet_links(address,user_id) VALUES ($1,$2)",
          [wallet, id],
        );
        await db.query(
          "INSERT INTO user_roles(user_id,role_name) VALUES ($1,'CUSTOMER'),($1,$2)",
          [id, role],
        );
      }
      await db.query("COMMIT");
      console.table(roles);
      console.log(
        "Bootstrap completed; sign in using these wallets, then run versioned role reconciliation.",
      );
    } catch (e) {
      await db.query("ROLLBACK");
      throw e;
    } finally {
      db.release();
    }
  } finally {
    await pool.end();
  }
}
main().catch((e) => {
  console.error("[Testnet bootstrap]", safeNetworkError(e));
  process.exitCode = 1;
});
