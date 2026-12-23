import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReportContent from "../src/features/organizerReport/ReportContent";
import type { EventReport } from "../src/features/organizerReport/organizerReportApi";
const report: EventReport = {
  asOf: "2026-12-23T12:00:00Z",
  verifiedBlock: "123",
  status: "PUBLISHED",
  capacity: 100,
  configuredCapacity: 90,
  reserved: 1,
  paymentPending: 1,
  issued: 4,
  pendingListings: 0,
  activeListings: 1,
  expiredUnreconciled: 0,
  completedResales: 2,
  entries: 3,
  benefitsConsumed: 4,
  primaryFaceValueMinor: "120000",
  resaleVolumeMinor: "12000",
  assistanceBand: "SUPPRESSED",
};
test("organizer report distinguishes entries, benefits and resale volume and suppresses small support groups", () => {
  const html = renderToStaticMarkup(createElement(ReportContent, { report }));
  assert.match(html, /Entry receipts<\/dt><dd>3/);
  assert.match(html, /VIP benefit receipts<\/dt><dd>4/);
  assert.match(html, /Completed resales<\/dt><dd>2/);
  assert.match(html, /Request estimate withheld/);
  assert.match(html, /not additional organizer revenue/);
  assert.doesNotMatch(html, /Current holders requesting support/);
});
test("organizer report displays only an eligible support band", () => {
  const html = renderToStaticMarkup(
    createElement(ReportContent, {
      report: { ...report, assistanceBand: "5-9" },
    }),
  );
  assert.match(
    html,
    /Current holders requesting support \(estimated band\)<\/dt><dd>5–9/,
  );
  assert.doesNotMatch(html, /Request estimate withheld/);
  assert.doesNotMatch(html, /assistance_mask|owner_wallet/);
});
