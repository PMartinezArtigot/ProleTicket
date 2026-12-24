import { CHAIN_ID, network } from "../blockchain/network.js";
import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import { randomBytes } from "node:crypto";
import type { Pool } from "pg";
import { SiweMessage } from "siwe";
import { getAddress, isAddress, verifyMessage } from "viem";
import { z } from "zod";
import {
  CHALLENGE_COOKIE, SESSION_COOKIE, hashToken, isSessionToken,
  readSession, sessionCookieOptions,
} from "./session.js";

const SESSION_DURATION = 60 * 60 * 1000;
const CHALLENGE_DURATION = 5 * 60 * 1000;

function randomToken(): string {
  return randomBytes(32).toString("hex");
}

export function createAuthRouter(pool: Pool) {
  const router = Router();
  const origin = new URL(process.env.APP_ORIGIN ?? "http://localhost:5173");
  const sessionOptions = sessionCookieOptions(origin);
  const challengeOptions = { ...sessionOptions, path: "/api/auth" };
  const legacySessionOptions = challengeOptions;

  const authLimiter = rateLimit({
    windowMs: 60_000,
    limit: 20,
    standardHeaders: true,
    legacyHeaders: false,
  });

  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (req.method === "POST" && req.get("origin") !== origin.origin) {
      res.status(403).json({ error: "Invalid request origin" });
      return;
    }
    next();
  });

  router.post("/nonce", authLimiter, async (req, res) => {
    const parsed = z.object({
      address: z.string(),
      chainId: z.union([z.literal(31337), z.literal(421614)]),
    }).safeParse(req.body);
    if (!parsed.success || !isAddress(parsed.data.address) || (network.testnet && parsed.data.chainId !== CHAIN_ID)) {
      res.status(400).json({ error: "Invalid wallet or unsupported network" });
      return;
    }

    const address = getAddress(parsed.data.address);
    const chainId = parsed.data.chainId;
    const nonce = randomBytes(16).toString("hex");
    const challengeToken = randomToken();
    const issuedAt = new Date();
    const expiresAt = new Date(issuedAt.getTime() + CHALLENGE_DURATION);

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
         challenge_hash, nonce, wallet_address, chain_id, message, expires_at
       ) VALUES ($1, $2, $3, $4, $5, $6)`,
      [hashToken(challengeToken), nonce, address.toLowerCase(), chainId, message, expiresAt],
    );
    res.cookie(CHALLENGE_COOKIE, challengeToken, {
      ...challengeOptions, maxAge: CHALLENGE_DURATION,
    });
    res.json({ message, expiresAt });
  });

  router.post("/verify", authLimiter, async (req, res) => {
    const parsed = z.object({
      signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/),
    }).safeParse(req.body);
    const challenge = req.cookies[CHALLENGE_COOKIE];
    if (!parsed.success || !isSessionToken(challenge)) {
      res.status(400).json({ error: "Invalid authentication request" });
      return;
    }

    const challengeHash = hashToken(challenge);
    const result = await pool.query(
      `SELECT wallet_address, chain_id, message
       FROM auth_nonces
       WHERE challenge_hash = $1 AND consumed_at IS NULL AND expires_at > clock_timestamp()`,
      [challengeHash],
    );
    const pending = result.rows[0];
    if (!pending || (network.testnet && pending.chain_id !== CHAIN_ID)) {
      res.status(401).json({ error: "Challenge expired or already used" });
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
      res.status(401).json({ error: "Invalid wallet signature" });
      return;
    }

    const client = await pool.connect();
    const sessionToken = randomToken();
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");

      // Serialize authentication attempts for the same wallet.
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        [pending.wallet_address],
      );

      // Coordinate session creation with suspension and reactivation.
      const existing = await client.query(
        `SELECT u.id, u.status
         FROM wallet_links w
         JOIN users u ON u.id = w.user_id
         WHERE w.address = $1
         FOR UPDATE OF u`,
        [pending.wallet_address],
      );

      if (existing.rows.length > 0 && existing.rows[0].status !== "ACTIVE") {
        await client.query("ROLLBACK");
        res.status(403).json({ error: "Account unavailable" });
        return;
      }

      // Consume a challenge only once, and reject challenges issued
      // before the most recent account status change.
      const consumed = await client.query(
        `UPDATE auth_nonces
         SET consumed_at = clock_timestamp()
         WHERE challenge_hash = $1
           AND consumed_at IS NULL
           AND expires_at > clock_timestamp()
           AND NOT EXISTS (
             SELECT 1
             FROM wallet_links w
             JOIN users u ON u.id = w.user_id
             WHERE w.address = auth_nonces.wallet_address
               AND u.auth_valid_after IS NOT NULL
               AND auth_nonces.created_at <= u.auth_valid_after
           )
         RETURNING challenge_hash`,
        [challengeHash],
      );
      if (consumed.rowCount !== 1) {
        await client.query("ROLLBACK");
        res.status(401).json({ error: "Challenge expired, invalidated or already used" });
        return;
      }

      // Register first-time users with the default customer role.
      if (existing.rows.length === 0) {
        const user = await client.query("INSERT INTO users DEFAULT VALUES RETURNING id");
        const userId = user.rows[0].id;
        await client.query(
          "INSERT INTO wallet_links (address, user_id) VALUES ($1, $2)",
          [pending.wallet_address, userId],
        );
        await client.query(
          "INSERT INTO user_roles (user_id, role_name) VALUES ($1, 'CUSTOMER')",
          [userId],
        );
      }

      const previousSession = req.cookies[SESSION_COOKIE];
      if (isSessionToken(previousSession)) {
        await client.query("DELETE FROM sessions WHERE token_hash = $1", [hashToken(previousSession)]);
      }
      await client.query(
        `INSERT INTO sessions (token_hash, wallet_address, chain_id, expires_at)
         VALUES ($1, $2, $3, $4)`,
        [hashToken(sessionToken), pending.wallet_address, pending.chain_id,
          new Date(Date.now() + SESSION_DURATION)],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    // A concurrent suspension may have revoked the newly created session.
    const user = await readSession(pool, sessionToken);

    res.clearCookie(CHALLENGE_COOKIE, challengeOptions);
    res.clearCookie(SESSION_COOKIE, legacySessionOptions);

    if (!user) {
      res.clearCookie(SESSION_COOKIE, sessionOptions);
      res.status(401).json({ error: "Session no longer available" });
      return;
    }

    res.cookie(SESSION_COOKIE, sessionToken, {
      ...sessionOptions,
      maxAge: SESSION_DURATION,
    });
    res.json({ user });
  });

  router.get("/me", async (req, res) => {
    const token = req.cookies[SESSION_COOKIE];
    if (!isSessionToken(token)) {
      res.status(401).json({ error: "Not authenticated" });
      return;
    }
    const user = await readSession(pool, token);
    if (!user) {
      res.status(401).json({ error: "Session invalid or expired" });
      return;
    }
    res.json({ user });
  });

  router.post("/logout", async (req, res) => {
    const token = req.cookies[SESSION_COOKIE];
    if (isSessionToken(token)) {
      await pool.query("DELETE FROM sessions WHERE token_hash = $1", [hashToken(token)]);
    }
    const challenge = req.cookies[CHALLENGE_COOKIE];
    if (isSessionToken(challenge)) {
      await pool.query("DELETE FROM auth_nonces WHERE challenge_hash = $1", [hashToken(challenge)]);
    }
    res.clearCookie(SESSION_COOKIE, sessionOptions);
    res.clearCookie(SESSION_COOKIE, legacySessionOptions);
    res.clearCookie(CHALLENGE_COOKIE, challengeOptions);
    res.json({ success: true });
  });
  return router;
}
