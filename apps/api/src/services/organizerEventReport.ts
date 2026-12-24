import { CHAIN_ID } from "../blockchain/network.js";
import type { Pool, PoolClient } from "pg";
import type { AuthenticatedUser } from "../auth/session.js";
import { publicClient } from "../blockchain/client.js";
import { eventManagerV2Abi } from "../blockchain/eventManagerV2.js";
import { demand } from "../blockchain/venueStaffPolicy.js";
import { withOrganizerEventScope } from "./venueStaff.js";

type DB = Pool | PoolClient;
export interface ReportScope {
  eventUuid: string;
  managerDeploymentUuid: string;
  ticketDeploymentUuid: string;
  controllerUuid: string;
  eventId: string;
  verifiedBlock: string;
}

// Counts are SQL reconciliation evidence, not an RPC scan of each individual ticket.
// Each CTE has one grain (order, listing, completed transfer, receipt or holder).
// Keep amounts in integer EUR cents. In particular resale activity never increases
// primary issuance, and a VIP operation never increases venue entry.
export const reportSql = `
WITH orders AS MATERIALIZED (
  SELECT id, status, expires_at, face_value_minor
  FROM primary_orders
  WHERE event_uuid=$1 AND ticket_deployment_uuid=$3 AND event_id=$5::numeric
), issued AS MATERIALIZED (
  SELECT o.id, o.face_value_minor, i.token_id
  FROM orders o JOIN primary_issuance_attempts i ON i.order_uuid=o.id
  WHERE o.status='ISSUED' AND i.status='CONFIRMED'
    AND i.ticket_deployment_uuid=$3 AND i.receipt_block_number<=$6::bigint
), event_listings AS MATERIALIZED (
  SELECT l.id,l.status,l.expires_at,l.price_minor
  FROM issued i JOIN resale_listings l ON l.primary_order_uuid=i.id AND l.token_id=i.token_id
  JOIN resale_marketplaces m ON m.id=l.marketplace_uuid AND m.ticket_deployment_uuid=$3
), sales AS (
  SELECT l.id,l.price_minor
  FROM event_listings l JOIN resale_reservations r ON r.listing_uuid=l.id
  JOIN resale_transaction_attempts a ON a.reservation_uuid=r.id AND a.listing_uuid=l.id
  WHERE l.status='FILLED' AND r.kind='BUY' AND r.status='COMPLETED'
    AND a.operation='BUY' AND a.status='CONFIRMED' AND a.receipt_block_number<=$6::bigint
), admissions AS (
  SELECT r.benefit_bit
  FROM admission_redemption_receipts r
  JOIN admission_challenges c ON c.challenge=r.challenge AND c.benefit_bit=r.benefit_bit
  JOIN admission_credential_claims cl ON cl.challenge=c.challenge AND cl.token_id=r.token_id
  JOIN issued i ON i.id=cl.primary_order_uuid AND i.token_id=r.token_id
  WHERE c.event_uuid=$1 AND c.manager_deployment_uuid=$2 AND c.event_id=$5::numeric
    AND r.ticket_deployment_uuid=$3 AND r.controller_uuid=$4
    AND c.ticket_deployment_uuid=$3 AND c.controller_uuid=$4
    AND r.receipt_block_number<=$6::bigint
), holders AS (
  SELECT c.owner_user_id, bool_or(
    CASE WHEN c.generation=0 THEN coalesce(p.assistance_mask,0)>0
      ELSE coalesce(a.assistance_mask,n.needs_mask,0)>0 END
  ) AS requesting
  FROM issued i JOIN current_ticket_ownership c ON c.primary_order_uuid=i.id
  LEFT JOIN primary_ticket_assistance p ON p.order_uuid=i.id AND c.generation=0
  LEFT JOIN resale_pending_assistance n ON n.reservation_uuid=c.reservation_uuid
  LEFT JOIN resale_ticket_assistance a ON a.reservation_uuid=c.reservation_uuid
  WHERE c.generation=0 OR EXISTS (
    SELECT 1 FROM resale_ownership_history h
    WHERE h.primary_order_uuid=i.id AND h.generation=c.generation
      AND h.receipt_block_number<=$6::bigint
  )
  GROUP BY c.owner_user_id
), support AS (
  SELECT count(*) AS population,count(*) FILTER (WHERE requesting) AS requesting FROM holders
)
SELECT statement_timestamp() AS "asOf",
  (SELECT count(*) FROM orders WHERE status='RESERVED' AND expires_at>statement_timestamp()) AS "reserved",
  (SELECT count(*) FROM orders WHERE status='PAYMENT_AUTHORIZED') AS "paymentPending",
  (SELECT count(*) FROM issued) AS "issued",
  (SELECT coalesce(sum(face_value_minor),0) FROM issued) AS "primaryFaceValueMinor",
  (SELECT count(*) FROM event_listings WHERE status='PENDING') AS "pendingListings",
  (SELECT count(*) FROM event_listings WHERE status='ACTIVE' AND expires_at>statement_timestamp()) AS "activeListings",
  (SELECT count(*) FROM event_listings WHERE status='ACTIVE' AND expires_at<=statement_timestamp()) AS "expiredUnreconciled",
  (SELECT count(*) FROM sales) AS "completedResales",
  (SELECT coalesce(sum(price_minor),0) FROM sales) AS "resaleVolumeMinor",
  (SELECT count(*) FROM admissions WHERE benefit_bit=0) AS "entries",
  (SELECT count(*) FROM admissions WHERE benefit_bit<>0) AS "benefitsConsumed",
  -- Release only an event-level band, never raw support counts, denominators,
  -- per-category breakdowns, request types or individual holder data.
  CASE WHEN requesting<5 OR population-requesting<5 THEN 'SUPPRESSED'
       WHEN requesting<10 THEN '5-9'
       WHEN requesting<20 THEN '10-19'
       WHEN requesting<50 THEN '20-49'
       WHEN requesting<100 THEN '50-99'
       ELSE '100+' END AS "assistanceBand"
FROM support
`;

