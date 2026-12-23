import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeReport } from "../src/services/organizerEventReport.js";

const raw = () => ({
  asOf: new Date("2026-12-23T12:00:00Z"),
  reserved: "1",
  paymentPending: "2",
  issued: "4",
  pendingListings: "0",
  activeListings: "1",
  expiredUnreconciled: "0",
  completedResales: "6",
  entries: "2",
  benefitsConsumed: "3",
  primaryFaceValueMinor: "120000",
  resaleVolumeMinor: "9007199254740993123",
  assistanceBand: "SUPPRESSED",
});

test("report keeps integer money and counts, while primary supply is independent of resale and VIP operations", () => {
  const r = decodeReport(raw(), 100n, 90n);
  assert.equal(r.issued, 4);
  assert.equal(r.completedResales, 6);
  assert.equal(r.entries, 2);
  assert.equal(r.benefitsConsumed, 3);
  assert.equal(r.resaleVolumeMinor, "9007199254740993123");
  assert.equal(r.configuredCapacity, 90);
});

test("report returns only explicit aggregate fields, never row-level data or raw assistance counts", () => {
  const r = decodeReport(
    {
      ...raw(),
      assistanceBand: "5-9",
      owner_wallet: "secret",
      requesting: "6",
      population: "20",
      assistance_mask: 4,
    },
    100n,
    90n,
  );
  assert.equal(r.assistanceBand, "5-9");
  for (const key of [
    "owner_wallet",
    "requesting",
    "population",
    "assistance_mask",
  ])
    assert.equal(key in r, false);
});

test("report rejects impossible counts, invalid bands, unsafe numbers and money values", () => {
  for (const change of [
    { issued: "91" },
    { entries: "5" },
    { benefitsConsumed: "13" },
    { reserved: "-1" },
    { completedResales: "9007199254740992" },
    { resaleVolumeMinor: "0.1" },
    { assistanceBand: "1" },
    { asOf: "2026-12-23" },
  ])
    assert.throws(() => decodeReport({ ...raw(), ...change }, 100n, 90n));
  assert.throws(() => decodeReport(raw(), 90n, 100n));
  assert.throws(() => decodeReport(raw(), 0n, 0n));
});

test("fresh empty event reports zero without exposing accessibility requests", () => {
  const r = decodeReport(
    {
      ...raw(),
      issued: "0",
      entries: "0",
      benefitsConsumed: "0",
      reserved: "0",
      paymentPending: "0",
      pendingListings: "0",
      activeListings: "0",
      expiredUnreconciled: "0",
      completedResales: "0",
      primaryFaceValueMinor: "0",
      resaleVolumeMinor: "0",
    },
    100n,
    0n,
  );
  assert.equal(r.issued, 0);
  assert.equal(r.assistanceBand, "SUPPRESSED");
});
