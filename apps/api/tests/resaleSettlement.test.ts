import assert from "node:assert/strict";
import { test } from "node:test";
import {
  encodeAbiParameters,
  encodeEventTopics,
  getAddress,
  keccak256,
  toHex,
} from "viem";
import type {
  Hex,
  Transaction,
  TransactionReceipt,
  TransactionSerializedLegacy,
} from "viem";
import { mnemonicToAccount } from "viem/accounts";
import {
  checkSettlementBytes,
  checkSettlementReceipt,
  settlementCall,
  settlementEvents,
  settlementGas,
} from "../src/blockchain/resaleSettlementPolicy.js";
import type { SettlementEvidence } from "../src/blockchain/resaleSettlementPolicy.js";
import type { SignedListingEvidence } from "../src/blockchain/resaleListingPolicy.js";
import { listingRecoveryAction } from "../src/blockchain/resaleListingPolicy.js";
import { settlementConfig } from "../src/blockchain/resaleSettlementRelayer.js";

const addr = (n: string) => getAddress("0x" + n.repeat(40));
const h = (s: string) => keccak256(toHex(s));
const settler = mnemonicToAccount(
  "test test test test test test test test test test test junk",
  { addressIndex: 7 },
);
const e: SettlementEvidence = {
  market: addr("1"),
  ticket: addr("2"),
  seller: addr("3"),
  buyer: addr("4"),
  variant: "ERC721",
  tokenId: 123n,
  priceMinor: 3300n,
  orderHash: h("order"),
  listingHash: h("listing"),
  quoteBlock: 11n,
  listingBlock: 10n,
};
const call = settlementCall(e);
const raw = (await settler.signTransaction({
  type: "legacy",
  chainId: 31337,
  nonce: 7,
  ...call,
  gas: 200000n,
  gasPrice: 1000000000n,
})) as TransactionSerializedLegacy;
const a: SignedListingEvidence = {
  signer: settler.address,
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
const common = {
  blockNumber,
  blockHash,
  transactionHash: a.transaction_hash,
  transactionIndex: 0,
  removed: false,
};
const filled = {
  ...common,
  address: e.market,
  logIndex: 3,
  topics: encodeEventTopics({
    abi: settlementEvents,
    eventName: "ListingFilled",
    args: {
      listingId: e.listingHash,
      tokenId: e.tokenId,
      orderHash: e.orderHash,
    },
  }),
  data: encodeAbiParameters(
    [{ type: "address" }, { type: "address" }, { type: "uint256" }],
    [e.seller, e.buyer, e.priceMinor],
  ),
} as TransactionReceipt["logs"][number];
const resold = {
  ...common,
  address: e.ticket,
  logIndex: 2,
  topics: encodeEventTopics({
    abi: settlementEvents,
    eventName: "TicketResold",
    args: { orderHash: e.orderHash, tokenId: e.tokenId, seller: e.seller },
  }),
  data: encodeAbiParameters(
    [{ type: "address" }, { type: "uint256" }],
    [e.buyer, e.priceMinor],
  ),
} as TransactionReceipt["logs"][number];
const native721 = {
  ...common,
  address: e.ticket,
  logIndex: 1,
  topics: encodeEventTopics({
    abi: settlementEvents,
    eventName: "Transfer",
    args: { from: e.seller, to: e.buyer, tokenId: e.tokenId },
  }),
  data: "0x",
} as TransactionReceipt["logs"][number];
const native1155 = {
  ...common,
  address: e.ticket,
  logIndex: 1,
  topics: encodeEventTopics({
    abi: settlementEvents,
    eventName: "TransferSingle",
    args: { operator: e.market, from: e.seller, to: e.buyer },
  }),
  data: encodeAbiParameters(
    [{ type: "uint256" }, { type: "uint256" }],
    [e.tokenId, 1n],
  ),
} as TransactionReceipt["logs"][number];
const r = {
  transactionHash: a.transaction_hash,
  from: a.signer,
  to: call.to,
  status: "success",
  blockNumber,
  blockHash,
  transactionIndex: 0,
  gasUsed: 125000n,
  effectiveGasPrice: 1000000000n,
  logs: [native721, resold, filled],
} as TransactionReceipt;
test("local-only opt-in rejects another account or remote database", () => {
  assert.throws(() => settlementConfig({}));
  const env = {
    NODE_ENV: "development",
    MOCK_PAYMENTS_ONLY: "true",
    RESALE_SETTLEMENT_RELAYER_ENABLED: "true",
    PGHOST: "127.0.0.1",
    PGDATABASE: "proleticket",
    RESALE_SETTLER_PRIVATE_KEY: toHex(new Uint8Array(32).fill(1)),
  };
  assert.throws(() => settlementConfig(env), /Hardhat #7/);
  assert.throws(
    () => settlementConfig({ ...env, PGHOST: "example.com" }),
    /opt-in/,
  );
});
test("gas budget uses the captured fee, bounded buffer and no additional charge", () => {
  assert.equal(settlementGas(100000n, 1000000000n, 300000n, 36n), 120000n);
  assert.equal(settlementGas(100000n, 1000000000n, 300000n, 31n), 103333n);
  assert.throws(() => settlementGas(100000n, 1000000000n, 300000n, 29n));
  assert.throws(() => settlementGas(1000001n, 1n, 1n, 1n));
});
test("exact persisted signature binds operation, order, listing, price, buyer and deployment", async () => {
  await checkSettlementBytes(e, a);
  for (const change of [
    { market: addr("5") },
    { buyer: addr("5") },
    { priceMinor: 1n },
    { listingHash: h("other") },
    { orderHash: h("other") },
  ])
    await assert.rejects(checkSettlementBytes({ ...e, ...change }, a));
  for (const change of [
    { signer: e.seller },
    { transaction_hash: h("other") },
    { nonce: "8" },
    { gas_limit: "1" },
    { gas_price_wei: "1" },
  ])
    await assert.rejects(checkSettlementBytes(e, { ...a, ...change }));
});
test("only exact free nonce can recover", () => {
  assert.equal(listingRecoveryAction(7, 7, 7), "REBROADCAST");
  for (const [l, p] of [
    [7, 8],
    [8, 8],
    [6, 6],
  ])
    assert.equal(listingRecoveryAction(l, p, 7), "WAIT_OR_REVIEW");
});
test("ERC721 confirms exact ordered marketplace, ticket and native logs", () => {
  assert.deepEqual(checkSettlementReceipt(e, a, tx, r, blockHash), {
    outcome: "CONFIRMED",
    logIndex: 3,
    ticketLogIndex: 2,
  });
});
test("ERC1155 confirms one unit transfer with correct operator", () => {
  const evidence = { ...e, variant: "ERC1155" as const };
  assert.deepEqual(
    checkSettlementReceipt(
      evidence,
      a,
      tx,
      { ...r, logs: [native1155, resold, filled] },
      blockHash,
    ),
    { outcome: "CONFIRMED", logIndex: 3, ticketLogIndex: 2 },
  );
  const wrong = {
    ...native1155,
    data: encodeAbiParameters(
      [{ type: "uint256" }, { type: "uint256" }],
      [e.tokenId, 2n],
    ),
  };
  assert.throws(() =>
    checkSettlementReceipt(
      evidence,
      a,
      tx,
      { ...r, logs: [wrong, resold, filled] },
      blockHash,
    ),
  );
});
test("receipt refuses unexpected transaction identity, gas, canonicality and quote block", () => {
  for (const change of [
    { hash: h("other") },
    { from: e.seller },
    { to: e.ticket },
    { input: "0x" as Hex },
    { value: 1n },
    { nonce: 8 },
    { gas: 1n },
    { chainId: 1 },
    { transactionIndex: 1 },
  ])
    assert.throws(() =>
      checkSettlementReceipt(
        e,
        a,
        { ...tx, ...change } as Transaction,
        r,
        blockHash,
      ),
    );
  assert.throws(() => checkSettlementReceipt(e, a, tx, r, h("fork")));
  assert.throws(() =>
    checkSettlementReceipt({ ...e, quoteBlock: 12n }, a, tx, r, blockHash),
  );
  assert.throws(() =>
    checkSettlementReceipt(e, a, tx, { ...r, gasUsed: 200001n }, blockHash),
  );
});
test("receipt refuses absent, duplicate, reordered, wrong-address or removed logs", () => {
  for (const logs of [
    [native721, filled],
    [native721, resold, filled, filled],
    [native721, { ...resold, logIndex: 4 }, filled],
    [native721, resold, { ...filled, address: e.ticket }],
    [native721, { ...resold, removed: true }, filled],
    [{ ...native721, transactionHash: h("other") }, resold, filled],
  ])
    assert.throws(() =>
      checkSettlementReceipt(e, a, tx, { ...r, logs }, blockHash),
    );
});
test("receipt independently checks buyer, seller, token, listing, order and price", () => {
  for (const change of [
    { seller: addr("6") },
    { tokenId: 1n },
    { priceMinor: 1n },
    { buyer: addr("5") },
    { listingHash: h("x") },
    { orderHash: h("x") },
  ])
    assert.throws(() =>
      checkSettlementReceipt({ ...e, ...change }, a, tx, r, blockHash),
    );
});
test("verified revert has no successful logs and no transfer indices", () => {
  assert.deepEqual(
    checkSettlementReceipt(
      e,
      a,
      tx,
      { ...r, status: "reverted", logs: [] },
      blockHash,
    ),
    { outcome: "REVERTED", logIndex: null, ticketLogIndex: null },
  );
  assert.throws(() =>
    checkSettlementReceipt(e, a, tx, { ...r, status: "reverted" }, blockHash),
  );
});
