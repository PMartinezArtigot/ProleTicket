import assert from "node:assert/strict";
import { test } from "node:test";
import {
  matchingSession,
  secondsLeft,
  canPay,
} from "../src/features/resaleCheckout/resaleCheckoutApi";
import type {
  Reservation,
  Quote,
} from "../src/features/resaleCheckout/resaleCheckoutApi";
const now = Date.parse("2026-12-20T12:00:00Z");
const r: Reservation = {
  id: "r",
  listingId: "l",
  status: "HELD",
  expiresAt: new Date(now + 300000).toISOString(),
  priceMinor: "3500",
  ticket: {
    title: "Concert",
    venue: "Arena",
    category: "GA",
    variant: "ERC1155",
    seat: null,
  },
  quote: null,
  payment: null,
};
const q: Quote = {
  id: "q",
  priceMinor: "3500",
  gasUnits: "200000",
  gasPriceWei: "1000000000",
  gasFeeMinor: "72",
  listingAllocationMinor: "10",
  adminMinor: "100",
  managementFeeMinor: "182",
  totalMinor: "3682",
  currency: "EUR",
  expiresAt: new Date(now + 120000).toISOString(),
  live: true,
};
test("linked customer must match wallet and local chain", () => {
  const u = {
    userId: "id",
    address: "0xAa",
    chainId: 31337,
    roles: ["CUSTOMER"],
  };
  assert.equal(matchingSession(u, "0xaa", 31337), true);
  assert.equal(matchingSession(u, "0xbb", 31337), false);
  assert.equal(matchingSession(u, "0xaa", 1), false);
  assert.equal(
    matchingSession({ ...u, roles: ["ORGANIZER"] }, "0xaa", 31337),
    false,
  );
});
test("countdown clamps and requires unexpired accepted quote and hold", () => {
  assert.equal(secondsLeft(q.expiresAt, now), 120);
  assert.equal(secondsLeft(q.expiresAt, now + 121000), 0);
  assert.equal(canPay(r, q, now, true, "APPROVE"), true);
  assert.equal(canPay(r, q, now, false, "APPROVE"), false);
  assert.equal(canPay(r, q, now + 120000, true, "APPROVE"), false);
  assert.equal(
    canPay({ ...r, status: "CAPTURED" }, q, now, true, "APPROVE"),
    false,
  );
  assert.equal(
    canPay(
      { ...r, expiresAt: new Date(now + 15000).toISOString() },
      q,
      now,
      true,
      "APPROVE",
    ),
    false,
  );
  assert.equal(
    canPay(
      { ...r, expiresAt: new Date(now + 15000).toISOString() },
      q,
      now,
      true,
      "DECLINE",
    ),
    true,
  );
});
