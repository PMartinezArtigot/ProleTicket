
import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import { randomBytes, createHash } from "node:crypto";
import type { Pool } from "pg";
import { SiweMessage } from "siwe";
import { getAddress, isAddress, verifyMessage } from "viem";
import { z } from "zod";

const SESSION_DURATION = 60 * 60 * 1000;
const CHALLENGE_DURATION = 5 * 60 * 1000;

function randomToken(): string {
  return randomBytes(32).toString("hex");
}

function hash(value: string): string {
  return createHash("sha256")
    .update(value)
    .digest("hex");
}

function validToken(value: unknown): value is string {
  return typeof value === "string" &&
    /^[a-f0-9]{64}$/.test(value);
}

export function createAuthRouter(pool: Pool) {
  const router = Router();

  const origin = new URL(
    process.env.APP_ORIGIN ?? "http://localhost:5173"
  );

  const cookieOptions = {
    httpOnly: true,
    secure: origin.protocol === "https:",
    sameSite: "strict" as const,
    path: "/api/auth",
  };

  const authLimiter = rateLimit({
    windowMs: 60_000,
    limit: 20,
    standardHeaders: true,
    legacyHeaders: false,
  });

  // Reject cross-origin authentication mutations.
  router.use((req, res, next) => {
    if (
      req.method === "POST" &&
      req.get("origin") !== origin.origin
    ) {
      res.status(403).json({
        error: "Invalid request origin"
      });
      return;
    }

    res.set("Cache-Control", "no-store");
    next();
  });

  async function getSession(token: string) {
    const result = await pool.query(
      `SELECT
         u.id AS "userId",
         w.address,
         s.chain_id AS "chainId",
         s.expires_at AS "expiresAt",
         ARRAY(
           SELECT ur.role_name
           FROM user_roles ur
           WHERE ur.user_id = u.id
         ) AS roles
       FROM sessions s
       JOIN wallet_links w
         ON w.address = s.wallet_address
       JOIN users u
         ON u.id = w.user_id
       WHERE s.token_hash = $1
         AND s.expires_at > NOW()
         AND u.status = 'ACTIVE'`,
      [hash(token)]
    );

    return result.rows[0] ?? null;
  }

  // Generate a single-use SIWE challenge.
  router.post("/nonce", authLimiter, async (req, res) => {
    const parsed = z.object({
      address: z.string(),
      chainId: z.union([
        z.literal(31337),
        z.literal(421614)
      ])
    }).safeParse(req.body);

    if (!parsed.success || !isAddress(parsed.data.address)) {
      res.status(400).json({
        error: "Invalid wallet or unsupported network"
      });
      return;
    }

    const address = getAddress(parsed.data.address);
    const chainId = parsed.data.chainId;

    const nonce = randomBytes(16).toString("hex");
    const challengeToken = randomToken();

    const issuedAt = new Date();
    const expiresAt = new Date(
      issuedAt.getTime() + CHALLENGE_DURATION
    );

    const message = new SiweMessage({
      domain: origin.host,
      address,
      statement: "Sign in to ProleTicket.",
      uri: origin.origin,
      version: "1",
      chainId,
      nonce,
      issuedAt: issuedAt.toISOString(),
      expirationTime: expiresAt.toISOString(),
    }).prepareMessage();

    await pool.query(
      `INSERT INTO auth_nonces (
         challenge_hash, nonce, wallet_address,
         chain_id, message, expires_at
       ) VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        hash(challengeToken),
        nonce,
        address.toLowerCase(),
        chainId,
        message,
        expiresAt
      ]
    );

    res.cookie("pt_challenge", challengeToken, {
      ...cookieOptions,
      maxAge: CHALLENGE_DURATION,
    });

    res.json({ message, expiresAt });
  });

  // Verify the signature and create a session.
  router.post("/verify", authLimiter, async (req, res) => {
    const parsed = z.object({
      signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/)
    }).safeParse(req.body);

    const challenge = req.cookies.pt_challenge;

    if (!parsed.success || !validToken(challenge)) {
      res.status(400).json({
        error: "Invalid authentication request"
      });
      return;
    }

    const challengeHash = hash(challenge);

    const result = await pool.query(
      `SELECT wallet_address, chain_id, message
       FROM auth_nonces
       WHERE challenge_hash = $1
         AND consumed_at IS NULL
         AND expires_at > NOW()`,
      [challengeHash]
    );

    const pending = result.rows[0];

    if (!pending) {
      res.status(401).json({
        error: "Challenge expired or already used"
      });
      return;
    }

    let valid = false;

    try {
      valid = await verifyMessage({
        address: getAddress(pending.wallet_address),
        message: pending.message,
        signature: parsed.data.signature as `0x${string}`,
      });
    } catch {
      valid = false;
    }

    if (!valid) {
      res.status(401).json({
        error: "Invalid wallet signature"
      });
      return;
    }

    const client = await pool.connect();
    const sessionToken = randomToken();

    try {
      await client.query("BEGIN");

      // Consume the challenge atomically.
      const consumed = await client.query(
        `UPDATE auth_nonces
         SET consumed_at = NOW()
         WHERE challenge_hash = $1
           AND consumed_at IS NULL
           AND expires_at > NOW()
         RETURNING challenge_hash`,
        [challengeHash]
      );

      if (consumed.rowCount !== 1) {
        await client.query("ROLLBACK");

        res.status(401).json({
          error: "Challenge expired or already used"
        });

        return;
      }

      // Serialize first-time registration for this wallet.
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        [pending.wallet_address]
      );

      const existing = await client.query(
        `SELECT u.id, u.status
         FROM wallet_links w
         JOIN users u ON u.id = w.user_id
         WHERE w.address = $1`,
        [pending.wallet_address]
      );

      let userId: string;

      if (existing.rows.length === 0) {
        const user = await client.query(
          "INSERT INTO users DEFAULT VALUES RETURNING id"
        );

        userId = user.rows[0].id;

        await client.query(
          `INSERT INTO wallet_links (address, user_id)
           VALUES ($1, $2)`,
          [pending.wallet_address, userId]
        );

        await client.query(
          `INSERT INTO user_roles (user_id, role_name)
           VALUES ($1, 'CUSTOMER')`,
          [userId]
        );
      } else {
        if (existing.rows[0].status !== "ACTIVE") {
          await client.query("ROLLBACK");

          res.status(403).json({
            error: "Account unavailable"
          });

          return;
        }

        userId = existing.rows[0].id;
      }

      // Invalidate the previous browser session, if present.
      const previousSession = req.cookies.pt_session;

      if (validToken(previousSession)) {
        await client.query(
          "DELETE FROM sessions WHERE token_hash = $1",
          [hash(previousSession)]
        );
      }

      await client.query(
        `INSERT INTO sessions (
           token_hash, wallet_address,
           chain_id, expires_at
         ) VALUES ($1, $2, $3, $4)`,
        [
          hash(sessionToken),
          pending.wallet_address,
          pending.chain_id,
          new Date(Date.now() + SESSION_DURATION)
        ]
      );

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    res.clearCookie("pt_challenge", cookieOptions);

    res.cookie("pt_session", sessionToken, {
      ...cookieOptions,
      maxAge: SESSION_DURATION,
    });

    res.json({
      user: await getSession(sessionToken)
    });
  });

  // Retrieve the current authenticated user.
  router.get("/me", async (req, res) => {
    const token = req.cookies.pt_session;

    if (!validToken(token)) {
      res.status(401).json({
        error: "Not authenticated"
      });
      return;
    }

    const user = await getSession(token);

    if (!user) {
      res.status(401).json({
        error: "Session invalid or expired"
      });
      return;
    }

    res.json({ user });
  });

  // Terminate the current session.
  router.post("/logout", async (req, res) => {
    const token = req.cookies.pt_session;

    if (validToken(token)) {
      await pool.query(
        "DELETE FROM sessions WHERE token_hash = $1",
        [hash(token)]
      );
    }

    const challenge = req.cookies.pt_challenge;

    if (validToken(challenge)) {
      await pool.query(
        "DELETE FROM auth_nonces WHERE challenge_hash = $1",
        [hash(challenge)]
      );
    }

    res.clearCookie("pt_session", cookieOptions);
    res.clearCookie("pt_challenge", cookieOptions);

    res.json({ success: true });
  });

  return router;
}
