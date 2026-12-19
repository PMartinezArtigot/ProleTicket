import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeFunctionData, getAddress, hashTypedData, keccak256, toHex, zeroHash } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  cancellationCall,
  cancellationTypedData,
  checkDeadline,
  checkSignature,
  deadlineFor,
  intentDigest,
  listingCall,
  listingTypedData,
  parseIntent,
  resaleIntentAbi,
  signedListSchema,
  signedCancelSchema,
  verifySellerSignature,
  walletTypedData,
  listRequestSchema,
  ResaleIntentError,
} from "../src/blockchain/resaleIntents.js";
import type { MarketBinding, ListIntent, CancelIntent } from "../src/blockchain/resaleIntents.js";
import {
  checkSellerState,
  checkListingTerms,
  checkCancellationTerms,
} from "../src/services/resaleAuthorization.js";
import type { SellerState } from "../src/services/resaleAuthorization.js";

const seller = privateKeyToAccount(generatePrivateKey()),
  other = privateKeyToAccount(generatePrivateKey());
const h = (s: string) => keccak256(toHex(s));
const b: MarketBinding = {
  chainId: 31337,
  marketplace: getAddress("0x" + "1".repeat(40)),
  ticket: getAddress("0x" + "2".repeat(40)),
  deploymentKey: h("generation"),
};
const i: ListIntent = {
  seller: seller.address,
  tokenId: (1n << 200n) + 1n,
  priceMinor: 3500n,
  expiresAt: 2000n,
  nonce: 0n,
  deadline: 1100n,
};
const cancel: CancelIntent = {
  listingId: intentDigest(listingTypedData(b, i)),
  quoteId: h("quote"),
  nonce: 1n,
  deadline: 1090n,
};
const id = "0x" + "a".repeat(64);
const uuid = "3b1319fb-2cc6-42c6-8c46-f42caed31ea4";
const state: SellerState = {
  tokenId: 1n,
  nonce: 0n,
  localNonce: 0n,
  holder: seller.address,
  seller: seller.address,
  state: "ISSUED",
  resaleOpen: true,
  chainTime: 1000n,
  dbTime: 1001n,
  saleStarts: 900n,
  resaleEnds: 2000n,
  priceCap: 3500n,
  liveListings: 0n,
  latestId: zeroHash,
  listingStatus: 0,
};
test("JSON input retains exact uint256s and rejects client-injected fields", () => {
  const base = { primaryOrderId: uuid, priceMinor: "3500", expiresAt: "2000" };
  assert.deepEqual(parseIntent(listRequestSchema, base), base);
  for (const priceMinor of ["-1", "1.5", "01", "1e3", "10000001", "x", 3500, "9".repeat(79)]) {
    assert.throws(() => parseIntent(listRequestSchema, { ...base, priceMinor }), ResaleIntentError);
  }
  assert.throws(() => parseIntent(listRequestSchema, { ...base, seller: seller.address }));
  const signature = "0x" + "11".repeat(65);
  const fields = {
    marketplaceId: uuid,
    deploymentKey: id,
    nonce: ((1n << 256n) - 1n).toString(),
    deadline: "1100",
    signature,
  };
  assert.equal(parseIntent(signedListSchema, { ...base, ...fields }).nonce, fields.nonce);
  for (const nonce of ["-1", "NaN", (1n << 256n).toString(), 0])
    assert.throws(() => parseIntent(signedListSchema, { ...base, ...fields, nonce }));
  assert.throws(() =>
    parseIntent(signedCancelSchema, { reservationId: uuid, quoteId: uuid, ...fields, quoteHash: id }),
  );
});
test("wallet payload is JSON-safe, exact and has the EIP712Domain definition", async () => {
  const data = listingTypedData(b, i),
    wire = walletTypedData(data);
  assert.equal(wire.domain.name, "ProleTicket Resale");
  assert.equal(wire.domain.chainId, 31337);
  assert.equal(wire.message.tokenId, i.tokenId.toString());
  assert.equal(wire.types.EIP712Domain.length, 4);
  const copy = JSON.parse(JSON.stringify(wire));
  assert.equal(hashTypedData(copy), intentDigest(data));
  assert.equal(await seller.signTypedData(copy), await seller.signTypedData(data));
});
test("accepts seller signature, returns digest and exact zero-value calldata", async () => {
  const data = listingTypedData(b, i),
    sig = await seller.signTypedData(data);
  const verified = await verifySellerSignature(data, sig);
  assert.equal(verified.digest, intentDigest(data));
  const call = listingCall(b, i, verified.signature);
  assert.equal(call.to, b.marketplace);
  assert.equal(call.value, 0n);
  const decoded = decodeFunctionData({ abi: resaleIntentAbi, data: call.data });
  assert.equal(decoded.functionName, "registerListing");
  assert.deepEqual(decoded.args, [i, sig.toLowerCase()]);
});
test("listing signature rejects each altered term, seller and deployment", async () => {
  const data = listingTypedData(b, i),
    sig = await seller.signTypedData(data);
  for (const changed of [
    { ...i, tokenId: i.tokenId + 1n },
    { ...i, priceMinor: 3499n },
    { ...i, expiresAt: 1999n },
    { ...i, nonce: 1n },
    { ...i, deadline: 1099n },
    { ...i, seller: other.address },
  ])
    await assert.rejects(verifySellerSignature(listingTypedData(b, changed), sig));
  for (const binding of [
    { ...b, marketplace: other.address },
    { ...b, ticket: other.address },
    { ...b, deploymentKey: h("new genesis") },
  ])
    await assert.rejects(verifySellerSignature(listingTypedData(binding, i), sig));
  assert.throws(() => listingTypedData({ ...b, chainId: 1 as 31337 }, i));
  await assert.rejects(verifySellerSignature(data, await other.signTypedData(data)));
});
test("cancellation signs exact listing and immutable quote; cannot replay a listing signature", async () => {
  const data = cancellationTypedData(b, seller.address, cancel),
    sig = await seller.signTypedData(data);
  const proof = await verifySellerSignature(data, sig);
  assert.equal(proof.digest, intentDigest(data));
  const call = cancellationCall(b, seller.address, cancel, sig);
  const decoded = decodeFunctionData({ abi: resaleIntentAbi, data: call.data });
  assert.equal(decoded.functionName, "cancelListing");
  assert.deepEqual(decoded.args, [cancel, sig.toLowerCase()]);
  for (const changed of [
    { ...cancel, listingId: h("another listing") },
    { ...cancel, quoteId: h("changed quote") },
    { ...cancel, deadline: 1089n },
    { ...cancel, nonce: 2n },
  ])
    await assert.rejects(verifySellerSignature(cancellationTypedData(b, seller.address, changed), sig));
  await assert.rejects(
    verifySellerSignature(
      cancellationTypedData({ ...b, deploymentKey: h("new chain") }, seller.address, cancel),
      sig,
    ),
  );
  await assert.rejects(verifySellerSignature(data, await seller.signTypedData(listingTypedData(b, i))));
  assert.throws(() => cancellationTypedData(b, seller.address, { ...cancel, quoteId: zeroHash }));
});
test("rejects malformed, high-S, compact and invalid-recovery signatures", async () => {
  const sig = await seller.signTypedData(listingTypedData(b, i));
  const n = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  const high = n - BigInt("0x" + sig.slice(66, 130));
  const highSig =
    sig.slice(0, 66) + high.toString(16).padStart(64, "0") + (sig.slice(130) === "1b" ? "1c" : "1b");
  for (const invalid of ["0x", sig.slice(0, -2), sig.slice(0, -2) + "00", highSig, "0x" + "00".repeat(65)]) {
    assert.throws(() => checkSignature(invalid));
  }
});
test("deadlines bind both clocks, reservation cutoff and local authorization lifetime", () => {
  assert.equal(deadlineFor(900n, 1000n, 1500n), 1120n);
  assert.equal(deadlineFor(1000n, 1000n, 1030n), 1030n);
  // A stale but open chain head does not prevent use of the wall-clock lifetime.
  assert.equal(deadlineFor(500n, 1000n, 1500n), 1120n);
  for (const [deadline, chain, db, limit] of [
    [1000n, 1000n, 999n, 1100n],
    [1000n, 999n, 1000n, 1100n],
    [1121n, 1000n, 1000n, 1500n],
    [1100n, 1000n, 1000n, 1099n],
  ])
    assert.throws(() => checkDeadline(deadline, chain, db, limit));
});
test("current owner, issued state, policy window and complete nonce history are mandatory", () => {
  checkSellerState(state);
  for (const change of [
    { holder: other.address },
    { state: "REDEEMED" },
    { resaleOpen: false },
    { dbTime: 2000n },
    { chainTime: 899n },
    { localNonce: 1n },
  ])
    assert.throws(() => checkSellerState({ ...state, ...change }));
});
test("listing allows zero price; rejects cap, expiry, unresolved and suspended listings", () => {
  checkListingTerms(state, 3500n, 2000n);
  checkListingTerms(state, 0n, 2000n);
  for (const price of [-1n, 3501n]) assert.throws(() => checkListingTerms(state, price, 2000n));
  for (const expiry of [1001n, 2001n]) assert.throws(() => checkListingTerms(state, 3500n, expiry));
  for (const change of [{ liveListings: 1n }, { listingStatus: 1 }, { listingStatus: 6 }])
    assert.throws(() => checkListingTerms({ ...state, ...change }, 3500n, 2000n));
});
test("cancellation must refer to current active listing, next nonce and unused quote", () => {
  const active = {
    ...state,
    nonce: 1n,
    localNonce: 1n,
    liveListings: 1n,
    listingStatus: 1,
    latestId: cancel.listingId,
  };
  checkCancellationTerms(active, cancel.listingId, false, 0n);
  assert.throws(() => checkCancellationTerms(active, cancel.listingId, true, 0n));
  assert.throws(() => checkCancellationTerms(active, h("other"), false, 0n));
  assert.throws(() => checkCancellationTerms(active, cancel.listingId, false, 1n));
  for (const listingStatus of [2, 3, 4, 5, 6])
    assert.throws(() => checkCancellationTerms({ ...active, listingStatus }, cancel.listingId, false, 0n));
});
