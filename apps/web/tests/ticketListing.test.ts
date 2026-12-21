import { test } from "node:test";
import assert from "node:assert/strict";
import { currentSellerListing } from "../src/features/tickets/ticketListing";
import type { Listing } from "../src/features/resale/resaleApi";

const listing: Listing = {
  id: "current",
  primaryOrderId: "original",
  marketplaceId: "market",
  tokenId: "1",
  variant: "ERC721",
  ticketAddress: "0x" + "ab".repeat(20),
  requestKey: "key",
  listingHash: "hash",
  priceMinor: "14000",
  signatureDeadline: "100",
  expiresAt: "200",
  createdAt: "2026-12-20T23:00:00Z",
  status: "ACTIVE",
  registration: "ACTIVE",
  currency: "EUR",
};
const ticket = {
  orderId: "original",
  variant: "ERC721" as const,
  tokenId: "1",
  contractAddress: "0x" + "AB".repeat(20),
  resaleListingId: "purchase",
  sellerListing: listing,
};
test("an active listing is actionable independently of the listing history page", () => {
  assert.equal(currentSellerListing(ticket)?.id, "current");
  assert.equal(
    currentSellerListing({
      ...ticket,
      variant: "ERC1155",
      sellerListing: { ...listing, variant: "ERC1155" },
    })?.id,
    "current",
  );
});
test("a purchase link or historical listing is never a cancellation target", () => {
  assert.equal(currentSellerListing({ ...ticket, sellerListing: null }), null);
  assert.equal(
    currentSellerListing({ ...ticket, resaleListingId: "current" }),
    null,
  );
  for (const status of ["CANCELLED", "FAILED", "FILLED", "EXPIRED"] as const) {
    assert.equal(
      currentSellerListing({
        ...ticket,
        sellerListing: { ...listing, status },
      }),
      null,
    );
  }
});
test("rejects a listing for another order, variant, contract or token", () => {
  for (const mismatch of [
    { orderId: "other" },
    { variant: "ERC1155" as const },
    { contractAddress: "0x" + "ac".repeat(20) },
    { tokenId: "2" },
  ]) {
    assert.equal(currentSellerListing({ ...ticket, ...mismatch }), null);
  }
});
test("an expired unsigned registration allows a new sale, but a pending registration still blocks one", () => {
  const pending = {
    ...listing,
    status: "PENDING" as const,
    registration: "AWAITING_RELAY",
  };
  assert.equal(
    currentSellerListing({ ...ticket, sellerListing: pending })?.status,
    "PENDING",
  );
  assert.equal(
    currentSellerListing({
      ...ticket,
      sellerListing: { ...pending, registration: "AUTHORIZATION_EXPIRED" },
    }),
    null,
  );
});
