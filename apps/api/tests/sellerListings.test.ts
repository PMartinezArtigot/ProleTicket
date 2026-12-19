import assert from "node:assert/strict";
import { test } from "node:test";
import express from "express";
import cookieParser from "cookie-parser";
import type { Pool } from "pg";
import { createSellerListingsRouter, listingSubmissionSchema } from "../src/routes/sellerListings.js";
import { publicListing, sameSubmission } from "../src/services/sellerListings.js";

const id = "11111111-1111-4111-8111-111111111111",
  other = "22222222-2222-4222-8222-222222222222";
const wallet = "0x" + "a".repeat(40),
  foreign = "0x" + "b".repeat(40);
const token = "a".repeat(64),
  origin = "http://localhost:5173";
const user = {
  userId: id,
  address: wallet,
  chainId: 31337,
  roles: ["CUSTOMER"],
  expiresAt: new Date(Date.now() + 60_000),
};
const request = {
  primaryOrderId: id,
  priceMinor: "3500",
  expiresAt: "2000",
  marketplaceId: other,
  deploymentKey: "0x" + "1".repeat(64),
  nonce: "0",
  deadline: "1100",
  signature: "0x" + "2".repeat(130),
  requestKey: other,
};
type Row = Parameters<typeof publicListing>[0];
const row: Row = {
  id,
  primary_order_uuid: id,
  marketplace_uuid: other,
  deployment_key: request.deploymentKey,
  token_id: "1",
  variant: "ERC721",
  ticket_address: foreign,
  request_key: other,
  listing_hash: "0x" + "3".repeat(64),
  price_minor: "3500",
  intent_nonce: "0",
  signature: request.signature,
  signature_deadline_seconds: "1100",
  expires_seconds: "2000",
  created_at: new Date("2026-01-01T00:00:00Z"),
  status: "PENDING",
  unresolved: false,
  deadline_passed: false,
  expiry_passed: false,
};
process.env.NODE_ENV = "development";
process.env.MOCK_PAYMENTS_ONLY = "true";
process.env.APP_ORIGIN = origin;

test("submission schema accepts only exact signed intent terms plus request key", () => {
  assert.equal(listingSubmissionSchema.safeParse(request).success, true);
  for (const [key, value] of [
    ["userId", id],
    ["sellerWallet", wallet],
    ["tokenId", "1"],
    ["typedData", {}],
    ["call", {}],
    ["priceMinor", 3500],
    ["priceMinor", "3500.0"],
    ["requestKey", "invalid"],
    ["signature", "0x01"],
    ["nonce", "-1"],
  ]) {
    assert.equal(
      listingSubmissionSchema.safeParse({ ...request, [String(key)]: value }).success,
      false,
      String(key),
    );
  }
});
test("idempotency compares every immutable signed request field", () => {
  assert.ok(sameSubmission(row, listingSubmissionSchema.parse(request)));
  for (const [key, value] of [
    ["primaryOrderId", other],
    ["marketplaceId", id],
    ["deploymentKey", "0x" + "4".repeat(64)],
    ["priceMinor", "3499"],
    ["nonce", "1"],
    ["deadline", "1101"],
    ["expiresAt", "2001"],
    ["signature", "0x" + "5".repeat(130)],
    ["requestKey", id],
  ]) {
    assert.equal(
      sameSubmission(row, listingSubmissionSchema.parse({ ...request, [key]: value })),
      false,
      key,
    );
  }
});
test("public projection never returns signature or deployment key and distinguishes uncertain outcomes", () => {
  const visible = publicListing(row);
  assert.equal(visible.registration, "AWAITING_RELAY");
  for (const k of ["signature", "deployment_key", "deploymentKey", "signedTransaction", "seller_wallet"])
    assert.equal(k in visible, false);
  assert.equal(publicListing({ ...row, deadline_passed: true }).registration, "AUTHORIZATION_EXPIRED");
  assert.equal(publicListing({ ...row, deadline_passed: true, unresolved: true }).registration, "RECONCILE");
  assert.equal(
    publicListing({ ...row, status: "ACTIVE", expiry_passed: true }).registration,
    "EXPIRY_AWAITING_RECONCILIATION",
  );
});
const headers = {
  "X-Expected-User-Id": id,
  "X-Expected-Wallet": wallet,
  Cookie: `pt_session=${token}`,
  Origin: origin,
  "Content-Type": "application/json",
};
async function withRouter(
  u: unknown,
  fn: (base: string, queries: { sql: string; args: unknown[] }[]) => Promise<void>,
  rows: Row[] = [],
) {
  const queries: { sql: string; args: unknown[] }[] = [];
  const pool = {
    query: async (sql: string, args: unknown[] = []) => {
      queries.push({ sql, args });
      if (sql.includes("FROM sessions")) return { rows: u ? [u] : [] };
      if (sql.includes("resale_active_customer")) return { rows: [{ active: true }] };
      if (sql.includes("FROM resale_listings")) return { rows };
      throw new Error("Unexpected SQL");
    },
  } as unknown as Pool;
  const app = express();
  app.use(express.json(), cookieParser());
  app.use("/api/resale-listings", createSellerListingsRouter(pool));
  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    await fn(`http://127.0.0.1:${addr.port}/api/resale-listings`, queries);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  }
}
test("anonymous history requests are rejected and marked no-store", async () =>
  withRouter(null, async (base) => {
    const r = await fetch(base + "/mine", { headers });
    assert.equal(r.status, 401);
    assert.equal(r.headers.get("cache-control"), "no-store");
  }));
