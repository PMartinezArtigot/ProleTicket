import assert from "node:assert/strict";
import { test } from "node:test";
import {
  fetchTickets,
  saveAssistance,
} from "../src/features/tickets/ticketsApi";
import type { Ticket } from "../src/features/tickets/ticketsApi";
import type { Session } from "../src/features/checkout/checkoutApi";
const user = {
  userId: "11111111-1111-4111-8111-111111111111",
  address: "0x1111111111111111111111111111111111111111",
  chainId: 31337,
  roles: ["CUSTOMER"],
} as Session;
const t = {
  orderId: "22222222-2222-4222-8222-222222222222",
  ownerGeneration: "2",
  assistance: { selections: [16], revision: 1 },
} as Ticket;
test("fetch uses matching session headers, no-store, and cursor", async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async (url, init) => {
      assert.equal(url, "/api/my-tickets/mine?after=" + t.orderId);
      assert.equal(init?.cache, "no-store");
      assert.equal(init?.credentials, "same-origin");
      assert.equal(
        new Headers(init?.headers).get("X-Expected-Wallet"),
        user.address,
      );
      return Response.json({ tickets: [], nextCursor: null });
    };
    await fetchTickets(user, t.orderId);
  } finally {
    globalThis.fetch = original;
  }
});
test("assistance edit binds current generation and revision, with no private previous owner data", async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async (url, init) => {
      assert.equal(url, "/api/my-tickets/" + t.orderId + "/assistance");
      assert.equal(init?.method, "POST");
      assert.deepEqual(JSON.parse(String(init?.body)), {
        expectedUserId: user.userId,
        expectedWallet: user.address,
        expectedOwnerGeneration: "2",
        expectedRevision: 1,
        selections: [32],
      });
      return Response.json({ revision: 2 });
    };
    assert.deepEqual(await saveAssistance(user, t, [32]), { revision: 2 });
  } finally {
    globalThis.fetch = original;
  }
});
