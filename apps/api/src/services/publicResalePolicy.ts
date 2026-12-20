import { z } from "zod";
import type { Address, Hex } from "viem";
import { equalHex } from "../blockchain/resaleIntents.js";

const minor = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,7})$/)
  .refine((x) => Number(x) <= 10_000_000);
const uuid = z
  .string()
  .uuid()
  .transform((x) => x.toLowerCase());
const cursor = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,7}):[0-9a-fA-F-]{36}$/)
  .transform((x) => {
    const [price, id] = x.split(":");
    return { price, id };
  })
  .pipe(z.object({ price: minor, id: uuid }));
export const publicResaleId = uuid;
export const publicResaleQuery = z
  .object({
    q: z.string().trim().max(120).default(""),
    category: z.string().trim().max(80).default(""),
    eventId: uuid.optional(),
    categoryId: uuid.optional(),
    variant: z.enum(["ERC721", "ERC1155"]).optional(),
    minPriceMinor: minor.optional(),
    maxPriceMinor: minor.optional(),
    after: cursor.optional(),
  })
  .strict()
  .refine(
    (q) =>
      q.minPriceMinor === undefined ||
      q.maxPriceMinor === undefined ||
      BigInt(q.minPriceMinor) <= BigInt(q.maxPriceMinor),
  );
export type PublicResaleQuery = z.output<typeof publicResaleQuery>;
export const PAGE_SIZE = 12;
export const cursorFor = (r: { price_minor: string; id: string }) =>
  r.price_minor + ":" + r.id;

export interface LiveListing {
  seller: Address;
  tokenId: bigint;
  priceMinor: bigint;
  expiresAt: bigint;
  status: number;
}
export interface ListingTerms {
  seller: Address;
  tokenId: bigint;
  priceMinor: bigint;
  expiresAt: bigint;
  listingHash: Hex;
  intentNonce: bigint;
}
export function liveListingMatches(
  expected: ListingTerms,
  actual: LiveListing,
  latest: Hex,
  nonce: bigint,
  chainTime: bigint,
  dbTime: bigint,
) {
  return (
    actual.status === 1 &&
    equalHex(actual.seller, expected.seller) &&
    actual.tokenId === expected.tokenId &&
    actual.priceMinor === expected.priceMinor &&
    actual.expiresAt === expected.expiresAt &&
    equalHex(latest, expected.listingHash) &&
    nonce === expected.intentNonce + 1n &&
    actual.expiresAt > chainTime &&
    actual.expiresAt > dbTime
  );
}
export interface PublicListingFields {
  id: string;
  eventId: string;
  categoryId: string;
  title: string;
  venue: string;
  category: string;
  variant: "ERC721" | "ERC1155";
  priceMinor: string;
  faceValueMinor: string;
  expiresAt: string;
  admissionStartsAt: string;
  benefitsMask: number;
  seat: { section: string; row: string; label: string } | null;
}
export function publicResaleListing(x: PublicListingFields) {
  // Explicit whitelist. No wallet, original order, token ID, signature, raw tx or support request.
  return {
    id: x.id,
    eventId: x.eventId,
    categoryId: x.categoryId,
    title: x.title,
    venue: x.venue,
    category: x.category,
    variant: x.variant,
    priceMinor: x.priceMinor,
    faceValueMinor: x.faceValueMinor,
    expiresAt: x.expiresAt,
    admissionStartsAt: x.admissionStartsAt,
    benefitsMask: x.benefitsMask,
    seat: x.seat
      ? { section: x.seat.section, row: x.seat.row, label: x.seat.label }
      : null,
    currency: "EUR" as const,
    availability: "AVAILABLE" as const,
    checkoutEnabled:
      process.env.NODE_ENV === "development" &&
      process.env.MOCK_PAYMENTS_ONLY === "true",
  };
}
export type PublicResaleListing = ReturnType<typeof publicResaleListing>;
