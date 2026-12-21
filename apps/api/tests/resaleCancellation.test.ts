import assert from "node:assert/strict";
import { test } from "node:test";
import {
  encodeEventTopics,
  getAddress,
  hashTypedData,
  keccak256,
  toHex,
} from "viem";
import type {
  Transaction,
  TransactionReceipt,
  TransactionSerializedLegacy,
} from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { randomUUID } from "node:crypto";
import { cancellationTypedData } from "../src/blockchain/resaleIntents.js";
import {
  cancelCall,
  cancellationEvents,
  checkCancellationBytes,
  checkCancellationReceipt,
} from "../src/blockchain/resaleCancellationPolicy.js";
import type { CancellationEvidence } from "../src/blockchain/resaleCancellationPolicy.js";
import type { SignedListingEvidence } from "../src/blockchain/resaleListingPolicy.js";
import {
  cancellationFee,
  cancellationGas,
  cancellationPaymentSchema,
  CANCELLATION_GAS_BUDGET,
} from "../src/services/resaleCancellationPolicy.js";

const addr = (n: string) => getAddress("0x" + n.repeat(40));
const h = (s: string) => keccak256(toHex(s));
const seller = mnemonicToAccount(
  "test test test test test test test test test test test junk",
  { addressIndex: 2 },
);
const relayer = mnemonicToAccount(
  "test test test test test test test test test test test junk",
  { addressIndex: 6 },
);
const binding = {
  chainId: 31337 as const,
  marketplace: addr("1"),
  ticket: addr("2"),
  deploymentKey: h("deployment"),
};
const intent = {
  listingId: h("listing"),
  quoteId: h("quote"),
  nonce: 2n,
  deadline: 1700000000n,
};
const typed = cancellationTypedData(binding, seller.address, intent);
const signature = await seller.signTypedData(typed);
const e: CancellationEvidence = {
  binding,
  intent,
  signature,
  digest: hashTypedData(typed),
  variant: "ERC721",
  seller: seller.address,
  tokenId: 123n,
  priceMinor: 3300n,
  quoteBlock: 11n,
  listingBlock: 10n,
};
const call = cancelCall(e);
const raw = (await relayer.signTransaction({
  type: "legacy",
  chainId: 31337,
  nonce: 7,
  to: call.to,
  data: call.data,
  value: 0n,
  gas: 200000n,
  gasPrice: 1000000000n,
})) as TransactionSerializedLegacy;
const a: SignedListingEvidence = {
  signer: relayer.address,
  nonce: "7",
  transaction_hash: keccak256(raw),
  signed_transaction: raw,
  gas_limit: "200000",
  gas_price_wei: "1000000000",
};
const blockHash = h("block"),
  blockNumber = 12n;
