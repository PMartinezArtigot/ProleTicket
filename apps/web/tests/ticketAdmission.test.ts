import { test } from "node:test";
import assert from "node:assert/strict";
import { confirmedAdmission, ticketStatusLabel } from "../src/features/tickets/ticketAdmission";
const ticket = {
  state: "REDEEMED" as const,
  redeemed: true,
  eventStatus: "PUBLISHED",
  admission: {
    status: "CONFIRMED" as const,
    transactionHash: "0x" + "ab".repeat(32),
    blockNumber: "47",
    admittedAt: "1800000000",
  },
};
test("confirmed receipt appears only on a redeemed ticket", () => {
  assert.deepEqual(confirmedAdmission(ticket), ticket.admission);
  assert.equal(ticketStatusLabel(ticket), "Redeemed — admission confirmed");
  assert.equal(confirmedAdmission({ ...ticket, state: "ISSUED", redeemed: false }), null);
  assert.equal(ticketStatusLabel({ ...ticket, state: "ISSUED", redeemed: false }), "Issued");
});
test("missing or unreconciled evidence never marks admission confirmed", () => {
  for (const admission of [
    null,
    undefined,
    { status: "AWAITING_RECONCILIATION" } as const,
    { ...ticket.admission, transactionHash: "0x" },
    { ...ticket.admission, admittedAt: "NaN" },
    { ...ticket.admission, blockNumber: "0" },
  ]) {
    assert.equal(confirmedAdmission({ ...ticket, admission }), null);
    assert.equal(ticketStatusLabel({ ...ticket, admission }), "Redeemed — receipt awaiting reconciliation");
  }
});
test("a later event completion or cancellation does not erase historical admission", () => {
  for (const eventStatus of ["COMPLETED", "CANCELLED"])
    assert.equal(ticketStatusLabel({ ...ticket, eventStatus }), "Redeemed — admission confirmed");
  assert.equal(
    ticketStatusLabel({ ...ticket, state: "EVENT_CANCELLED", redeemed: false, eventStatus: "CANCELLED" }),
    "Event cancelled",
  );
});

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import TicketCard from "../src/features/tickets/TicketCard";
import type { Ticket } from "../src/features/tickets/ticketsApi";
test("My Tickets renders confirmed entry details and removes resale actions after redemption", () => {
  const record: Ticket = {
    ...ticket,
    orderId: "order",
    ownerGeneration: "1",
    purchaseSource: "RESALE",
    resaleListingId: "listing",
    settlementTransactionHash: "0x" + "cd".repeat(32),
    purchasePriceMinor: "4000",
    eventId: "event",
    title: "Test event",
    venue: "Test venue",
    category: "GA",
    variant: "ERC1155",
    contractAddress: "0x" + "ef".repeat(20),
    tokenId: "1",
    transactionHash: "0x" + "aa".repeat(32),
    admissionStartsAt: "1799999000",
    admissionEndsAt: "1800001000",
    seat: null,
    faceValueMinor: "4000",
    maxResalePriceMinor: "4000",
    managementFeeMinor: "100",
    totalMinor: "4100",
    benefitsMask: 0,
    consumedBenefitsMask: 0,
    assistance: null,
    canEditAssistance: false,
  };
  const html = renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      {},
      React.createElement(TicketCard, {
        ticket: record,
        busy: false,
        onSave: () => {},
        onSell: () => {},
        onManage: () => {},
        onAdmission: () => {},
      }),
    ),
  );
  assert.match(html, /Redeemed — admission confirmed/);
  assert.match(html, /Admission transaction/);
  assert.ok(html.includes(ticket.admission.transactionHash));
  assert.doesNotMatch(html, /Sell ticket|Manage cancellation|Show admission pass/);
  const issued = renderToStaticMarkup(React.createElement(MemoryRouter, {},
    React.createElement(TicketCard, {
      ticket: { ...record, state: "ISSUED", redeemed: false, admission: null },
      busy: false, onSave: () => {}, onSell: () => {}, onManage: () => {}, onAdmission: () => {},
    })));
  assert.match(issued, /Show admission pass/);
});
