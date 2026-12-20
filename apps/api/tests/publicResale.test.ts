import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import express from "express";
import type { Pool } from "pg";
import { getAddress, keccak256, toHex } from "viem";
import { createPublicResaleRouter } from "../src/routes/publicResale.js";
import type { PublicResaleReader } from "../src/services/publicResaleCatalogue.js";
import {
  publicResaleQuery,
  liveListingMatches,
  publicResaleListing,
  cursorFor,
} from "../src/services/publicResalePolicy.js";

const id = randomUUID(),
  eventId = randomUUID(),
  categoryId = randomUUID();
const privateExtras = {
  sellerWallet: "private",
  sellerUserId: id,
  signature: "private",
  primaryOrderId: id,
  signedTransaction: "private",
  assistanceMask: 7,
};
const fixture = publicResaleListing({
  id,
  eventId,
  categoryId,
  title: "Concert",
  venue: "Venue",
  category: "VIP",
  variant: "ERC721",
  priceMinor: "3500",
  faceValueMinor: "4000",
  expiresAt: "2000",
  admissionStartsAt: "2100",
  benefitsMask: 3,
  seat: { section: "A", row: "2", label: "14" },
  ...privateExtras,
});
test("strict catalogue query accepts bounded minor amounts, IDs and keyset cursor", () => {
  const parsed = publicResaleQuery.parse({
    q: " Music ",
    category: "VIP",
    variant: "ERC721",
    eventId,
    categoryId,
    minPriceMinor: "0",
    maxPriceMinor: "10000000",
    after: cursorFor({ price_minor: "3500", id }),
  });
  assert.equal(parsed.q, "Music");
  assert.equal(parsed.minPriceMinor, "0");
  assert.deepEqual(parsed.after, { price: "3500", id });
});
test("query rejects duplicate, hidden, invalid, reversed and unbounded fields", () => {
  for (const raw of [
    { q: ["a", "b"] },
    { sellerWallet: "a" },
    { eventId: "1" },
    { variant: "erc721" },
    { minPriceMinor: "1.50" },
    { maxPriceMinor: "10000001" },
    { minPriceMinor: "2", maxPriceMinor: "1" },
    { after: `1:${id}x` },
    { after: `10000001:${id}` },
    { q: "x".repeat(121) },
  ])
    assert.equal(publicResaleQuery.safeParse(raw).success, false);
});
test("public projection exposes only whitelisted ticket facts", () => {
  for (const field of Object.keys(privateExtras))
    assert.equal(field in fixture, false);
  assert.deepEqual(fixture.seat, { section: "A", row: "2", label: "14" });
  assert.equal(
    fixture.checkoutEnabled,
    process.env.NODE_ENV === "development" &&
      process.env.MOCK_PAYMENTS_ONLY === "true",
  );
  assert.equal(fixture.currency, "EUR");
  assert.deepEqual(
    Object.keys(fixture).sort(),
    [
      "id",
      "eventId",
      "categoryId",
      "title",
      "venue",
      "category",
      "variant",
      "priceMinor",
      "faceValueMinor",
      "expiresAt",
      "admissionStartsAt",
      "benefitsMask",
      "seat",
      "currency",
      "availability",
      "checkoutEnabled",
    ].sort(),
  );
});
const seller = getAddress("0x" + "1".repeat(40)),
  hash = keccak256(toHex("listing"));
