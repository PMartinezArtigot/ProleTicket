import assert from "node:assert/strict";
import { test } from "node:test";
import { getAddress, encodeAbiParameters, encodeEventTopics, keccak256, zeroHash } from "viem";
import type { Hex, Transaction, TransactionReceipt, Log } from "viem";
import { entryCall, digestOf } from "../src/blockchain/admissionCredentialPolicy.js";
import {
  admissionEvents,
  checkEntryInput,
  checkAdmissionReceipt,
  confirmAdmissionSchema,
} from "../src/blockchain/admissionReceiptPolicy.js";
import type { EntryIntent } from "../src/blockchain/admissionReceiptPolicy.js";
import { intentEvidence, matchReceipt } from "../src/services/admissionReceiptEvidence.js";
import type { IntentRow, ReceiptRow } from "../src/services/admissionReceiptEvidence.js";
const a = (n: number) => getAddress("0x" + n.toString(16).padStart(40, "0"));
const h = (n: number) => ("0x" + n.toString(16).padStart(64, "0")) as Hex;
const sig = ("0x" + "cd".repeat(65)) as Hex;
const binding = { controller: a(1), ticket: a(2), deploymentKey: h(3) };
const credential = {
  eventId: 1n,
  tokenId: 1n,
  holder: a(4),
  scanner: a(5),
  challenge: h(6),
  benefitBit: 0n,
  issuedAt: 100n,
  deadline: 190n,
};
const digest = digestOf(binding, credential),
  data = entryCall(binding, credential, sig).data;
const e: EntryIntent = {
  binding,
  credential,
  digest,
  signatureHash: keccak256(sig),
  calldataHash: keccak256(data),
  preparedBlock: 10n,
};
const txHash = h(9),
  blockHash = h(10);
const tx = {
  hash: txHash,
  from: credential.scanner,
  to: binding.controller,
  value: 0n,
  input: data,
  chainId: 31337,
  blockNumber: 11n,
  blockHash,
  transactionIndex: 1,
  gas: 200000n,
} as Transaction;
const common = { blockNumber: 11n, blockHash, transactionHash: txHash, transactionIndex: 1, removed: false };
const redeemed: Log = {
  ...common,
  address: binding.ticket,
  logIndex: 3,
  topics: encodeEventTopics({
    abi: admissionEvents,
    eventName: "TicketRedeemed",
    args: { tokenId: credential.tokenId, holder: credential.holder },
  }) as Log["topics"],
  data: encodeAbiParameters([{ type: "bytes32" }], [digest]),
};
const accepted: Log = {
  ...common,
  address: binding.controller,
  logIndex: 4,
  topics: encodeEventTopics({
    abi: admissionEvents,
    eventName: "AdmissionAccepted",
    args: { eventId: credential.eventId, tokenId: credential.tokenId, scanner: credential.scanner },
  }) as Log["topics"],
  data: encodeAbiParameters(
    [{ type: "address" }, { type: "uint256" }, { type: "bytes32" }],
    [credential.holder, 0n, digest],
  ),
};
const receipt = {
  transactionHash: txHash,
  from: credential.scanner,
  to: binding.controller,
  blockNumber: 11n,
  blockHash,
  transactionIndex: 1,
  contractAddress: null,
  gasUsed: 100000n,
  status: "success",
  logs: [redeemed, accepted],
} as TransactionReceipt;
const check = (transaction = tx, r = receipt, canonical: Hex | null = blockHash, time = 150n, head = 11n) =>
  checkAdmissionReceipt(e, txHash, transaction, r, canonical, time, head);
