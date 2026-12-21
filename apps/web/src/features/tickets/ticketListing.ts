import type { Ticket } from "./ticketsApi";

// A purchase links to a filled listing. Only the current seller listing is actionable.
export function currentSellerListing(
  t: Pick<
    Ticket,
    | "orderId"
    | "variant"
    | "tokenId"
    | "contractAddress"
    | "resaleListingId"
    | "sellerListing"
  >,
) {
  const l = t.sellerListing;
  if (
    !l ||
    l.id === t.resaleListingId ||
    l.primaryOrderId !== t.orderId ||
    l.variant !== t.variant ||
    l.tokenId !== t.tokenId ||
    l.ticketAddress.toLowerCase() !== t.contractAddress.toLowerCase()
  )
    return null;
  if (l.status === "ACTIVE") return l;
  // A new eligibility check clears an expired, unsigned registration.
  if (l.status === "PENDING" && l.registration !== "AUTHORIZATION_EXPIRED")
    return l;
  return null;
}
