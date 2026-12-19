import type { Session } from "../checkout/checkoutApi";

export interface TicketReference {
  orderId: string;
  tokenId: string;
  variant: "ERC721" | "ERC1155";
  contractAddress: string;
}
export interface Eligibility {
  eligible: boolean;
  reason: string | null;
  primaryOrderId: string;
  tokenId: string;
  variant: TicketReference["variant"];
  marketplaceId: string;
  marketplaceAddress: string;
  ticketAddress: string;
  deploymentKey: string;
  nonce: string;
  maxResalePriceMinor: string;
  resaleEndsAt: string;
  serverTime: string;
  verifiedBlock: string;
  verifiedBlockHash: string;
}
export interface ListingTerms {
  primaryOrderId: string;
  priceMinor: string;
  expiresAt: string;
}
export interface PreparedListing extends ListingTerms {
  marketplaceId: string;
  deploymentKey: string;
  nonce: string;
  deadline: string;
  digest: string;
  variant: TicketReference["variant"];
}
export interface SignedListing extends ListingTerms {
  marketplaceId: string;
  deploymentKey: string;
  nonce: string;
  deadline: string;
  signature: string;
  requestKey: string;
}
export interface Listing {
  id: string;
  primaryOrderId: string;
  marketplaceId: string;
  tokenId: string;
  variant: TicketReference["variant"];
  ticketAddress: string;
  requestKey: string;
  listingHash: string;
  priceMinor: string;
  signatureDeadline: string;
  expiresAt: string;
  createdAt: string;
  status: "PENDING" | "ACTIVE" | "FAILED" | "FILLED" | "CANCELLED" | "EXPIRED";
  registration: string;
  currency: "EUR";
}
export interface ListingPage {
  listings: Listing[];
  nextCursor: string | null;
}
async function request<T>(path: string, u: Session, body?: object): Promise<T> {
  const r = await fetch("/api/resale-listings" + path, {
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
  if (!r.ok)
    throw new Error(
      typeof result?.error === "string" ? result.error : `Listing request failed (HTTP ${r.status})`,
    );
  if (!result) throw new Error("Listing response unavailable; refresh before retrying");
  return result as T;
}
export const checkEligibility = (u: Session, primaryOrderId: string) =>
  request<Eligibility>("/eligibility", u, { primaryOrderId });
export const prepareListing = (u: Session, terms: ListingTerms) =>
  request<PreparedListing>("/prepare", u, terms);
export const submitListing = (u: Session, signed: SignedListing) => request<Listing>("/", u, signed);
export const fetchListings = (u: Session, after: string | null) =>
  request<ListingPage>(`/mine${after ? `?after=${encodeURIComponent(after)}` : ""}`, u);