test("confirmation accepts only challenge and optional exact transaction hash", () => {
  assert.ok(confirmAdmissionSchema.safeParse({ challenge: h(1) }).success);
  assert.ok(confirmAdmissionSchema.safeParse({ challenge: h(1), txHash: h(2) }).success);
  for (const body of [
    { challenge: zeroHash },
    { challenge: h(1), txHash: zeroHash },
    { challenge: h(1), signature: sig },
    { challenge: h(1), to: a(2) },
    { challenge: h(1), ownerGeneration: "1" },
    { challenge: h(1), status: "CONFIRMED" },
  ])
    assert.ok(!confirmAdmissionSchema.safeParse(body).success);
});
test("exact transaction calldata binds credential and signature hash; no signature stored", () => {
  checkEntryInput(e, data);
  assert.throws(() => checkEntryInput({ ...e, signatureHash: h(30) }, data));
  assert.throws(() => checkEntryInput({ ...e, digest: h(31) }, data));
  const changed = entryCall(binding, { ...credential, tokenId: 2n }, sig).data;
  assert.throws(() => checkEntryInput({ ...e, calldataHash: keccak256(changed) }, changed));
  const extra = (data + "00") as Hex;
  assert.throws(() => checkEntryInput({ ...e, calldataHash: keccak256(extra) }, extra));
});
test("confirms exactly two ordered and matching entry logs", () => {
  assert.deepEqual(check(), { outcome: "CONFIRMED", redemptionLogIndex: 3, admissionLogIndex: 4 });
});
test("rejects foreign sender, target, chain, value, hash, input, block and transaction index", () => {
  for (const patch of [
    { from: a(7) },
    { to: a(7) },
    { chainId: 1 },
    { value: 1n },
    { hash: h(99) },
    { input: "0x" as Hex },
    { blockNumber: 12n },
    { blockHash: h(99) },
    { transactionIndex: 2 },
    { gas: 1n },
  ])
    assert.throws(() => check({ ...tx, ...patch } as Transaction));
  for (const patch of [
    { from: a(7) },
    { to: a(7) },
    { transactionHash: h(99) },
    { transactionIndex: 3 },
    { blockHash: h(90) },
    { blockNumber: 10n },
    { gasUsed: 0n },
    { contractAddress: a(8) },
  ])
    assert.throws(() => check(tx, { ...receipt, ...patch } as TransactionReceipt));
  assert.throws(() => check(tx, receipt, h(80)));
  assert.throws(() => check(tx, receipt, null));
  assert.throws(() => check(tx, receipt, blockHash, 150n, 10n));
});
test("refuses a receipt mined before preparation or outside the signed chain window", () => {
  assert.throws(() =>
    checkAdmissionReceipt({ ...e, preparedBlock: 11n }, txHash, tx, receipt, blockHash, 150n, 11n),
  );
  assert.throws(() => check(tx, receipt, blockHash, 99n));
  assert.throws(() => check(tx, receipt, blockHash, 190n));
});
test("no success on missing, duplicate, reordered, foreign or orphaned logs", () => {
  for (const logs of [
    [],
    [redeemed],
    [accepted],
    [accepted, redeemed],
    [redeemed, accepted, accepted],
    [{ ...redeemed, address: a(99) }, accepted],
    [redeemed, { ...accepted, address: a(99) }],
    [redeemed, { ...accepted, removed: true }],
    [redeemed, { ...accepted, transactionHash: h(12) }],
    [redeemed, { ...accepted, logIndex: 2 }],
    [redeemed, { ...accepted, blockHash: h(12) }],
  ])
    assert.throws(() => check(tx, { ...receipt, logs } as TransactionReceipt));
});
test("rejects changed holder, token, digest, event, scanner and benefit bit", () => {
  const red = (n: bigint, holder = credential.holder, d = digest) => ({
    ...redeemed,
    topics: encodeEventTopics({
      abi: admissionEvents,
      eventName: "TicketRedeemed",
      args: { tokenId: n, holder },
    }),
    data: encodeAbiParameters([{ type: "bytes32" }], [d]),
  });
  const ac = (
    eventId: bigint,
    tokenId: bigint,
    scanner = credential.scanner,
    holder = credential.holder,
    bit = 0n,
    d = digest,
  ) => ({
    ...accepted,
    topics: encodeEventTopics({
      abi: admissionEvents,
      eventName: "AdmissionAccepted",
      args: { eventId, tokenId, scanner },
    }),
    data: encodeAbiParameters(
      [{ type: "address" }, { type: "uint256" }, { type: "bytes32" }],
      [holder, bit, d],
    ),
  });
  for (const l of [red(2n), red(1n, a(90)), red(1n, credential.holder, h(99))])
    assert.throws(() => check(tx, { ...receipt, logs: [l, accepted] } as TransactionReceipt));
  for (const l of [
    ac(2n, 1n),
    ac(1n, 2n),
    ac(1n, 1n, a(90)),
    ac(1n, 1n, credential.scanner, a(90)),
    ac(1n, 1n, credential.scanner, credential.holder, 1n),
    ac(1n, 1n, credential.scanner, credential.holder, 0n, h(99)),
  ])
    assert.throws(() => check(tx, { ...receipt, logs: [redeemed, l] } as TransactionReceipt));
});
test("verified revert never confirms even if the credential has expired", () => {
  assert.deepEqual(check(tx, { ...receipt, status: "reverted", logs: [] }, blockHash, 191n), {
    outcome: "REVERTED",
  });
  assert.throws(() => check(tx, { ...receipt, status: "reverted" }));
});
test("reconstructs evidence from immutable intent, idempotency compares all receipt fields", () => {
  const row = {
    challenge: credential.challenge,
    benefit_bit: 0,
    controller_uuid: "controller",
    ticket_deployment_uuid: "ticket",
    token_id: "1",
    event_id: "1",
    owner_wallet: credential.holder,
    scanner_wallet: credential.scanner,
    issued_at_chain: "100",
    deadline_chain: "190",
    credential_digest: digest,
    signature_hash: e.signatureHash,
    calldata_hash: e.calldataHash,
    prepared_block_number: "10",
    controller_address: binding.controller,
    ticket_address: binding.ticket,
    deployment_key: binding.deploymentKey,
  } as IntentRow;
  assert.deepEqual(intentEvidence(row), e);
  assert.throws(() => intentEvidence({ ...row, token_id: "2" }));
  const mined = {
    proof: { outcome: "CONFIRMED" as const, redemptionLogIndex: 3, admissionLogIndex: 4 },
    hash: txHash,
    blockNumber: 11n,
    blockHash,
    timestamp: 150n,
  };
  const stored = {
    challenge: row.challenge,
    benefit_bit: 0,
    controller_uuid: row.controller_uuid,
    ticket_deployment_uuid: row.ticket_deployment_uuid,
    token_id: row.token_id,
    transaction_hash: txHash,
    receipt_block_number: "11",
    receipt_block_hash: blockHash,
    chain_timestamp: "150",
    redemption_log_index: 3,
    admission_log_index: 4,
  } as ReceiptRow;
  matchReceipt(stored, row, mined);
  for (const patch of [
    { challenge: h(999) },
    { controller_uuid: "another" },
    { ticket_deployment_uuid: "another" },
    { token_id: "2" },
    { transaction_hash: h(99) },
    { receipt_block_number: "12" },
    { receipt_block_hash: h(99) },
    { chain_timestamp: "151" },
    { redemption_log_index: 1 },
    { admission_log_index: 99 },
  ])
    assert.throws(() => matchReceipt({ ...stored, ...patch }, row, mined));
  assert.throws(() => matchReceipt(stored, row, { ...mined, proof: { outcome: "REVERTED" } }));
});

