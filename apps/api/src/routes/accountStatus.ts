
import type { Router, Request, Response } from "express";
import type { Pool } from "pg";
import { z } from "zod";

import {
  readSession,
  SESSION_COOKIE,
} from "../auth/session.js";

type UserStatus = "ACTIVE" | "SUSPENDED";

const uuidSchema = z.string().uuid();

const reasonSchema = z.object({
  reason: z.string().trim().min(1).max(500),
});

export function registerAccountStatusRoutes(
  router: Router,
  pool: Pool,
) {
  async function changeStatus(
    req: Request,
    res: Response,
    newStatus: UserStatus,
  ) {
    // Validate the target user and reason.
    const userId = uuidSchema.safeParse(req.params.id);
    const input = reasonSchema.safeParse(req.body);

    if (!userId.success || !input.success) {
      res.status(400).json({
        error: "Invalid user ID or reason",
      });

      return;
    }

    const client = await pool.connect();

    try {
      await client.query(
        "BEGIN ISOLATION LEVEL READ COMMITTED"
      );

      // Share the existing RBAC administrative lock.
      await client.query(
        "SELECT pg_advisory_xact_lock(604218, 1)"
      );

      // Revalidate the administrator after obtaining
      // the administrative lock.
      const actor = await readSession(
        client,
        req.cookies?.[SESSION_COOKIE],
      );

      if (
        !actor ||
        !actor.roles.includes("ADMINISTRATOR")
      ) {
        await client.query("ROLLBACK");

        res.status(actor ? 403 : 401).json({
          error: "Administrator session required",
        });

        return;
      }

      // Lock the target account to coordinate status
      // changes with concurrent authentication attempts.
      const target = await client.query<{
        status: UserStatus;
        isAdministrator: boolean;
      }>(
        `SELECT
           u.status,
           EXISTS (
             SELECT 1
             FROM user_roles ur
             WHERE ur.user_id = u.id
               AND ur.role_name = 'ADMINISTRATOR'
           ) AS "isAdministrator"
         FROM users u
         WHERE u.id = $1
         FOR UPDATE OF u`,
        [userId.data],
      );

      // Reject nonexistent target users.
      if (target.rowCount !== 1) {
        await client.query("ROLLBACK");

        res.status(404).json({
          error: "User not found",
        });

        return;
      }

      const account = target.rows[0];

      // Repeated requests do not create duplicate
      // status changes or administrative audit records.
      if (account.status === newStatus) {
        await client.query("COMMIT");

        res.json({
          changed: false,
          userId: userId.data,
          status: newStatus,
        });

        return;
      }

      // Protect the last active administrator.
      if (
        newStatus === "SUSPENDED" &&
        account.isAdministrator
      ) {
        const remaining = await client.query<{
          count: number;
        }>(
          `SELECT COUNT(*)::int AS count
           FROM user_roles ur
           JOIN users u ON u.id = ur.user_id
           WHERE ur.role_name = 'ADMINISTRATOR'
             AND u.status = 'ACTIVE'
             AND u.id <> $1`,
          [userId.data],
        );

        if (remaining.rows[0].count === 0) {
          await client.query("ROLLBACK");

          res.status(409).json({
            error: "Cannot suspend the last active administrator",
          });

          return;
        }
      }

      // Change account status and invalidate previously
      // issued authentication challenges.
      await client.query(
        `UPDATE users
         SET status = $1,
             auth_valid_after = clock_timestamp()
         WHERE id = $2`,
        [newStatus, userId.data],
      );

      // Invalidate every existing session associated
      // with the affected user's wallets.
      const revokedSessions = await client.query(
        `DELETE FROM sessions
         WHERE wallet_address IN (
           SELECT address
           FROM wallet_links
           WHERE user_id = $1
         )`,
        [userId.data],
      );

      const action =
        newStatus === "SUSPENDED"
          ? "SUSPEND_USER"
          : "REACTIVATE_USER";

      // Record the administrative operation.
      await client.query(
        `INSERT INTO admin_audit (
           actor_user_id,
           actor_wallet,
           actor_chain_id,
           target_user_id,
           action,
           role_name,
           reason
         )
         VALUES ($1, $2, $3, $4, $5, NULL, $6)`,
        [
          actor.userId,
          actor.address,
          actor.chainId,
          userId.data,
          action,
          input.data.reason,
        ],
      );

      // Account status, session invalidation and
      // audit logging are committed together.
      await client.query("COMMIT");

      res.json({
        changed: true,
        userId: userId.data,
        status: newStatus,
        revokedSessions: revokedSessions.rowCount ?? 0,
      });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  router.post(
    "/users/:id/suspend",
    (req, res) =>
      changeStatus(req, res, "SUSPENDED"),
  );

  router.post(
    "/users/:id/reactivate",
    (req, res) =>
      changeStatus(req, res, "ACTIVE"),
  );
}
