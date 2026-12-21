import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool } from "pg";
import { ticketSellerListings, type publicListing } from "../src/services/sellerListings.js";
const id = "11111111-1111-4111-8111-111111111111",
  other = "22222222-2222-4222-8222-222222222222";
const wallet = "0x" + "a".repeat(40),
  foreign = "0x" + "b".repeat(40);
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

const actor = { userId: other, address: "0x" + wallet.slice(2).toUpperCase() };
const ticket = { orderId: id, ownerGeneration: "3", tokenId: "1", contractAddress: foreign };
const current = { ...row, generation: "3", status: "ACTIVE" as const };
function fake(rows: (Row & { generation: string })[], ids = [id]) {
  return {
    query: async (sql: string, params: unknown[]) => {
      assert.deepEqual(params, [other, wallet, ids]);
      assert.match(sql, /curr.generation=l.owner_generation/);
      assert.match(sql, /l.seller_user_id=\$1 AND l.seller_wallet=\$2/);
      assert.match(sql, /o.ticket_deployment_uuid=m.ticket_deployment_uuid/);
      return { rows };
    },
  } as unknown as Pool;
}
test("resolves the seller's page once, distinguishing equal token IDs on different contracts", async () => {
  const second = { ...ticket, orderId: other, contractAddress: wallet };
  const rows = [
    current,
    { ...current, id: other, primary_order_uuid: other, variant: "ERC1155" as const, ticket_address: wallet },
  ];
  const result = await ticketSellerListings(fake(rows, [id, other]), actor, [ticket, second]);
  assert.equal(result.size, 2);
  assert.equal(result.get(id)?.variant, "ERC721");
  assert.equal(result.get(other)?.variant, "ERC1155");
  assert.equal(result.get(id)?.registration, "ACTIVE");
  assert.equal("signature" in result.get(id)!, false);
});
test("prior sales, stale owners and mismatched contract or token never provide a cancellation target", async () => {
  for (const mismatch of [
    { generation: "2" },
    { token_id: "9" },
    { primary_order_uuid: other },
    { ticket_address: wallet },
    ...(["FILLED", "EXPIRED", "FAILED", "CANCELLED"] as const).map((status) => ({ status })),
  ]) {
    const result = await ticketSellerListings(fake([{ ...current, ...mismatch }]), actor, [ticket]);
    assert.equal(result.size, 0);
  }
});
test("pending registration and reconciliation keep their actual status", async () => {
  const pending = await ticketSellerListings(fake([{ ...row, generation: "3" }]), actor, [ticket]);
  assert.equal(pending.get(id)?.registration, "AWAITING_RELAY");
  const reconciling = await ticketSellerListings(fake([{ ...current, unresolved: true }]), actor, [ticket]);
  assert.equal(reconciling.get(id)?.registration, "RECONCILE");
});
test("empty or non-mock ticket pages perform no lookup", async () => {
  const db = {} as Pool;
  assert.equal((await ticketSellerListings(db, actor, [])).size, 0);
  process.env.MOCK_PAYMENTS_ONLY = "false";
  try {
    assert.equal((await ticketSellerListings(db, actor, [ticket])).size, 0);
  } finally {
    process.env.MOCK_PAYMENTS_ONLY = "true";
  }
});