const tx = {
  hash: a.transaction_hash,
  from: a.signer,
  to: call.to,
  input: call.data,
  value: 0n,
  nonce: 7,
  type: "legacy",
  chainId: 31337,
  gas: 200000n,
  gasPrice: 1000000000n,
  blockNumber,
  blockHash,
  transactionIndex: 0,
} as Transaction;
const log = {
  address: binding.marketplace,
  blockNumber,
  blockHash,
  transactionHash: a.transaction_hash,
  transactionIndex: 0,
  logIndex: 3,
  removed: false,
  data: "0x",
  topics: encodeEventTopics({
    abi: cancellationEvents,
    eventName: "ListingCancelled",
    args: {
      listingId: intent.listingId,
      tokenId: e.tokenId,
      quoteId: intent.quoteId,
    },
  }),
} as TransactionReceipt["logs"][number];
const receipt = {
  transactionHash: a.transaction_hash,
  from: a.signer,
  to: call.to,
  status: "success",
  blockNumber,
  blockHash,
  transactionIndex: 0,
  gasUsed: 65000n,
  effectiveGasPrice: 1000000000n,
  logs: [log],
} as TransactionReceipt;
test("gas-only quote rounds up and caps actual funded gas", () => {
  assert.equal(cancellationFee(1000000000n, 300000n, 2000n), 90n);
  assert.equal(cancellationFee(1n, 1n, 0n), 1n);
  assert.equal(
    cancellationGas(230000n, 1000000000n, 300000n, 90n),
    CANCELLATION_GAS_BUDGET,
  );
  assert.throws(() => cancellationGas(250001n, 1000000000n, 300000n, 90n));
  assert.throws(() => cancellationGas(100000n, 1000000000n, 300000n, 29n));
});
test("payment accepts only exact signed gas fee terms without real card or assistance details", () => {
  const body = {
    reservationId: randomUUID(),
    quoteId: randomUUID(),
    marketplaceId: randomUUID(),
    deploymentKey: binding.deploymentKey,
    nonce: "2",
    deadline: String(intent.deadline),
    signature,
    totalMinor: "90",
    scenario: "APPROVE",
    accepted: true,
  };
  assert.ok(cancellationPaymentSchema.safeParse(body).success);
  assert.ok(
    cancellationPaymentSchema.safeParse({ ...body, scenario: "DECLINE" })
      .success,
  );
  for (const changed of [
    { accepted: false },
    { totalMinor: "0" },
    { totalMinor: 90 },
    { signature: "0x01" },
    { card: "fake" },
    { assistance: [1] },
    { priceMinor: "3000" },
  ])
    assert.equal(
      cancellationPaymentSchema.safeParse({ ...body, ...changed }).success,
      false,
    );
});
test("persisted raw cancellation binds exact seller, deployment, listing, quote, nonce and deadline", async () => {
  await checkCancellationBytes(e, a);
  for (const change of [
    { seller: addr("3") },
    { digest: h("other") },
    { binding: { ...binding, marketplace: addr("3") } },
    { intent: { ...intent, quoteId: h("other") } },
    { intent: { ...intent, nonce: 3n } },
    { intent: { ...intent, deadline: intent.deadline + 1n } },
  ])
    await assert.rejects(checkCancellationBytes({ ...e, ...change }, a));
  for (const change of [
    { signer: seller.address },
    { transaction_hash: h("other") },
    { nonce: "8" },
    { gas_limit: "1" },
    { gas_price_wei: "1" },
  ])
    await assert.rejects(checkCancellationBytes(e, { ...a, ...change }));
});
test("both token standards accept exact cancellation event with no transfer", () => {
  for (const variant of ["ERC721", "ERC1155"] as const)
    assert.deepEqual(
      checkCancellationReceipt({ ...e, variant }, a, tx, receipt, blockHash),
      { outcome: "CONFIRMED", logIndex: 3 },
    );
});
test("receipt refuses changed raw transaction identity, gas and forks", () => {
  for (const changed of [
    { from: seller.address },
    { to: binding.ticket },
    { input: "0x" },
    { value: 1n },
    { nonce: 8 },
    { gas: 200001n },
    { chainId: 1 },
    { transactionIndex: 1 },
  ])
    assert.throws(() =>
      checkCancellationReceipt(
        e,
        a,
        { ...tx, ...changed } as Transaction,
        receipt,
        blockHash,
      ),
    );
  assert.throws(() => checkCancellationReceipt(e, a, tx, receipt, h("fork")));
  assert.throws(() =>
    checkCancellationReceipt(
      { ...e, quoteBlock: 12n },
      a,
      tx,
      receipt,
      blockHash,
    ),
  );
  assert.throws(() =>
    checkCancellationReceipt(
      e,
      a,
      tx,
      { ...receipt, gasUsed: 200001n },
      blockHash,
    ),
  );
});
test("refuses missing, duplicate, foreign, wrong-token and transfer logs", () => {
  for (const logs of [
    [],
    [log, log],
    [{ ...log, address: binding.ticket }],
    [{ ...log, removed: true }],
    [{ ...log, transactionHash: h("other") }],
    [
      {
        ...log,
        topics: encodeEventTopics({
          abi: cancellationEvents,
          eventName: "ListingCancelled",
          args: { ...intent, tokenId: 1n },
        }),
      },
    ],
  ])
    assert.throws(() =>
      checkCancellationReceipt(
        e,
        a,
        tx,
        { ...receipt, logs: logs as TransactionReceipt["logs"] },
        blockHash,
      ),
    );
});
test("verified revert must have no success logs", () => {
  assert.deepEqual(
    checkCancellationReceipt(
      e,
      a,
      tx,
      { ...receipt, status: "reverted", logs: [] },
      blockHash,
    ),
    { outcome: "REVERTED", logIndex: null },
  );
  assert.throws(() =>
    checkCancellationReceipt(
      e,
      a,
      tx,
      { ...receipt, status: "reverted" },
      blockHash,
    ),
  );
});
