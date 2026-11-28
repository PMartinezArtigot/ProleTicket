import { Router } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { requireSession, requireRole } from "../middleware/authorize.js";

export function createRoleSyncStatusRouter(pool: Pool) {
  const router = Router();
  router.use(requireSession(pool), requireRole("ADMINISTRATOR"));
  router.get("/users/:userId", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const parsed = z.string().uuid().safeParse(req.params.userId);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid user identifier" });
      return;
    }
    const result = await pool.query(
      `SELECT j.wallet_address AS "walletAddress", j.variant,
          j.desired_authorized AS "desiredAuthorized",
          j.observed_authorized AS "observedAuthorized",
          CASE WHEN j.status = 'SYNCED' AND
                    (j.checked_at IS NULL OR j.checked_at < clock_timestamp() - INTERVAL '60 seconds')
               THEN 'STALE' ELSE j.status END AS status,
          j.contract_address AS "contractAddress",
          j.deployment_block_hash AS "deploymentBlockHash",
          j.checked_at AS "checkedAt", j.last_error AS "lastError"
       FROM organizer_role_sync_desired j
       JOIN wallet_links w ON w.address = j.wallet_address
       WHERE w.user_id = $1
       ORDER BY j.wallet_address, j.variant`,
      [parsed.data],
    );
    res.json({ userId: parsed.data, jobs: result.rows });
  });
  return router;
}
