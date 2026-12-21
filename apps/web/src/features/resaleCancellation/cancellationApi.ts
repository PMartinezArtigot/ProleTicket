import type { Session } from "../checkout/checkoutApi";
export interface CancellationQuote {
  id: string;
  quoteHash: string;
  totalMinor: string;
  gasFeeMinor: string;
  gasUnits: string;
  gasPriceWei: string;
  expiresAt: string;
  live: boolean;
  currency: "EUR";
}
export interface Cancellation {
  id: string;
  listingId: string;
  listingStatus: string;
  status:
    | "HELD"
    | "CAPTURED"
    | "COMPLETED"
    | "REVERSED"
    | "EXPIRED"
    | "DECLINED";
  expiresAt: string;
  listingHash: string;
  marketplaceId: string;
  marketplaceAddress: string;
  ticketAddress: string;
  deploymentKey: string;
  variant: "ERC721" | "ERC1155";
  tokenId: string;
  nonce: string;
  quote: CancellationQuote | null;
  payment: {
    decision: "CAPTURED" | "DECLINED";
    reference: string;
    amountMinor: string;
    reversalReason: string | null;
  } | null;
}
export interface PreparedCancellation {
  reservationId: string;
  listingId: string;
  quoteId: string;
  quoteHash: string;
  marketplaceId: string;
  variant: string;
  deploymentKey: string;
  nonce: string;
  deadline: string;
  digest: string;
  totalMinor: string;
  currency: "EUR";
}
export interface CancellationPayment {
  reservationId: string;
  quoteId: string;
  marketplaceId: string;
  deploymentKey: string;
  nonce: string;
  deadline: string;
  signature: string;
  totalMinor: string;
  scenario: "APPROVE" | "DECLINE";
  accepted: true;
}
async function request<T>(u: Session, path: string, body?: object): Promise<T> {
  const r = await fetch("/api/resale-listings/cancellation" + path, {
    credentials: "same-origin",
    cache: "no-store",
    signal: AbortSignal.timeout(60000),
    headers: {
      "X-Expected-User-Id": u.userId,
      "X-Expected-Wallet": u.address,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
  });
  const result = await r.json().catch(() => null);
  if (!r.ok || !result)
    throw new Error(
      typeof result?.error === "string"
        ? result.error
        : `Cancellation request failed (HTTP ${r.status}); refresh or retry the same request`,
    );
  return result as T;
}
export const fetchCancellation = (u: Session, id: string) =>
  request<{ reservation: Cancellation | null }>(
    u,
    "/listing/" + encodeURIComponent(id),
  );
export const reserveCancellation = (
  u: Session,
  listingId: string,
  requestKey: string,
) => request<Cancellation>(u, "/reserve", { listingId, requestKey });
export const quoteCancellation = (u: Session, reservationId: string) =>
  request<CancellationQuote>(u, "/quote", { reservationId });
export const prepareCancellation = (
  u: Session,
  reservationId: string,
  quoteId: string,
) => request<PreparedCancellation>(u, "/prepare", { reservationId, quoteId });
export const payCancellation = (u: Session, body: CancellationPayment) =>
  request<Cancellation>(u, "/pay", body);
