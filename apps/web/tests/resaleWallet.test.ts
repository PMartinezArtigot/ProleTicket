import assert from "node:assert/strict";
import { test } from "node:test";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { hashTypedData } from "viem";
import {
  eurosToMinor,
  minorToInput,
  expiryOptions,
  listingWalletData,
  checkTicketReference,
  signListing,
} from "../src/features/resale/resaleWallet";
import type { Provider } from "../src/features/resale/resaleWallet";
import type { Eligibility, ListingTerms, PreparedListing } from "../src/features/resale/resaleApi";
const seller = privateKeyToAccount(generatePrivateKey()),
  other = privateKeyToAccount(generatePrivateKey());
const now = BigInt(Math.floor(Date.now() / 1000));
const e: Eligibility = {
  eligible: true,
  reason: null,
  primaryOrderId: "order",
  tokenId: "1",
  variant: "ERC721",
  marketplaceId: "market",
  marketplaceAddress: "0x" + "1".repeat(40),
  ticketAddress: "0x" + "2".repeat(40),
  deploymentKey: "0x" + "3".repeat(64),
  nonce: "0",
  maxResalePriceMinor: "3500",
  resaleEndsAt: (now + 7200n).toString(),
  serverTime: now.toString(),
  verifiedBlock: "9",
  verifiedBlockHash: "0x" + "4".repeat(64),
};
const terms: ListingTerms = {
  primaryOrderId: e.primaryOrderId,
  priceMinor: "3500",
  expiresAt: e.resaleEndsAt,
};
const p: PreparedListing = {
  ...terms,
  marketplaceId: e.marketplaceId,
  deploymentKey: e.deploymentKey,
  nonce: e.nonce,
  deadline: (now + 90n).toString(),
  digest: "0x" + "5".repeat(64),
  variant: e.variant,
};
// Independent expected message schema, matching Solidity.
const typed = {
  domain: {
    name: "ProleTicket Resale",
    version: "1",
    chainId: 31337,
    verifyingContract: e.marketplaceAddress as `0x${string}`,
  },
  primaryType: "ListTicket" as const,
  types: {
    ListTicket: [
      { name: "deploymentKey", type: "bytes32" },
      { name: "ticket", type: "address" },
      { name: "seller", type: "address" },
      { name: "tokenId", type: "uint256" },
      { name: "priceMinor", type: "uint256" },
      { name: "expiresAt", type: "uint256" },
      { name: "nonce", type: "uint256" },
      { name: "deadline", type: "uint256" },
    ],
  },
  message: {
    deploymentKey: e.deploymentKey,
    ticket: e.ticketAddress,
    seller: seller.address,
    tokenId: "1",
    priceMinor: terms.priceMinor,
    expiresAt: terms.expiresAt,
    nonce: p.nonce,
    deadline: p.deadline,
  },
};
p.digest = hashTypedData(typed);
test("exact EUR conversion, including comma decimal separator and zero price", () => {
  assert.equal(eurosToMinor("35.00", "3500"), "3500");
  assert.equal(eurosToMinor("12,3", "3500"), "1230");
  assert.equal(eurosToMinor("0", "0"), "0");
  assert.equal(minorToInput("1"), "0.01");
  for (const x of ["-1", "1e2", "35.01", "12.123", "0x01", "", "NaN"])
    assert.throws(() => eurosToMinor(x, "3500"));
});
test("expiry options never exceed the resale cutoff", () => {
  const choices = expiryOptions(e);
  assert.equal(choices.length, 2);
  assert.ok(choices.every((o) => BigInt(o.value) <= BigInt(e.resaleEndsAt)));
  assert.equal(expiryOptions({ ...e, resaleEndsAt: e.serverTime }).length, 0);
});
test("ticket identity mismatch cannot start signing", () => {
  const reference = {
    orderId: e.primaryOrderId,
    tokenId: e.tokenId,
    variant: e.variant,
    contractAddress: e.ticketAddress,
  };
  checkTicketReference(reference, e);
  assert.throws(() => checkTicketReference({ ...reference, tokenId: "2" }, e));
});
test("wallet request validates signed price, deadline, domain, nonce and digest", () => {
  assert.equal(hashTypedData(listingWalletData(seller.address, e, terms, p, now).typedData), p.digest);
  for (const changed of [
    { priceMinor: "3499" },
    { expiresAt: (now + 7201n).toString() },
    { nonce: "1" },
    { deploymentKey: "0x" + "6".repeat(64) },
    { digest: "0x" + "6".repeat(64) },
    { deadline: now.toString() },
  ]) {
    assert.throws(() => listingWalletData(seller.address, e, terms, { ...p, ...changed }, now));
  }
  assert.throws(() =>
    listingWalletData(seller.address, { ...e, marketplaceAddress: other.address }, terms, p, now),
  );
});
test("wallet signs exact JSON-safe message and wallet changes are rejected after signing", async () => {
  let selected = seller.address;
  let switchWallet = false;
  let chain = "0x7a69";
  let prompts = 0;
  const provider: Provider = {
    async request({ method, params }) {
      if (method === "eth_accounts") return [selected];
      if (method === "eth_chainId") return chain;
      assert.equal(method, "eth_signTypedData_v4");
      prompts++;
      const data = JSON.parse(String(params?.[1]));
      assert.equal(data.message.priceMinor, "3500");
      assert.equal(hashTypedData(data), p.digest);
      const signature = await seller.signTypedData(data);
      if (switchWallet) selected = other.address;
      return signature;
    },
  };
  assert.match(await signListing(provider, seller.address, e, terms, p), /^0x[0-9a-f]{130}$/);
  switchWallet = true;
  await assert.rejects(signListing(provider, seller.address, e, terms, p), /changed/);
  selected = seller.address;
  chain = "0x1";
  await assert.rejects(signListing(provider, seller.address, e, terms, p), /changed/);
  assert.equal(prompts, 2);
});
