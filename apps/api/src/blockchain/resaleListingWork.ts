import type { PoolClient } from "pg";
import type { Address } from "viem";

/**
 * Read-only, deliberately conservative work discovery. Do not authorize work
 * or select a deployment from these rows: listingCycle must still verify the
 * chain, current registry, permissions and individual job before writing.
 *
 * Search the whole selected SQL database instead of trusting unverified
 * marketplace UUIDs. Stale rows may cause an extra verification, but must
 * never hide new work, expiry reconciliation or signed-attempt recovery.
 */
export async function hasResaleListingWork(
  db: Pick<PoolClient, "query">,
  signer: Address,
): Promise<boolean> {
  const { rows } = await db.query<{ has_work: boolean }>(
    `SELECT (
      EXISTS (
        SELECT 1 FROM resale_transaction_attempts a
        WHERE a.signer=$1 AND a.status='SIGNED'
      )
      OR EXISTS (
        SELECT 1 FROM resale_listings l
        WHERE l.status='PENDING'
          AND NOT EXISTS (
            SELECT 1 FROM resale_transaction_attempts a WHERE a.listing_uuid=l.id
          )
      )
      OR EXISTS (
        SELECT 1 FROM resale_listings l
        WHERE l.status='ACTIVE'
          AND NOT EXISTS (
            SELECT 1 FROM resale_transaction_attempts a
            WHERE a.listing_uuid=l.id AND a.status='SIGNED'
          )
          AND (
            l.expires_at<=statement_timestamp()
            OR EXISTS (
              SELECT 1 FROM resale_reservations r
              LEFT JOIN resale_cancellations c ON c.reservation_uuid=r.id
              WHERE r.listing_uuid=l.id AND r.status IN ('HELD','CAPTURED')
                AND (r.expires_at<=statement_timestamp()
                  OR (r.status='CAPTURED' AND c.signature_deadline<=statement_timestamp()))
            )
          )
      )
      OR EXISTS (
        SELECT 1 FROM resale_reservations r
        JOIN resale_listings l ON l.id=r.listing_uuid
        JOIN resale_cancellations c ON c.reservation_uuid=r.id
        WHERE l.status='ACTIVE' AND r.kind='CANCEL' AND r.status='CAPTURED'
          AND NOT EXISTS (
            SELECT 1 FROM resale_transaction_attempts a WHERE a.reservation_uuid=r.id
          )
      )
    ) AS has_work`,
    [signer.toLowerCase()],
  );
  // A malformed response is not evidence that the worker is idle.
  if (rows.length !== 1 || typeof rows[0].has_work !== "boolean") {
    throw new Error("Invalid resale listing work availability result");
  }
  return rows[0].has_work;
}

/** The local workflow remains unchanged. Sepolia idle cycles perform no RPC. */
export async function runListingCycleWhenNeeded(
  testnet: boolean,
  db: Pick<PoolClient, "query">,
  signer: Address,
  cycle: () => Promise<void>,
): Promise<boolean> {
  if (testnet && !await hasResaleListingWork(db, signer)) return false;
  await cycle();
  return true;
}
