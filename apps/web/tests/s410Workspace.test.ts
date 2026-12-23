import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import SiteHeader from "../src/components/layout/SiteHeader";
import SessionCard from "../src/features/workspace/SessionCard";
import Disclosure from "../src/components/ui/Disclosure";
import { EventForm, CategoryForm, SeatBatchForm } from "../src/features/organizer/EventForms";
import TransactionControl from "../src/features/organizer/TransactionControl";
import {
  guardKey,
  minor,
  seatsFromText,
  verifyIdentity,
  stored,
  hashPattern,
} from "../src/features/organizer/organizerModel";
import type { EventRow, Category } from "../src/features/organizer/organizerModel";
import type { OrganizerController } from "../src/features/organizer/useOrganizerWorkspace";

const identity = { userId: "user-1", address: "0x000000000000000000000000000000000000002A", chainId: 31337 };
const event = {
  id: "event-1",
  deployment_uuid: "deployment-1",
  title: "Example",
  variant: "ERC721",
} as EventRow;
const category = { id: "cat-1" } as Category;
const controller = {
  busy: false,
  defaults: Array(5).fill("2026-12-24T12:00"),
  newEvent: () => {},
  newCategory: () => {},
  newBatch: () => {},
} as unknown as OrganizerController;
const render = (node: React.ReactElement) => renderToStaticMarkup(node);

test("shared navigation marks one active route, including nested resale", () => {
  for (const [path, expected] of [
    ["/", "Explore events"],
    ["/resale/test/checkout", "Resale tickets"],
    ["/workspace", "My workspace"],
    ["/staff/admission", "Venue admission"],
  ]) {
    const html = render(createElement(MemoryRouter, { initialEntries: [path] }, createElement(SiteHeader)));
    assert.equal((html.match(/aria-current="page"/g) ?? []).length, 1);
    assert.ok(html.includes(">" + expected + "</a>"));
    assert.equal((html.match(/aria-label="Main navigation"/g) ?? []).length, 1);
  }
});
test("session does not represent a mismatched wallet as authenticated", () => {
  const html = render(
    createElement(SessionCard, {
      user: { ...identity, roles: ["ORGANIZER"], expiresAt: "2026-12-24T00:00:00Z" },
      loading: false,
      busy: false,
      isConnected: true,
      supportedChain: true,
      matchingWallet: false,
      error: "",
      onSignIn: () => {},
      onSignOut: () => {},
    }),
  );
  assert.match(html, /Wallet mismatch/);
  assert.match(html, /does not match the session/);
  assert.doesNotMatch(html, />Authenticated<\/span>/);
});
test("closed tool defers mounting; default-open tool renders its content", () => {
  assert.doesNotMatch(
    render(createElement(Disclosure, { title: "Tool", children: "private content" })),
    /private content/,
  );
  assert.match(
    render(createElement(Disclosure, { title: "Tool", defaultOpen: true, children: "private content" })),
    /private content/,
  );
});
test("event form retains capacity and schedule fields; category retains VIP policy", () => {
  const form = render(createElement(EventForm, { controller }));
  assert.match(form, /max="100000"/);
  for (const name of [
    "variant",
    "title",
    "venue",
    "description",
    "supply",
    "saleStartsAt",
    "saleEndsAt",
    "resaleEndsAt",
    "admissionStartsAt",
    "admissionEndsAt",
  ])
    assert.ok(form.includes('name="' + name + '"'), name);
  const cat = render(createElement(CategoryForm, { controller, event }));
  for (const bit of [1, 2, 4, 8, 16, 32]) {
    assert.ok(cat.includes('name="benefit-' + bit + '"'));
    assert.ok(cat.includes('name="description-' + bit + '"'));
  }
  assert.match(cat, /name="assigned"/);
  const batch = render(createElement(SeatBatchForm, { controller, event, category }));
  for (const name of ["code", "section", "seats"]) assert.ok(batch.includes('name="' + name + '"'));
});
test("extracted money and physical-seat parsers preserve validation", () => {
  assert.equal(minor("140.05"), "14005");
  assert.equal(minor("0"), "0");
  for (const value of ["-1", "1.001", "1e3", "1,5", "1000000"]) assert.throws(() => minor(value));
  assert.deepEqual(seatsFromText("A,1\nA,2,W\nA,3,C\nA,4,WC"), [
    { row: "A", seat: "1", wheelchairAccessible: false, companionSeat: false },
    { row: "A", seat: "2", wheelchairAccessible: true, companionSeat: false },
    { row: "A", seat: "3", wheelchairAccessible: false, companionSeat: true },
    { row: "A", seat: "4", wheelchairAccessible: true, companionSeat: true },
  ]);
  assert.throws(() => seatsFromText("A,1,private"));
});
test("organizer identity and local guard retain scope and fail closed", () => {
  assert.equal(
    guardKey(identity, event, "CREATE", event.id),
    "pt:v2:user-1:0x000000000000000000000000000000000000002a:deployment-1:event-1:CREATE:event-1",
  );
  assert.doesNotThrow(() =>
    verifyIdentity({ ...identity, address: identity.address.toLowerCase() }, identity),
  );
  assert.throws(() => verifyIdentity({ ...identity, chainId: 421614 }, identity));
  assert.throws(() => verifyIdentity({ ...identity, userId: "other" }, identity));
  // An SSR environment without localStorage fails closed.
  if (typeof globalThis.localStorage === "undefined") assert.equal(stored("missing"), "STORAGE_UNAVAILABLE");
  assert.ok(hashPattern.test("0x" + "1".repeat(64)));
  assert.ok(!hashPattern.test("0x1234"));
});
test("transaction control does not expose a resend when confirmed or storage unavailable", (t) => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() {
      throw new Error("storage disabled");
    },
  });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  const confirmed = render(
    createElement(TransactionControl, {
      identity,
      controller,
      e: event,
      kind: "CREATE",
      target: event.id,
      confirmed: ("0x" + "2".repeat(64)) as `0x${string}`,
      allowed: true,
      attempts: [],
    }),
  );
  assert.match(confirmed, /Recorded transaction/);
  assert.doesNotMatch(confirmed, /Send CREATE transaction/);
  const unavailable = render(
    createElement(TransactionControl, {
      identity,
      controller,
      e: event,
      kind: "CREATE",
      target: event.id,
      confirmed: null,
      allowed: true,
      attempts: [],
    }),
  );
  assert.match(unavailable, /disabled=""[^>]*>Send CREATE transaction/);
  assert.match(unavailable, /STORAGE_UNAVAILABLE/);
  assert.doesNotMatch(unavailable, /Clear local guard after investigation/);
});

