export type ResaleVariant = "ERC721" | "ERC1155";
export interface PublicListing {
  id: string;
  eventId: string;
  categoryId: string;
  title: string;
  venue: string;
  category: string;
  variant: ResaleVariant;
  priceMinor: string;
  faceValueMinor: string;
  expiresAt: string;
  admissionStartsAt: string;
  benefitsMask: number;
  seat: { section: string; row: string; label: string } | null;
  currency: "EUR";
  availability: "AVAILABLE";
  checkoutEnabled: boolean;
}
export interface ListingPage {
  listings: PublicListing[];
  nextAfter: string | null;
  verifiedBlock: string;
}
export interface ListingDetail {
  listing: PublicListing;
  verifiedBlock: string;
}
export interface ResaleFilters {
  q: string;
  category: string;
  variant: string;
  minPrice: string;
  maxPrice: string;
}
const allowed = [
  "q",
  "category",
  "variant",
  "eventId",
  "categoryId",
  "minPriceMinor",
  "maxPriceMinor",
  "after",
] as const;
export function resaleCataloguePath(params: URLSearchParams) {
  const valid = new URLSearchParams();
  for (const name of allowed)
    if (params.has(name))
      for (const value of params.getAll(name)) valid.append(name, value);
  return "/api/public/resale" + (valid.size ? "?" + valid : "");
}
export function listingDetailPath(id: string) {
  return "/api/public/resale/" + encodeURIComponent(id);
}
export function cents(value: string): string | undefined {
  const x = value.trim();
  if (!x) return undefined;
  if (!/^\d{1,6}(?:[.,]\d{1,2})?$/.test(x))
    throw new Error(
      "Enter a nonnegative EUR amount with at most two decimals.",
    );
  const [whole, fraction = ""] = x.replace(",", ".").split(".");
  const n = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
  if (n > 10_000_000n) throw new Error("Price cannot exceed €100,000.");
  return String(n);
}
export function filterParams(current: URLSearchParams, filter: ResaleFilters) {
  const min = cents(filter.minPrice),
    max = cents(filter.maxPrice);
  if (min !== undefined && max !== undefined && BigInt(min) > BigInt(max))
    throw new Error("Minimum price cannot exceed maximum price.");
  const next = new URLSearchParams();
  for (const key of ["eventId", "categoryId"])
    if (current.get(key)) next.set(key, current.get(key)!);
  if (filter.q.trim()) next.set("q", filter.q.trim());
  if (filter.category.trim()) next.set("category", filter.category.trim());
  if (filter.variant) next.set("variant", filter.variant);
  if (min !== undefined) next.set("minPriceMinor", min);
  if (max !== undefined) next.set("maxPriceMinor", max);
  return next;
}
export const eur = (minor: string) =>
  new Intl.NumberFormat(undefined, {
    style: "currency",
    currency: "EUR",
  }).format(Number(minor) / 100);
export function formatTime(seconds: string) {
  const d = new Date(Number(seconds) * 1000);
  return Number.isNaN(d.getTime())
    ? "Unavailable"
    : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}
export const minorInput = (minor: string | null) =>
  minor !== null && /^\d+$/.test(minor) ? (Number(minor) / 100).toFixed(2) : "";
export const benefits = [
  { bit: 1, label: "Priority entrance" },
  { bit: 2, label: "VIP lounge" },
  { bit: 4, label: "Merchandise" },
  { bit: 8, label: "Meet and greet" },
  { bit: 16, label: "Parking" },
  { bit: 32, label: "Backstage access" },
] as const;
