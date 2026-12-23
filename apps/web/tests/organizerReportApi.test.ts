import assert from "node:assert/strict";
import { test } from "node:test";
import {
  validateReport,
  formatReportMoney,
  loadEventReport,
} from "../src/features/organizerReport/organizerReportApi";
import type { StaffEvent } from "../src/features/venueStaff/staffApi";

const event: StaffEvent = {
  eventUuid: "event-1",
  managerDeploymentUuid: "deployment-1",
  manager: "0xAa",
  eventId: "1",
  userId: "organizer",
  address: "0x002A",
  chainId: 31337,
};
const wire = () => ({
  ...event,
  source: "RECORDED_EVIDENCE",
  status: "PUBLISHED",
  verifiedBlock: "123",
  asOf: "2026-12-23T12:00:00.000Z",
  capacity: 100,
  configuredCapacity: 90,
  reserved: 1,
  paymentPending: 2,
  issued: 4,
  pendingListings: 0,
  activeListings: 1,
  expiredUnreconciled: 0,
  completedResales: 6,
  entries: 2,
  benefitsConsumed: 3,
  primaryFaceValueMinor: "120000",
  resaleVolumeMinor: "12345",
  assistanceBand: "SUPPRESSED",
});
test("accepts verified report with matching deployment and session and formats exact integer cents", () => {
  const r = validateReport(event, {
    ...wire(),
    address: "0x002a",
    manager: "0xaa",
  });
  assert.equal(r.issued, 4);
  assert.equal(r.completedResales, 6);
  assert.equal(r.entries, 2);
  assert.equal(formatReportMoney("12345"), "€123.45");
  assert.equal(
    formatReportMoney("9007199254740993123"),
    "€90,071,992,547,409,931.23",
  );
});
test("rejects changed event, deployment, chain, session or wallet", () => {
  for (const change of [
    { eventUuid: "other" },
    { managerDeploymentUuid: "other" },
    { manager: "other" },
    { chainId: 421614 },
    { eventId: "2" },
    { userId: "other" },
    { address: "other" },
  ])
    assert.throws(() => validateReport(event, { ...wire(), ...change }));
});
test("rejects invalid counts, money, sources, date and assistance ranges", () => {
  for (const change of [
    { issued: 91 },
    { entries: 5 },
    { benefitsConsumed: 13 },
    { reserved: -1 },
    { activeListings: 0.1 },
    { resaleVolumeMinor: 0 },
    { primaryFaceValueMinor: "1.2" },
    { assistanceBand: "2" },
    { asOf: "bad" },
    { source: "LIVE" },
    { verifiedBlock: "-1" },
  ])
    assert.throws(() => validateReport(event, { ...wire(), ...change }));
});
test("keeps only report data and never raw support details", () => {
  const r = validateReport(event, {
    ...wire(),
    assistanceBand: "5-9",
    owner_wallet: "secret",
    assistance_mask: 1,
  });
  assert.equal(r.assistanceBand, "5-9");
  assert.equal("owner_wallet" in r, false);
  assert.equal("assistance_mask" in r, false);
});
test("request binds session headers, scope and no-store", async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async (input, init) => {
      assert.equal(input, "/api/venue-staff/events/event-1/report");
      assert.equal(init?.cache, "no-store");
      assert.equal(init?.credentials, "same-origin");
      assert.deepEqual(init?.headers, {
        "X-Expected-User-Id": "organizer",
        "X-Expected-Wallet": "0x002A",
      });
      return Response.json(wire());
    };
    assert.equal(
      (await loadEventReport(event, new AbortController().signal))
        .verifiedBlock,
      "123",
    );
    globalThis.fetch = async () =>
      Response.json({ error: "Event not found" }, { status: 404 });
    await assert.rejects(
      loadEventReport(event, new AbortController().signal),
      /Event not found/,
    );
  } finally {
    globalThis.fetch = original;
  }
});