test("checkout review retains private optional assistance and payment confirmation gate", async () => {
  const { default: CheckoutReview } = await import("../src/features/checkout/CheckoutReview");
  const props = {
    quote: {
      id: "quote",
      faceValueMinor: "4000",
      gasUnits: "100",
      gasPriceWei: "1",
      gasFeeMinor: "10",
      adminFeeMinor: "10",
      managementFeeMinor: "20",
      totalMinor: "4020",
      estimationMode: "BUDGET" as const,
      expiresAt: "2026-12-24T00:00:00Z",
      currency: "EUR" as const,
    },
    quoteRemaining: 30,
    busy: false,
    needs: [],
    setNeeds: () => {},
    scenario: "APPROVE" as const,
    setScenario: () => {},
    accepted: false,
    setAccepted: () => {},
    authorize: () => {},
  };
  const html = render(createElement(CheckoutReview, props));
  assert.match(html, /personal accessibility assistance/);
  assert.match(html, /No medical details/);
  assert.match(html, /disabled=""[^>]*>Authorize mock payment/);
  const expired = render(createElement(CheckoutReview, { ...props, accepted: true, quoteRemaining: 0 }));
  assert.match(expired, /disabled=""[^>]*>Authorize mock payment/);
  const valid = render(createElement(CheckoutReview, { ...props, accepted: true }));
  assert.doesNotMatch(valid, /disabled=""[^>]*>Authorize mock payment/);
});