const countFields = [
  "reserved",
  "paymentPending",
  "issued",
  "pendingListings",
  "activeListings",
  "expiredUnreconciled",
  "completedResales",
  "entries",
  "benefitsConsumed",
] as const;
const moneyFields = ["primaryFaceValueMinor", "resaleVolumeMinor"] as const;
const bands = ["SUPPRESSED", "5-9", "10-19", "20-49", "50-99", "100+"] as const;

export function decodeReport(
  row: Record<string, unknown>,
  capacity: bigint,
  configured: bigint,
) {
  function count(key: string) {
    const value = row[key];
    demand(
      typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value),
      "Invalid report count",
      503,
    );
    const n = Number(value);
    demand(Number.isSafeInteger(n), "Report count exceeds safe range", 503);
    return n;
  }
  function amount(key: string) {
    const value = row[key];
    demand(
      typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value),
      "Invalid report amount",
      503,
    );
    return value;
  }
  demand(
    capacity > 0n &&
      capacity <= BigInt(Number.MAX_SAFE_INTEGER) &&
      configured >= 0n &&
      configured <= capacity,
    "Invalid event capacity",
    503,
  );
  const counts = Object.fromEntries(
    countFields.map((key) => [key, count(key)]),
  ) as Record<(typeof countFields)[number], number>;
  const amounts = Object.fromEntries(
    moneyFields.map((key) => [key, amount(key)]),
  ) as Record<(typeof moneyFields)[number], string>;
  demand(
    counts.issued <= Number(configured) &&
      counts.entries <= counts.issued &&
      counts.benefitsConsumed <= counts.entries * 6,
    "Inconsistent report evidence; reconcile event records",
    503,
  );
  demand(
    bands.includes(row.assistanceBand as (typeof bands)[number]),
    "Invalid support aggregate",
    503,
  );
  demand(
    row.asOf instanceof Date && Number.isFinite(row.asOf.getTime()),
    "Invalid report timestamp",
    503,
  );
  return {
    asOf: row.asOf.toISOString(),
    capacity: Number(capacity),
    configuredCapacity: Number(configured),
    ...counts,
    ...amounts,
    assistanceBand: row.assistanceBand as (typeof bands)[number],
  };
}

export async function readReportMetrics(
  db: DB,
  scope: ReportScope,
  capacity: bigint,
  configured: bigint,
) {
  const result = await db.query(reportSql, [
    scope.eventUuid,
    scope.managerDeploymentUuid,
    scope.ticketDeploymentUuid,
    scope.controllerUuid,
    scope.eventId,
    scope.verifiedBlock,
  ]);
  demand(result.rows.length === 1, "Event report unavailable", 503);
  return decodeReport(result.rows[0], capacity, configured);
}

export async function organizerEventReport(
  pool: Pool,
  actor: AuthenticatedUser,
  token: unknown,
  eventUuid: string,
) {
  return withOrganizerEventScope(
    pool,
    actor,
    token,
    eventUuid,
    async (db, scope) => {
      const ticket = scope.registry.parent.tickets.find(
        (t) => t.manager_deployment_uuid === scope.managerDeploymentUuid,
      );
      const controller = scope.registry.controllers.find(
        (c) => c.ticket_deployment_uuid === ticket?.id,
      );
      demand(ticket && controller, "Event report deployment unavailable", 503);
      const configured = await publicClient.readContract({
        address: scope.manager,
        abi: eventManagerV2Abi,
        functionName: "configuredSupply",
        args: [scope.eventId],
        blockNumber: scope.blockNumber,
      });
      const identity = {
        eventUuid: scope.eventUuid,
        managerDeploymentUuid: scope.managerDeploymentUuid,
        manager: scope.manager,
        eventId: String(scope.eventId),
        chainId: CHAIN_ID,
        userId: actor.userId,
        address: actor.address,
        verifiedBlock: String(scope.blockNumber),
      };
      await db.query("SET LOCAL statement_timeout = '10s'");
    const metrics = await readReportMetrics(
        db,
        {
          ...identity,
          ticketDeploymentUuid: ticket.id,
          controllerUuid: controller.id,
        },
        BigInt(scope.row.config.maxSupply),
        configured,
      );
      return {
        ...identity,
        status: ["DRAFT", "PUBLISHED", "CANCELLED", "COMPLETED"][scope.status],
        source: "RECORDED_EVIDENCE" as const,
        ...metrics,
      };
    },
  );
}