test("missing customer role, wrong chain and mismatching expected wallet are rejected", async () => {
  await withRouter({ ...user, roles: ["ORGANIZER"] }, async (base) =>
    assert.equal((await fetch(base + "/mine", { headers })).status, 403),
  );
  await withRouter({ ...user, chainId: 1 }, async (base) =>
    assert.equal((await fetch(base + "/mine", { headers })).status, 403),
  );
  await withRouter(user, async (base) =>
    assert.equal(
      (await fetch(base + "/mine", { headers: { ...headers, "X-Expected-Wallet": foreign } })).status,
      409,
    ),
  );
});
test("cross-origin and forged request fields are rejected before writes", async () =>
  withRouter(user, async (base, queries) => {
    const post = (body: unknown, originValue: string) =>
      fetch(base, {
        method: "POST",
        headers: { ...headers, Origin: originValue },
        body: JSON.stringify(body),
      });
    assert.equal((await post(request, "https://invalid.example")).status, 403);
    assert.equal((await post({ ...request, sellerWallet: foreign }, origin)).status, 400);
    assert.ok(queries.every((q) => q.sql.includes("FROM sessions")));
  }));
test("history pagination is restricted to the session user and wallet", async () =>
  withRouter(
    user,
    async (base, queries) => {
      const r = await fetch(base + "/mine?after=" + other, { headers });
      assert.equal(r.status, 200);
      const data = await r.json();
      assert.equal(data.listings[0].id, id);
      assert.equal("signature" in data.listings[0], false);
      const read = queries.find((q) => q.sql.includes("FROM resale_listings"));
      assert.deepEqual(read?.args, [id, wallet, other]);
      assert.match(read?.sql ?? "", /seller_user_id=\$1 AND l.seller_wallet=\$2/);
      assert.equal((await fetch(base + "/mine?userId=" + other, { headers })).status, 400);
    },
    [row],
  ));
test("exact duplicate submission returns the existing record without chain reads; changed terms conflict", async () =>
  withRouter(
    user,
    async (base) => {
      const post = (body: unknown) => fetch(base, { method: "POST", headers, body: JSON.stringify(body) });
      const first = await post(request);
      assert.equal(first.status, 200);
      assert.equal((await first.json()).id, id);
      assert.equal((await post({ ...request, priceMinor: "3499" })).status, 409);
    },
    [row],
  ));
