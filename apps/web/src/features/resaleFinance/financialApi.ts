import type { Session } from "../checkout/checkoutApi";
export interface FinancialEntry {
  id: string;
  occurredAt: string;
  listingId: string;
  reservationId: string | null;
  kind: "BUY" | "CANCEL" | "SALE" | "LIST";
  status: string;
  paymentReference: string | null;
  title: string;
  variant: "ERC721" | "ERC1155";
  tokenId: string;
  currency: "EUR";
  priceMinor: string;
  gasBudgetMinor: string;
  gasCostMinor: string;
  adminMinor: string;
  listingRecoveryMinor: string;
  chargedMinor: string;
  gasRefundMinor: string;
  reversalMinor: string;
  sellerCreditMinor: string;
  netMinor: string;
}
export interface FinancialPage {
  entries: FinancialEntry[];
  nextCursor: string | null;
}
export async function fetchFinancialHistory(
  session: Session,
  after: string | null,
): Promise<FinancialPage> {
  const query = after ? "?" + new URLSearchParams({ after }) : "";
  const response = await fetch(
    "/api/resale-listings/financial-history" + query,
    {
      credentials: "same-origin",
      cache: "no-store",
      signal: AbortSignal.timeout(60000),
      headers: {
        "X-Expected-User-Id": session.userId,
        "X-Expected-Wallet": session.address,
      },
    },
  );
  const result = await response.json().catch(() => null);
  if (!response.ok || !result)
    throw new Error(
      typeof result?.error === "string"
        ? result.error
        : "Financial history unavailable",
    );
  return result as FinancialPage;
}
// Integer formatting preserves cents across the full database bigint range.
export function financialMoney(minor: string) {
  const cents = BigInt(minor),
    magnitude = cents < 0n ? -cents : cents;
  return (
    (cents < 0n ? "−" : "") +
    "€" +
    (magnitude / 100n).toLocaleString("en-GB") +
    "." +
    (magnitude % 100n).toString().padStart(2, "0")
  );
}
