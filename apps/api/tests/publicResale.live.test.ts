import "dotenv/config";
import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import { createPublicResaleReader } from "../src/services/publicResaleCatalogue.js";
import { publicResaleQuery } from "../src/services/publicResalePolicy.js";

test(
  "public catalogue lists a current verified resale and filters its exact identity",
  {
    skip: process.env.RUN_PUBLIC_RESALE_LIVE_TESTS !== "true",
    timeout: 120_000,
  },
  async () => {
    assert.equal(process.env.NODE_ENV, "development");
    assert.equal(process.env.PGHOST, "127.0.0.1");
    assert.equal(process.env.PGDATABASE, "proleticket");
    const pool = new pg.Pool({ max: 4, connectionTimeoutMillis: 5000 });
    try {
      const reader = createPublicResaleReader(pool);
      let next: string | null = null,
        found:
          | Awaited<ReturnType<typeof reader.list>>["listings"][number]
          | undefined;
      for (let n = 0; n < 10; n++) {
        const page = await reader.list(
          publicResaleQuery.parse(next ? { after: next } : {}),
        );
        found = page.listings[0];
        if (found || !page.nextAfter) break;
        next = page.nextAfter;
      }
      assert.ok(
        found,
        "Create a current available resale listing before running the live test",
      );
      const detail = await reader.detail(found.id);
      assert.ok(detail);
      assert.deepEqual(detail.listing, found);
      const page = await reader.list(
        publicResaleQuery.parse({
          eventId: found.eventId,
          categoryId: found.categoryId,
          variant: found.variant,
          minPriceMinor: found.priceMinor,
          maxPriceMinor: found.priceMinor,
        }),
      );
      assert.ok(
        page.listings.some((l) => l.id === found!.id) ||
          page.nextAfter !== null,
      );
      assert.deepEqual(
        Object.keys(found).sort(),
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
      assert.equal(
        found.checkoutEnabled,
        process.env.NODE_ENV === "development" &&
          process.env.MOCK_PAYMENTS_ONLY === "true",
      );
    } finally {
      await pool.end();
    }
  },
);
