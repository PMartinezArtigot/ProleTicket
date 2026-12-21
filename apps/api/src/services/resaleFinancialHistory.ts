import type { Pool } from "pg";
import { z } from "zod";
import { parseIntent, uuidSchema, requireIntent } from "../blockchain/resaleIntents.js";
import type { ResaleActor } from "./resaleAuthorization.js";
import { recheck } from "./resaleCheckout.js";

const cursor = z
  .string()
  .max(48)
  .refine((value) => {
    const match = /^(PAYMENT|SALE|LIST):(.+)$/.exec(value);
    return !!match && uuidSchema.safeParse(match[2]).success;
  });
export const financialHistoryQuery = z.object({ after: cursor.optional() }).strict();
export const FINANCIAL_PAGE_SIZE = 20;
type Row = {
  entry_id: string;
  occurred_at: Date;
  listing_id: string;
  reservation_id: string | null;
  kind: "BUY" | "CANCEL" | "SALE" | "LIST";
  status: string;
  payment_reference: string | null;
  title: string;
  variant: "ERC721" | "ERC1155";
  token_id: string;
  price_minor: string;
  gas_budget_minor: string;
  gas_cost_minor: string;
  admin_minor: string;
  listing_recovery_minor: string;
  charged_minor: string;
  gas_refund_minor: string;
  reversal_minor: string;
  seller_credit_minor: string;
};
export function financialEntry(row: Row) {
  return {
    id: row.entry_id,
    occurredAt: row.occurred_at.toISOString(),
    listingId: row.listing_id,
    reservationId: row.reservation_id,
    kind: row.kind,
    status: row.status,
    paymentReference: row.payment_reference,
    title: row.title,
    variant: row.variant,
    tokenId: row.token_id,
    currency: "EUR" as const,
    priceMinor: row.price_minor,
    gasBudgetMinor: row.gas_budget_minor,
    gasCostMinor: row.gas_cost_minor,
    adminMinor: row.admin_minor,
    listingRecoveryMinor: row.listing_recovery_minor,
    chargedMinor: row.charged_minor,
    gasRefundMinor: row.gas_refund_minor,
    reversalMinor: row.reversal_minor,
    sellerCreditMinor: row.seller_credit_minor,
    netMinor: String(
      BigInt(row.seller_credit_minor) +
        BigInt(row.gas_refund_minor) +
        BigInt(row.reversal_minor) -
        BigInt(row.charged_minor),
    ),
  };
}
export async function resaleFinancialHistory(pool: Pool, actor: ResaleActor, token: unknown, raw: unknown) {
  const { after } = parseIntent(financialHistoryQuery, raw);
  await recheck(pool, actor, token);
  // All cursor and page rows are scoped to both authenticated identity fields.
  // Stable sorting uses immutable payment/listing times or final receipt time.
  const result = await pool.query<Row>(
    `
    WITH owned AS (
      SELECT h.* FROM resale_financial_history h WHERE h.user_id=$1 AND h.wallet=$2
    )
    SELECT h.entry_id,h.occurred_at,h.listing_id,h.reservation_id,h.kind,h.status,h.payment_reference,
      e.title,m.variant,l.token_id::text,h.price_minor::text,h.gas_budget_minor::text,h.gas_cost_minor::text,
      h.admin_minor::text,h.listing_recovery_minor::text,h.charged_minor::text,h.gas_refund_minor::text,
      h.reversal_minor::text,h.seller_credit_minor::text
    FROM owned h JOIN resale_listings l ON l.id=h.listing_id
    JOIN resale_marketplaces m ON m.id=l.marketplace_uuid
    JOIN primary_orders o ON o.id=l.primary_order_uuid JOIN events e ON e.id=o.event_uuid
    WHERE ($3::text IS NULL OR (h.occurred_at,h.entry_id)<(
      SELECT c.occurred_at,c.entry_id FROM owned c WHERE c.entry_id=$3))
    ORDER BY h.occurred_at DESC,h.entry_id DESC LIMIT $4`,
    [actor.userId, actor.address.toLowerCase(), after ?? null, FINANCIAL_PAGE_SIZE + 1],
  );
  await recheck(pool, actor, token);
  const rows = result.rows.slice(0, FINANCIAL_PAGE_SIZE);
  requireIntent(
    rows.every((row) => row.occurred_at instanceof Date),
    "Recorded financial history unavailable",
    503,
  );
  return {
    entries: rows.map(financialEntry),
    nextCursor: result.rows.length > FINANCIAL_PAGE_SIZE ? rows[rows.length - 1].entry_id : null,
  };
}
