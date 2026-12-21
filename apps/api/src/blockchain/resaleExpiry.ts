import type { PoolClient } from "pg";

/**
 * Reconcile only the supplied, verified marketplaces. The caller must hold
 * the relayer advisory lock. Keep each listing's transition in its own
 * autocommitted statement; expire_resale_listing is the existing SQL guard.
 */
export async function reconcileExpiredResaleListings(
  db: PoolClient,
  marketplaceIds: readonly string[],
) {
  if (marketplaceIds.length === 0) return [];

  // Use one database clock snapshot for candidate selection. An active listing
  // can expire without ever having a reservation. The confirmed LIST attempt
  // must NOT exclude it; only unresolved signed attempts block reconciliation.
  const due = await db.query<{ id: string }>(
    `SELECT l.id
      FROM resale_listings l
      LEFT JOIN LATERAL (
        SELECT min(least(r.expires_at, CASE WHEN r.status='CAPTURED' THEN c.signature_deadline END)) AS expires_at
        FROM resale_reservations r
        LEFT JOIN resale_cancellations c ON c.reservation_uuid=r.id
        WHERE r.listing_uuid=l.id
          AND r.status IN ('HELD','CAPTURED')
      ) buyer ON l.status='ACTIVE'
      WHERE l.marketplace_uuid=ANY($1::uuid[])
        AND (
          (l.status='PENDING' AND l.signature_deadline<=statement_timestamp()
            AND NOT EXISTS (
              SELECT 1 FROM resale_transaction_attempts a WHERE a.listing_uuid=l.id
            ))
          OR
          (l.status='ACTIVE'
            AND (l.expires_at<=statement_timestamp() OR buyer.expires_at<=statement_timestamp())
            AND NOT EXISTS (
              SELECT 1 FROM resale_transaction_attempts a
              WHERE a.listing_uuid=l.id AND a.status='SIGNED'
            ))
        )
      ORDER BY CASE WHEN l.status='PENDING' THEN l.signature_deadline
                    ELSE least(l.expires_at,buyer.expires_at) END, l.id
      LIMIT 50`,
    [marketplaceIds],
  );

  const results: Array<{ id: string; result: string }> = [];
  for (const { id } of due.rows) {
    // Don't wait behind a checkout or signing transaction. Materialize the
    // locked row before invoking the mutating function; the lock order is
    // listing first, reservation second, as in migration 016.
    // The function re-reads current state under lock, including signed
    // attempts that might have appeared after candidate selection.
    const { rows } = await db.query<{ id: string; result: string }>(
      `WITH locked AS MATERIALIZED (
        SELECT id FROM resale_listings
        WHERE id=$1 AND marketplace_uuid=ANY($2::uuid[])
        FOR UPDATE SKIP LOCKED
      )
      SELECT id, expire_resale_listing(id) AS result FROM locked`,
      [id, marketplaceIds],
    );
    results.push(...rows);
  }
  return results;
}
