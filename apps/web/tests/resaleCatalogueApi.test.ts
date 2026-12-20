import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cents,
  filterParams,
  resaleCataloguePath,
  listingDetailPath,
} from "../src/features/resaleCatalogue/resaleCatalogueApi";
const base = {
  q: " Music ",
  category: "VIP",
  variant: "ERC721",
  minPrice: "0",
  maxPrice: "42,50",
};
test("EUR cents are exact, including decimal comma and zero", () => {
  assert.equal(cents("42,50"), "4250");
  assert.equal(cents("0.01"), "1");
  assert.equal(cents("0"), "0");
  assert.equal(cents("100000"), "10000000");
  assert.equal(cents(""), undefined);
  for (const value of ["-1", "1.234", "1e2", "100000.01", "NaN", "x"])
    assert.throws(() => cents(value));
});
test("filters retain event/category scope, omit blank values, reset pagination", () => {
  const q = filterParams(
    new URLSearchParams({
      eventId: "event",
      categoryId: "cat",
      after: "3500:id",
    }),
    base,
  );
  assert.deepEqual(Object.fromEntries(q), {
    eventId: "event",
    categoryId: "cat",
    q: "Music",
    category: "VIP",
    variant: "ERC721",
    minPriceMinor: "0",
    maxPriceMinor: "4250",
  });
  assert.throws(() =>
    filterParams(q, { ...base, minPrice: "10", maxPrice: "9" }),
  );
});
test("public endpoint forwards only supported fields and safely encodes paths", () => {
  assert.equal(
    resaleCataloguePath(
      new URLSearchParams({
        q: "A & B",
        sellerWallet: "private",
        after: "1:id",
      }),
    ),
    "/api/public/resale?q=A+%26+B&after=1%3Aid",
  );
  assert.equal(listingDetailPath("x/y"), "/api/public/resale/x%2Fy");
});