const terms = {
  seller,
  tokenId: 1n,
  priceMinor: 3500n,
  expiresAt: 2000n,
  listingHash: hash,
  intentNonce: 3n,
};
const actual = {
  seller,
  tokenId: 1n,
  priceMinor: 3500n,
  expiresAt: 2000n,
  status: 1,
};
test("active live listing binds seller, price, token, expiry, nonce and latest listing", () => {
  assert.equal(liveListingMatches(terms, actual, hash, 4n, 1000n, 1000n), true);
  for (const change of [
    { seller: getAddress("0x" + "2".repeat(40)) },
    { tokenId: 2n },
    { priceMinor: 3499n },
    { expiresAt: 2001n },
    { status: 0 },
    { status: 2 },
    { status: 3 },
    { status: 4 },
    { status: 5 },
    { status: 6 },
  ])
    assert.equal(
      liveListingMatches(
        terms,
        { ...actual, ...change },
        hash,
        4n,
        1000n,
        1000n,
      ),
      false,
    );
  assert.equal(
    liveListingMatches(
      terms,
      actual,
      keccak256(toHex("other")),
      4n,
      1000n,
      1000n,
    ),
    false,
  );
  assert.equal(
    liveListingMatches(terms, actual, hash, 5n, 1000n, 1000n),
    false,
  );
});
test("either clock at expiry hides the listing", () => {
  assert.equal(
    liveListingMatches(terms, actual, hash, 4n, 2000n, 1000n),
    false,
  );
  assert.equal(
    liveListingMatches(terms, actual, hash, 4n, 1000n, 2000n),
    false,
  );
});
async function server(
  reader: PublicResaleReader,
  fn: (base: string) => Promise<void>,
) {
  const app = express();
  app.use("/api/public/resale", createPublicResaleRouter({} as Pool, reader));
  const s = app.listen(0, "127.0.0.1");
  try {
    await new Promise<void>((resolve, reject) => {
      s.once("listening", resolve);
      s.once("error", reject);
    });
    const a = s.address();
    assert.ok(a && typeof a !== "string");
    await fn(`http://127.0.0.1:${a.port}/api/public/resale`);
  } finally {
    await new Promise<void>((resolve, reject) =>
      s.close((e) => (e ? reject(e) : resolve())),
    );
  }
}
const reader: PublicResaleReader = {
  list: async () => ({
    listings: [fixture],
    nextAfter: null,
    verifiedBlock: "123",
  }),
  detail: async (x) =>
    x === id ? { listing: fixture, verifiedBlock: "123" } : null,
};
test("public GET needs no login, is no-store, and unavailable detail returns 404", async () =>
  server(reader, async (base) => {
    const r = await fetch(base);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.equal((await r.json()).listings[0].id, id);
    const d = await fetch(base + "/" + id);
    assert.equal(d.status, 200);
    assert.deepEqual((await d.json()).listing, fixture);
    assert.equal((await fetch(base + "/" + randomUUID())).status, 404);
  }));
test("invalid queries never reach reader; router disallows writes", async () =>
  server(
    {
      list: async () => {
        throw new Error("should not run");
      },
      detail: async () => {
        throw new Error("should not run");
      },
    },
    async (base) => {
      for (const path of [
        "?sellerWallet=x",
        "?q=a&q=b",
        "?minPriceMinor=10&maxPriceMinor=1",
        "/not-a-uuid",
        `/${id}?secret=1`,
      ])
        assert.equal((await fetch(base + path)).status, 400);
      assert.equal((await fetch(base, { method: "POST" })).status, 405);
      assert.equal(
        (await fetch(base + "/" + id, { method: "DELETE" })).status,
        405,
      );
    },
  ));
test("verification failure returns bounded generic message and no private error", async () =>
  server(
    {
      list: async () => {
        throw new Error("SENSITIVE");
      },
      detail: reader.detail,
    },
    async (base) => {
      const r = await fetch(base);
      assert.equal(r.status, 503);
      assert.equal(r.headers.get("cache-control"), "no-store");
      assert.doesNotMatch(await r.text(), /SENSITIVE/);
    },
  ));
test("query filter forwarding preserves exact cursor", async () =>
  server(
    {
      ...reader,
      list: async (q) => {
        assert.equal(q.q, "Music");
        assert.deepEqual(q.after, { price: "3500", id });
        return reader.list(q);
      },
    },
    async (base) => {
      const r = await fetch(
        base + "?" + new URLSearchParams({ q: "Music", after: "3500:" + id }),
      );
      assert.equal(r.status, 200);
    },
  ));
