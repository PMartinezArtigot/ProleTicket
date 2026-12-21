import assert from "node:assert/strict";
import { test } from "node:test";
import { hashTypedData, keccak256, toHex } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import {
  cancellationWalletData,
  signCancellation,
} from "../src/features/resaleCancellation/cancellationWallet";
import {
  fetchCancellation,
  payCancellation,
} from "../src/features/resaleCancellation/cancellationApi";
import type {
  Cancellation,
  CancellationQuote,
  PreparedCancellation,
  CancellationPayment,
} from "../src/features/resaleCancellation/cancellationApi";
import type { Listing } from "../src/features/resale/resaleApi";
import type { Session } from "../src/features/checkout/checkoutApi";
const seller = privateKeyToAccount(generatePrivateKey());
const other = privateKeyToAccount(generatePrivateKey());
const now = BigInt(Math.floor(Date.now() / 1000)),
  h = (s: string) => keccak256(toHex(s)),
  market = ("0x" + "1".repeat(40)) as `0x${string}`,
  ticket = ("0x" + "2".repeat(40)) as `0x${string}`;
const l: Listing = {
  id: "listing",
  primaryOrderId: "primary",
  marketplaceId: "market",
  tokenId: "1",
  variant: "ERC721",
  ticketAddress: ticket,
  requestKey: "request",
  listingHash: h("listing"),
  priceMinor: "3000",
  signatureDeadline: String(now + 60n),
  expiresAt: String(now + 3600n),
  createdAt: new Date().toISOString(),
  status: "ACTIVE",
  registration: "ACTIVE",
  currency: "EUR",
};
const q: CancellationQuote = {
  id: "quote",
  quoteHash: h("ProleTicket:resale-quote:v1:quote"),
  totalMinor: "90",
  gasFeeMinor: "90",
  gasUnits: "250000",
  gasPriceWei: "1000000000",
  expiresAt: new Date(Number(now + 110n) * 1000).toISOString(),
  live: true,
  currency: "EUR",
};
const r: Cancellation = {
  id: "reservation",
  listingId: l.id,
  listingStatus: "ACTIVE",
  status: "HELD",
  expiresAt: new Date(Number(now + 240n) * 1000).toISOString(),
  listingHash: l.listingHash,
  marketplaceId: l.marketplaceId,
  marketplaceAddress: market,
  ticketAddress: ticket,
  deploymentKey: h("deployment"),
  variant: l.variant,
  tokenId: l.tokenId,
  nonce: "1",
  quote: q,
  payment: null,
};
const p: PreparedCancellation = {
  reservationId: r.id,
  listingId: l.id,
  quoteId: q.id,
  quoteHash: q.quoteHash,
  marketplaceId: l.marketplaceId,
  variant: l.variant,
  deploymentKey: r.deploymentKey,
  nonce: r.nonce,
  deadline: String(now + 90n),
  digest: "",
  totalMinor: q.totalMinor,
  currency: "EUR",
};
const typed = {
  domain: {
    name: "ProleTicket Resale",
    version: "1",
    chainId: 31337,
    verifyingContract: market,
  },
  primaryType: "CancelListing" as const,
  types: {
    CancelListing: [
      { name: "deploymentKey", type: "bytes32" },
      { name: "ticket", type: "address" },
      { name: "seller", type: "address" },
      { name: "listingId", type: "bytes32" },
      { name: "quoteId", type: "bytes32" },
      { name: "nonce", type: "uint256" },
      { name: "deadline", type: "uint256" },
    ],
  },
  message: {
    deploymentKey: r.deploymentKey,
    ticket,
    seller: seller.address,
    listingId: l.listingHash,
    quoteId: q.quoteHash,
    nonce: p.nonce,
    deadline: p.deadline,
  },
};
p.digest = hashTypedData(typed);
test("reconstructs expected exact CancelListing EIP712 digest without trusting server JSON", () => {
  assert.equal(
    hashTypedData(
      cancellationWalletData(seller.address, l, r, q, p, now).typedData,
    ),
    p.digest,
  );
});
test("rejects changed ticket, quote amount, nonce, digest and deadline", () => {
  for (const changed of [
    { quoteId: "other" },
    { quoteHash: h("other") },
    { totalMinor: "91" },
    { nonce: "2" },
    { deadline: String(now + 121n) },
    { digest: h("other") },
    { marketplaceId: "wrong" },
  ])
    assert.throws(() =>
      cancellationWalletData(
        seller.address,
        l,
        r,
        q,
        { ...p, ...changed },
        now,
      ),
    );
  assert.throws(() =>
    cancellationWalletData(
      seller.address,
      { ...l, tokenId: "2" },
      r,
      q,
      p,
      now,
    ),
  );
  assert.throws(() =>
    cancellationWalletData(
      seller.address,
      l,
      r,
      { ...q, gasFeeMinor: "89" },
      p,
      now,
    ),
  );
  assert.throws(() => cancellationWalletData(other.address, l, r, q, p, now));
});
test("wallet signs typed consent only and rejects a different wallet", async () => {
  const calls: string[] = [];
  const provider = {
    request: async ({ method }: { method: string; params?: unknown[] }) => {
      calls.push(method);
      if (method === "eth_accounts") return [seller.address];
      if (method === "eth_chainId") return "0x7a69";
      if (method === "eth_signTypedData_v4") return seller.signTypedData(typed);
      throw new Error("Unexpected RPC");
    },
  };
  assert.match(
    await signCancellation(provider, seller.address, l, r, q, p),
    /^0x[0-9a-f]{130}$/i,
  );
  assert.equal(calls.filter((x) => x === "eth_signTypedData_v4").length, 1);
  assert.equal(calls.includes("eth_sendTransaction"), false);
  await assert.rejects(
    signCancellation(
      {
        ...provider,
        request: async ({ method }) =>
          method === "eth_accounts"
            ? [other.address]
            : provider.request({ method }),
      },
      seller.address,
      l,
      r,
      q,
      p,
    ),
  );
});
test("API sends seller identity, exact request body, no-store and same-origin; rejects HTTP errors", async () => {
  const session: Session = {
    userId: "seller",
    address: seller.address,
    chainId: 31337,
    roles: ["CUSTOMER"],
  };
  const original = globalThis.fetch;
  try {
    let count = 0;
    const body: CancellationPayment = {
      reservationId: r.id,
      quoteId: q.id,
      marketplaceId: r.marketplaceId,
      deploymentKey: r.deploymentKey,
      nonce: p.nonce,
      deadline: p.deadline,
      signature: await seller.signTypedData(typed),
      totalMinor: q.totalMinor,
      scenario: "APPROVE",
      accepted: true,
    };
    globalThis.fetch = async (input, init) => {
      count++;
      assert.equal(init?.cache, "no-store");
      assert.equal(init?.credentials, "same-origin");
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("x-expected-user-id"), session.userId);
      assert.equal(headers.get("x-expected-wallet"), session.address);
      if (count === 1) {
        assert.equal(
          input,
          "/api/resale-listings/cancellation/listing/listing",
        );
        return Response.json({ reservation: r });
      }
      assert.equal(input, "/api/resale-listings/cancellation/pay");
      assert.deepEqual(JSON.parse(String(init?.body)), body);
      return Response.json({ error: "Quote expired" }, { status: 409 });
    };
    assert.deepEqual((await fetchCancellation(session, l.id)).reservation, r);
    await assert.rejects(payCancellation(session, body), /Quote expired/);
  } finally {
    globalThis.fetch = original;
  }
});
