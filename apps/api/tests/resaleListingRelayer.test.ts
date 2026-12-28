import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool } from "pg";
import {
  encodeAbiParameters,
  encodeEventTopics,
  getAddress,
  keccak256,
  parseAbi,
  toHex,
} from "viem";
import type {
  Hex,
  Transaction,
  TransactionReceipt,
  TransactionSerializedLegacy,
} from "viem";
import {
  generatePrivateKey,
  mnemonicToAccount,
  privateKeyToAccount,
} from "viem/accounts";
import {
  intentDigest,
  listingCall,
  listingTypedData,
} from "../src/blockchain/resaleIntents.js";
import {
  bufferedListingGas,
  checkListingReceipt,
  listingRecoveryAction,
  listingTransaction,
} from "../src/blockchain/resaleListingPolicy.js";
import type {
  ListingEvidence,
  SignedListingEvidence,
} from "../src/blockchain/resaleListingPolicy.js";
import { listingConfig } from "../src/blockchain/resaleListingRelayer.js";
import { verifyPendingListingAuthorization } from "../src/services/resaleAuthorization.js";

const seller = privateKeyToAccount(generatePrivateKey());
// Standard public Hardhat test fixture only, never a production wallet.
const relay = mnemonicToAccount(
  "test test test test test test test test test test test junk",
  { addressIndex: 6 },
);
const h = (s: string) => keccak256(toHex(s));
const b = {
  chainId: 31337 as const,
  marketplace: getAddress("0x" + "1".repeat(40)),
  ticket: getAddress("0x" + "2".repeat(40)),
  deploymentKey: h("deployment"),
};
const i = {
  seller: seller.address,
  tokenId: 1n,
  priceMinor: 3500n,
  expiresAt: 2000n,
  nonce: 0n,
  deadline: 1100n,
};
const typed = listingTypedData(b, i);
const e: ListingEvidence = {
  binding: b,
  intent: i,
  listingHash: intentDigest(typed),
  signature: await seller.signTypedData(typed),
};
const call = listingCall(b, i, e.signature);
const raw = (await relay.signTransaction({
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
  signer: relay.address,
  nonce: "7",
  transaction_hash: keccak256(raw),
  signed_transaction: raw,
  gas_limit: "200000",
  gas_price_wei: "1000000000",
};
const blockHash = h("block"),
  blockNumber = 24n;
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
} as Transaction;
const eventAbi = parseAbi([
  "event ListingCreated(bytes32 indexed listingId,uint256 indexed tokenId,address indexed seller,uint256 priceMinor,uint256 expiresAt,uint256 nonce)",
]);
const event = {
  address: b.marketplace,
  topics: encodeEventTopics({
    abi: eventAbi,
    eventName: "ListingCreated",
    args: { listingId: e.listingHash, tokenId: i.tokenId, seller: i.seller },
  }),
  data: encodeAbiParameters(
    [{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }],
    [i.priceMinor, i.expiresAt, i.nonce],
  ),
  blockNumber,
  blockHash,
  transactionHash: a.transaction_hash,
  logIndex: 3,
  removed: false,
};
const r = {
  transactionHash: a.transaction_hash,
  from: a.signer,
  to: call.to,
  status: "success",
  blockNumber,
  blockHash,
  gasUsed: 125000n,
  effectiveGasPrice: 1000000000n,
  logs: [event],
} as TransactionReceipt;
test("local worker requires explicit opt-in and dedicated signer", () => {
  assert.throws(() => listingConfig({}));
  const env = {
    NODE_ENV: "development",
    MOCK_PAYMENTS_ONLY: "true",
    RESALE_LISTING_RELAYER_ENABLED: "true",
    PGHOST: "127.0.0.1",
    PGDATABASE: "proleticket",
    MOCK_ETH_EUR_MINOR: "300000",
    RESALE_RELAYER_PRIVATE_KEY: generatePrivateKey(),
  };
  assert.throws(() => listingConfig(env), /Hardhat #6/);
  assert.throws(
    () => listingConfig({ ...env, MOCK_ETH_EUR_MINOR: "3000.00" }),
    /rate/,
  );
  assert.throws(
    () => listingConfig({ ...env, PGHOST: "example.com" }),
    /opt-in/,
  );
});
test("gas buffer uses integer ceiling and hard cap", () => {
  assert.equal(bufferedListingGas(101n), 122n);
  assert.throws(() => bufferedListingGas(0n));
  assert.throws(() => bufferedListingGas(900000n));
});
test("only exact free nonce can rebroadcast", () => {
  assert.equal(listingRecoveryAction(7, 7, 7), "REBROADCAST");
  for (const [l, p] of [
    [7, 8],
    [8, 8],
    [6, 6],
  ])
    assert.equal(listingRecoveryAction(l, p, 7), "WAIT_OR_REVIEW");
  assert.throws(() => listingRecoveryAction(8, 7, 7));
});
test("valid durable signature, sender and calldata", async () =>
  assert.deepEqual(await listingTransaction(e, a), call));
test("reject altered persisted signature, terms, signer, hash, nonce, gas", async () => {
  for (const change of [
    { signer: seller.address },
    { transaction_hash: h("other") },
    { nonce: "8" },
    { gas_limit: "1" },
    { gas_price_wei: "2" },
  ])
    await assert.rejects(listingTransaction(e, { ...a, ...change }));
  await assert.rejects(
    listingTransaction({ ...e, intent: { ...i, priceMinor: 3499n } }, a),
  );
});
test("receipt confirms matching canonical event and actual gas", () => {
  assert.deepEqual(checkListingReceipt(e, a, tx, r, blockHash, 23n), {
    outcome: "CONFIRMED",
    logIndex: 3,
  });
});
test("legacy RPC may omit chainId; exact signed bytes separately bind EIP-155", async () => {
  await listingTransaction(e, a);
  assert.deepEqual(
    checkListingReceipt(
      e,
      a,
      { ...tx, chainId: undefined } as Transaction,
      r,
      blockHash,
      23n,
    ),
    { outcome: "CONFIRMED", logIndex: 3 },
  );
});
test("receipt rejects wrong transaction, sender, calldata, deployment, value, nonce, block or gas", () => {
  for (const change of [
    { hash: h("other") },
    { from: seller.address },
    { input: "0x" as Hex },
    { to: b.ticket },
    { value: 1n },
    { nonce: 8 },
    { gas: 1n },
    { chainId: 1 },
  ])
    assert.throws(() =>
      checkListingReceipt(
        e,
        a,
        { ...tx, ...change } as Transaction,
        r,
        blockHash,
        23n,
      ),
    );
  assert.throws(() => checkListingReceipt(e, a, tx, r, h("fork"), 23n));
  assert.throws(() => checkListingReceipt(e, a, tx, r, blockHash, 24n));
  assert.throws(() =>
    checkListingReceipt(
      e,
      a,
      tx,
      { ...r, effectiveGasPrice: 1n },
      blockHash,
      23n,
    ),
  );
});
test("success needs exactly one correct ListingCreated log", () => {
  for (const logs of [
    [],
    [event, event],
    [{ ...event, address: b.ticket }],
    [{ ...event, removed: true }],
    [{ ...event, data: "0x" as Hex }],
  ]) {
    assert.throws(() =>
      checkListingReceipt(
        e,
        a,
        tx,
        { ...r, logs } as TransactionReceipt,
        blockHash,
        23n,
      ),
    );
  }
});
test("verified revert records gas without a success log", () => {
  assert.deepEqual(
    checkListingReceipt(
      e,
      a,
      tx,
      { ...r, status: "reverted", logs: [] },
      blockHash,
      23n,
    ),
    { outcome: "REVERTED", logIndex: null },
  );
  assert.throws(() =>
    checkListingReceipt(e, a, tx, { ...r, status: "reverted" }, blockHash, 23n),
  );
});


test("internal listing authorization requires a worker-supplied verified registry", async () => {
  // No real DB, RPC or wallet access should occur before rejecting this request.
  await assert.rejects(verifyPendingListingAuthorization(
    {} as Pool,
    {
      userId: "10000000-0000-4000-8000-000000000001",
      address: seller.address, chainId: 31337, roles: ["CUSTOMER"],
    },
    {},
    "10000000-0000-4000-8000-000000000002",
    undefined as never,
  ), /requires a verified worker registry/);
});

test("pending authorization forwards the supplied registry rather than fetching a new snapshot", async () => {
  // Stop before any on-chain reads by throwing from the worker registry itself.
  // The fake SQL connection only supplies the active actor and its order.
  const actor = {
    userId: "10000000-0000-4000-8000-000000000001",
    address: seller.address, chainId: 31337, roles: ["CUSTOMER"],
  };
  const reachedSelected = new Error("Supplied worker registry reached seller context");
  const selected = {
    get markets() { throw reachedSelected; },
  } as never;
  const statements: string[] = [];
  let released = false;
  const db = {
    query: async (sql: string) => {
      statements.push(sql);
      if (sql.includes("resale_active_customer")) return { rows: [{ active: true }] };
      if (sql.includes("FROM primary_orders o")) return {
        rows: [{ current_user: actor.userId, current_wallet: actor.address }],
      };
      return { rows: [] };
    },
    release: () => { released = true; },
  };
  const pool = { query: db.query, connect: async () => db } as unknown as Pool;
  const priorNode = process.env.NODE_ENV, priorMock = process.env.MOCK_PAYMENTS_ONLY;
  process.env.NODE_ENV = "development";
  process.env.MOCK_PAYMENTS_ONLY = "true";
  try {
    await assert.rejects(verifyPendingListingAuthorization(pool, actor, {
      primaryOrderId: "10000000-0000-4000-8000-000000000003",
      marketplaceId: "10000000-0000-4000-8000-000000000004",
      deploymentKey: b.deploymentKey, priceMinor: i.priceMinor.toString(),
      expiresAt: i.expiresAt.toString(), nonce: i.nonce.toString(),
      deadline: i.deadline.toString(), signature: e.signature,
    }, "10000000-0000-4000-8000-000000000002", selected),
    (error: unknown) => error === reachedSelected);
    assert(statements.some(sql => sql.includes("FROM primary_orders o")));
    assert(statements.includes("ROLLBACK"));
    assert(released);
  } finally {
    if (priorNode === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = priorNode;
    if (priorMock === undefined) delete process.env.MOCK_PAYMENTS_ONLY; else process.env.MOCK_PAYMENTS_ONLY = priorMock;
  }
});
