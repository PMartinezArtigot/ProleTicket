import { Router, type Request, type Response } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { readSession, SESSION_COOKIE } from "../auth/session.js";
import { requireSession, requireRole, requireTrustedOrigin } from "../middleware/authorize.js";
import { registerAccountStatusRoutes } from "./accountStatus.js";

// CUSTOMER remains the base role. Administrative roles are explicitly managed.
const manageableRole = z.enum(["ORGANIZER", "VENUE_STAFF", "ADMINISTRATOR"]);
const uuid = z.string().uuid();
const pageSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(100000).default(0),
});
type Action = "GRANT_ROLE" | "REVOKE_ROLE";

export function createAdminRouter(pool: Pool) {
  const router = Router();
  const origin = new URL(process.env.APP_ORIGIN ?? "http://localhost:5173");
  router.use(requireSession(pool), requireRole("ADMINISTRATOR"), requireTrustedOrigin(origin));

  router.get("/users", async (req, res) => {
    const page = pageSchema.safeParse(req.query);
    if (!page.success) {
      res.status(400).json({ error: "Invalid pagination" });
      return;
    }
    const { limit, offset } = page.data;
    const result = await pool.query(
      `SELECT u.id AS "userId", u.status, u.created_at AS "createdAt",
              ARRAY(SELECT w.address FROM wallet_links w WHERE w.user_id = u.id ORDER BY w.address) AS wallets,
              ARRAY(SELECT ur.role_name FROM user_roles ur WHERE ur.user_id = u.id ORDER BY ur.role_name) AS roles
       FROM users u ORDER BY u.created_at, u.id LIMIT $1 OFFSET $2`,
      [limit + 1, offset],
    );
    res.json({ users: result.rows.slice(0, limit), hasMore: result.rows.length > limit });
  });

  router.get("/audit", async (req, res) => {
    const page = pageSchema.safeParse(req.query);
    if (!page.success) {
      res.status(400).json({ error: "Invalid pagination" });
      return;
    }
    const { limit, offset } = page.data;
    const result = await pool.query(
      `SELECT id::text, actor_user_id AS "actorUserId", actor_wallet AS "actorWallet",
              actor_chain_id AS "actorChainId", target_user_id AS "targetUserId",
              action,
              role_name AS role,
              reason,
              created_at AS "createdAt"
       FROM admin_audit ORDER BY id DESC LIMIT $1 OFFSET $2`,
      [limit + 1, offset],
    );
    res.json({ entries: result.rows.slice(0, limit), hasMore: result.rows.length > limit });
  });

  async function changeRole(req: Request, res: Response, action: Action) {
    const userId = uuid.safeParse(req.params.id);
    const role = manageableRole.safeParse(action === "GRANT_ROLE" ? req.body?.role : req.params.role);
    if (!userId.success || !role.success) {
      res.status(400).json({ error: "Invalid user ID or manageable role" });
      return;
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      // All role mutations use the same transaction-scoped lock. Future user
      // suspension and other admin-changing operations MUST use this lock too.
      // Use the two-int namespace, distinct from the authentication wallet lock.
      await client.query("SELECT pg_advisory_xact_lock(604218, 1)");

      // Recheck the actor after acquiring the lock: a concurrent request may
      // have revoked the actor's privileges while this request was waiting.
      const actor = await readSession(client, req.cookies?.[SESSION_COOKIE]);
      if (!actor || !actor.roles.includes("ADMINISTRATOR")) {
        await client.query("ROLLBACK");
        res.status(actor ? 403 : 401).json({ error: "Administrator session required" });
        return;
      }

      const target = await client.query<{ status: string }>(
        "SELECT status FROM users WHERE id = $1 FOR UPDATE", [userId.data],
      );
      if (target.rowCount !== 1) {
        await client.query("ROLLBACK");
        res.status(404).json({ error: "User not found" });
        return;
      }
      if (action === "GRANT_ROLE" && target.rows[0].status !== "ACTIVE") {
        await client.query("ROLLBACK");
        res.status(409).json({ error: "Cannot grant roles to an inactive user" });
        return;
      }

      const existing = await client.query(
        "SELECT 1 FROM user_roles WHERE user_id = $1 AND role_name = $2",
        [userId.data, role.data],
      );
      const hasRole = existing.rowCount === 1;
      if ((action === "GRANT_ROLE" && hasRole) || (action === "REVOKE_ROLE" && !hasRole)) {
        await client.query("COMMIT");
        res.json({ changed: false, userId: userId.data, role: role.data });
        return;
      }

      if (action === "REVOKE_ROLE" && role.data === "ADMINISTRATOR" && target.rows[0].status === "ACTIVE") {
        const remaining = await client.query<{ count: number }>(
          `SELECT COUNT(*)::int AS count FROM user_roles ur
           JOIN users u ON u.id = ur.user_id
           WHERE ur.role_name = 'ADMINISTRATOR' AND u.status = 'ACTIVE' AND u.id <> $1`,
          [userId.data],
        );
        if (remaining.rows[0].count === 0) {
          await client.query("ROLLBACK");
          res.status(409).json({ error: "Cannot revoke the last active administrator" });
          return;
        }
      }

      if (action === "GRANT_ROLE") {
        await client.query("INSERT INTO user_roles (user_id, role_name) VALUES ($1, $2)", [userId.data, role.data]);
      } else {
        await client.query("DELETE FROM user_roles WHERE user_id = $1 AND role_name = $2", [userId.data, role.data]);
      }
      await client.query(
        `INSERT INTO admin_audit (actor_user_id, actor_wallet, actor_chain_id, target_user_id, action, role_name)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [actor.userId, actor.address, actor.chainId, userId.data, action, role.data],
      );
      // The audit row and the permission change commit together.
      await client.query("COMMIT");
      res.json({ changed: true, userId: userId.data, role: role.data });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  router.post("/users/:id/roles", (req, res) => changeRole(req, res, "GRANT_ROLE"));
  router.delete("/users/:id/roles/:role", (req, res) => changeRole(req, res, "REVOKE_ROLE"));
  registerAccountStatusRoutes(router, pool);
  return router;
}
