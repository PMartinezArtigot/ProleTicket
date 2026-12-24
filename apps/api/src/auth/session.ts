import { CHAIN_ID, network } from "../blockchain/network.js";
import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { CookieOptions } from "express";

export const SESSION_COOKIE = network.testnet ? "pt_testnet_session" : "pt_session";
export const CHALLENGE_COOKIE = network.testnet ? "pt_testnet_challenge" : "pt_challenge";

export const ROLES = [
  "CUSTOMER", "ORGANIZER", "VENUE_STAFF", "ADMINISTRATOR",
] as const;
export type Role = (typeof ROLES)[number];

export interface AuthenticatedUser {
  userId: string;
  address: string;
  chainId: number;
  roles: Role[];
  expiresAt: Date;
}

export function hashToken(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function isSessionToken(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

export function sessionCookieOptions(origin: URL): CookieOptions {
  return {
    httpOnly: true,
    secure: origin.protocol === "https:",
    sameSite: "strict",
    path: "/api",
  };
}

// Deliberately read roles from the database, not from a cookie or client input.
// A PoolClient can be used inside the role-change transaction.
export async function readSession(
  db: Pool | PoolClient,
  token: unknown,
): Promise<AuthenticatedUser | null> {
  if (!isSessionToken(token)) return null;

  const result = await db.query<AuthenticatedUser>(
    `SELECT u.id AS "userId", w.address,
            s.chain_id AS "chainId", s.expires_at AS "expiresAt",
            ARRAY(
              SELECT ur.role_name
              FROM user_roles ur
              WHERE ur.user_id = u.id
              ORDER BY ur.role_name
            ) AS roles
     FROM sessions s
     JOIN wallet_links w ON w.address = s.wallet_address
     JOIN users u ON u.id = w.user_id
     WHERE s.token_hash = $1
       AND s.expires_at > clock_timestamp()
       AND u.status = 'ACTIVE'`,
    [hashToken(token)],
  );
  const user = result.rows[0];
  return user && (!network.testnet || user.chainId === CHAIN_ID) ? user : null;
}
