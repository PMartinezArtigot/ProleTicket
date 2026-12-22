import assert from "node:assert/strict";
import { test } from "node:test";
import { getAddress, decodeFunctionData, zeroAddress } from "viem";
import type { Hex } from "viem";
import {
  assignmentStatus,
  checkScannerTransaction,
  changeSchema,
  reconcileSchema,
  latestByScanner,
  scannerAbi,
  scannerData,
  matchesEvidence,
  parse,
  eventNumber,
} from "../src/blockchain/venueStaffPolicy.js";
import type {
  Evidence,
  PermissionLog,
  ReceiptIdentity,
  ScopeIdentity,
} from "../src/blockchain/venueStaffPolicy.js";
const a = (n: number) => getAddress("0x" + n.toString(16).padStart(40, "0"));
const h = (n: number) => ("0x" + n.toString(16).padStart(64, "0")) as Hex;
const uuid = (n: number) => "10000000-0000-4000-8000-" + n.toString().padStart(12, "0");
const scope: ScopeIdentity = {
  eventUuid: uuid(1),
  managerDeploymentUuid: uuid(2),
  eventId: 7n,
  manager: a(3),
  organizer: a(4),
  administrator: a(5),
};
const log: PermissionLog = {
  scanner: a(6),
  approved: true,
  txHash: h(7),
  blockNumber: 11n,
  blockHash: h(8),
  logIndex: 2,
};
const tx: ReceiptIdentity = {
  hash: log.txHash,
  from: scope.organizer,
  to: scope.manager,
  input: scannerData(scope.eventId, log.scanner, log.approved),
  value: 0n,
  blockNumber: log.blockNumber,
  blockHash: log.blockHash,
};
const evidence: Evidence = {
  id: uuid(3),
  event_uuid: scope.eventUuid,
  manager_deployment_uuid: scope.managerDeploymentUuid,
  event_id: String(scope.eventId),
  staff_wallet: log.scanner,
  staff_user_id: uuid(4),
  approved: true,
  tx_hash: log.txHash,
  block_number: String(log.blockNumber),
  block_hash: log.blockHash,
  log_index: log.logIndex,
  tx_sender: scope.organizer,
};

test("strict request fixes scanner and Boolean change; rejects arbitrary calldata and zero wallet", () => {
  assert.deepEqual(parse(changeSchema, { scanner: a(6).toLowerCase(), approved: true }), {
    scanner: a(6),
    approved: true,
  });
  for (const body of [
    { scanner: zeroAddress, approved: true },
    { scanner: a(6), approved: "true" },
    { scanner: a(6), approved: true, to: a(9) },
    { scanner: "invalid", approved: false },
  ]) {
    assert.throws(() => parse(changeSchema, body));
  }
  assert.throws(() => parse(reconcileSchema, { scanner: a(6), approved: true, txHash: "invalid" }));
});
test("calldata has exact event, scanner and approved flag", () => {
  assert.deepEqual(decodeFunctionData({ abi: scannerAbi, data: tx.input }), {
    functionName: "setScannerRole",
    args: [7n, a(6), true],
  });
  assert.notEqual(scannerData(7n, a(6), false), tx.input);
  assert.throws(() => eventNumber("0"));
  assert.throws(() => eventNumber((1n << 256n).toString()));
});
test("accepts only exact creation of scanner permission from event organizer", () => {
  checkScannerTransaction(scope, log, tx);
  for (const patch of [
    { hash: h(99) },
    { to: a(99) },
    { to: null },
    { value: 1n },
    { blockNumber: 12n },
    { blockHash: h(99) },
    { from: a(99) },
    { from: scope.administrator },
    { input: scannerData(8n, log.scanner, true) },
    { input: scannerData(7n, a(99), true) },
    { input: scannerData(7n, log.scanner, false) },
  ])
    assert.throws(() => checkScannerTransaction(scope, log, { ...tx, ...patch }));
});
test("administrator can reconcile emergency revoke but not grant", () => {
  checkScannerTransaction(
    scope,
    { ...log, approved: false },
    { ...tx, from: scope.administrator, input: scannerData(7n, log.scanner, false) },
  );
  assert.throws(() => checkScannerTransaction(scope, log, { ...tx, from: scope.administrator }));
});
test("latest scanner decision uses block then log ordering and isolates wallets", () => {
  const revoke = { ...log, approved: false, logIndex: 3 };
  const other = { ...log, scanner: a(9) };
  const newest = { ...log, blockNumber: 12n, logIndex: 0 };
  assert.equal(latestByScanner([revoke, other, log]).get(log.scanner.toLowerCase()), revoke);
  assert.equal(latestByScanner([newest, revoke, log, other]).get(log.scanner.toLowerCase()), newest);
  assert.equal(latestByScanner([newest, revoke, log, other]).size, 2);
});
test("active needs precise current log, generation, account and event state", () => {
  assert.equal(assignmentStatus(scope, log, evidence, true, uuid(4), true), "ACTIVE");
  assert.equal(assignmentStatus(scope, log, evidence, false, uuid(4), true), "REVOKED");
  assert.equal(assignmentStatus(scope, log, evidence, true, null, true), "INELIGIBLE");
  assert.equal(assignmentStatus(scope, log, evidence, true, uuid(9), true), "INELIGIBLE");
  assert.equal(assignmentStatus(scope, log, evidence, true, uuid(4), false), "EVENT_CLOSED");
  assert.equal(assignmentStatus(scope, log, undefined, true, uuid(4), true), "UNRECORDED");
  assert.equal(
    assignmentStatus(scope, { ...log, txHash: h(99) }, evidence, true, uuid(4), true),
    "UNRECORDED",
  );
});
test("old evidence cannot authorize a different event, generation, regrant or reorg", () => {
  for (const patch of [
    { event_uuid: uuid(9) },
    { manager_deployment_uuid: uuid(9) },
    { event_id: "8" },
    { staff_wallet: a(9) },
    { approved: false },
    { block_number: "12" },
    { block_hash: h(99) },
    { log_index: 3 },
    { tx_hash: h(99) },
  ]) {
    const wrong = { ...evidence, ...patch };
    assert.equal(matchesEvidence(wrong, log, scope), false);
    assert.equal(assignmentStatus(scope, log, wrong, true, uuid(4), true), "UNRECORDED");
  }
});