test("benefit receipt proves exactly one specific consumed bit and is not entry evidence", () => {
  const operation = { ...credential, benefitBit: 4n };
  const operationDigest = digestOf(binding, operation);
  const input = entryCall(binding, operation, sig).data;
  const intent = { ...e, credential: operation, digest: operationDigest, calldataHash: keccak256(input) };
  const benefitLog = (bit: bigint, tokenId = 1n): Log => ({
    ...redeemed,
    topics: encodeEventTopics({abi: admissionEvents, eventName: "BenefitConsumed",
      args: {tokenId, benefitBit: bit}}) as Log["topics"],
    data: "0x",
  });
  const accept = (bit: bigint) => ({
    ...accepted, data: encodeAbiParameters(
      [{type:"address"}, {type:"uint256"}, {type:"bytes32"}],
      [operation.holder, bit, operationDigest]),
  });
  const verify = (logs: Log[]) => checkAdmissionReceipt(intent, txHash, {...tx, input},
    {...receipt, logs} as TransactionReceipt, blockHash, 150n, 11n);
  assert.deepEqual(verify([benefitLog(4n), accept(4n)]),
    {outcome:"CONFIRMED", redemptionLogIndex:3, admissionLogIndex:4});
  for (const logs of [[redeemed, accept(4n)], [benefitLog(1n),accept(4n)],
    [benefitLog(4n,2n),accept(4n)], [benefitLog(4n),accept(0n)],
    [accept(4n),benefitLog(4n)]])
    assert.throws(() => verify(logs));
  assert.throws(() => check(tx, {...receipt, logs:[benefitLog(4n), accept(4n)]} as TransactionReceipt));
});
