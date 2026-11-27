
import { Router } from "express";
import type { Pool } from "pg";
import { z } from "zod";

import {
  requireSession,
  requireTrustedOrigin,
} from "../middleware/authorize.js";

import {
  readSession,
  hashToken,
  isSessionToken,
  SESSION_COOKIE,
} from "../auth/session.js";

import type {
  AuthenticatedUser,
} from "../auth/session.js";

const preferredLocale = z.enum([
  "en-GB",
  "es-ES",
  "ca-ES",
]);

// Explicit allowlist of editable profile attributes.
const profileSchema = z.object({
  expectedUserId: z.string().uuid(),

  displayName: z.string()
    .trim()
    .min(1)
    .max(80)
    .refine(
      (value) => !/\p{Cc}/u.test(value),
      "Display name contains control characters",
    )
    .nullable(),

  email: z.string()
    .trim()
    .max(254)
    .email()
    .nullable(),

  preferredLocale,
}).strict();

interface UserProfile {
  userId: string;
  displayName: string | null;
  email: string | null;
  preferredLocale: string;
  createdAt: Date;
  updatedAt: Date | null;
}

export function createProfileRouter(pool: Pool) {
  const router = Router();

  const origin = new URL(
    process.env.APP_ORIGIN ??
      "http://localhost:5173",
  );

  // Every profile endpoint requires authentication.
  router.use(
    requireSession(pool),
    requireTrustedOrigin(origin),
  );

  // Retrieve the authenticated user's profile.
  router.get("/me", async (req, res) => {
    const actor =
      res.locals.auth as AuthenticatedUser;

    const token = req.cookies?.[SESSION_COOKIE];

    if (!isSessionToken(token)) {
      res.status(401).json({
        error: "Not authenticated",
      });

      return;
    }

    // Verify the profile identity and session
    // within the same database query.
    const result = await pool.query<UserProfile>(
      `SELECT
         u.id AS "userId",
         u.display_name AS "displayName",
         u.email,
         u.preferred_locale AS "preferredLocale",
         u.created_at AS "createdAt",
         u.profile_updated_at AS "updatedAt"
       FROM users u
       JOIN wallet_links w
         ON w.user_id = u.id
       JOIN sessions s
         ON s.wallet_address = w.address
       WHERE u.id = $1
         AND s.token_hash = $2
         AND s.expires_at > clock_timestamp()
         AND u.status = 'ACTIVE'`,
      [actor.userId, hashToken(token)],
    );

    if (result.rowCount !== 1) {
      res.status(401).json({
        error: "Session no longer available",
      });

      return;
    }

    res.json({
      profile: result.rows[0],
    });
  });

  // Update the authenticated user's profile.
  router.put("/me", async (req, res) => {
    const actor =
      res.locals.auth as AuthenticatedUser;

    const parsed = profileSchema.safeParse(req.body);

    if (!parsed.success) {
      res.status(400).json({
        error: "Invalid profile information",
      });

      return;
    }

    const {
      expectedUserId,
      displayName,
      email,
      preferredLocale,
    } = parsed.data;

    // Protect against stale browser tabs where
    // the authenticated account has changed.
    if (expectedUserId !== actor.userId) {
      res.status(409).json({
        error: "Authenticated account has changed",
      });

      return;
    }

    const client = await pool.connect();

    try {
      await client.query(
        "BEGIN ISOLATION LEVEL READ COMMITTED",
      );

      // Coordinate profile modifications with
      // account suspension and reactivation.
      await client.query(
        `SELECT id
         FROM users
         WHERE id = $1
         FOR UPDATE`,
        [actor.userId],
      );

      // Revalidate the session after obtaining
      // the account lock.
      const current = await readSession(
        client,
        req.cookies?.[SESSION_COOKIE],
      );

      if (
        !current ||
        current.userId !== actor.userId
      ) {
        await client.query("ROLLBACK");

        res.status(401).json({
          error: "Session no longer available",
        });

        return;
      }

      // Update only explicitly permitted columns.
      const result =
        await client.query<UserProfile>(
          `UPDATE users
           SET display_name = $1,
               email = $2,
               preferred_locale = $3,
               profile_updated_at = clock_timestamp()
           WHERE id = $4
             AND status = 'ACTIVE'
           RETURNING
             id AS "userId",
             display_name AS "displayName",
             email,
             preferred_locale AS "preferredLocale",
             created_at AS "createdAt",
             profile_updated_at AS "updatedAt"`,
          [
            displayName,
            email,
            preferredLocale,
            current.userId,
          ],
        );

      if (result.rowCount !== 1) {
        await client.query("ROLLBACK");

        res.status(401).json({
          error: "Account unavailable",
        });

        return;
      }

      await client.query("COMMIT");

      res.json({
        profile: result.rows[0],
      });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  });

  return router;
}
