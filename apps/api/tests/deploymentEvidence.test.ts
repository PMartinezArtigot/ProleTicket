import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeEventTopics, keccak256, parseAbi, zeroHash } from "viem";
import type { Address, Hex, TransactionReceipt } from "viem";
import {
  assertConstructorAdminGrant, assertTicketCreationArtifact, assertTicketCounterEvidence,
} from "../src/blockchain/deploymentEvidence.js";

const a = (n: number): Address => `0x${n.toString(16).padStart(40, "0")}`;
const h = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;
const abi = parseAbi([
  "event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)",
  "event RoleRevoked(bytes32 indexed role, address indexed account, address indexed sender)",
]);
type ReceiptLog = TransactionReceipt["logs"][number];
const log = (eventName: "RoleGranted" | "RoleRevoked" = "RoleGranted",
  address = a(1), account = a(2), sender = a(2), role: Hex = zeroHash): ReceiptLog => ({
  address,
  topics: encodeEventTopics({ abi, eventName, args: { role, account, sender } }) as ReceiptLog["topics"],
  data: "0x", blockHash: h(1), blockNumber: 1n, logIndex: 0,
  transactionHash: h(2), transactionIndex: 0, removed: false,
});

test("accepts exactly the expected creation-time default-admin grant", () => {
  assert.doesNotThrow(() => assertConstructorAdminGrant({ logs: [log()] }, a(1), a(2)));
});
test("rejects absent, unrelated, malformed or wrong-address role evidence", () => {
  for (const logs of [[], [log("RoleGranted", a(3))],
    [log("RoleGranted", a(1), a(3))], [log("RoleGranted", a(1), a(2), a(3))],
    [log("RoleGranted", a(1), a(2), a(2), h(9))],
    [{ ...log(), topics: [log().topics[0]] as ReceiptLog["topics"] }]]) {
    assert.throws(() => assertConstructorAdminGrant({ logs }, a(1), a(2)));
  }
});
test("rejects a conflicting grant or any constructor default-admin revocation", () => {
  for (const extra of [log(), log("RoleGranted", a(1), a(3)), log("RoleRevoked")]) {
    assert.throws(() => assertConstructorAdminGrant({ logs: [log(), extra] }, a(1), a(2)));
  }
});
test("accepts unused and issued ticket counter states", () => {
  assert.doesNotThrow(() => assertTicketCounterEvidence(1n, 0));
  for (const state of [1, 2, 3]) assert.doesNotThrow(() => assertTicketCounterEvidence(10n, state));
});
test("rejects zero, overflow, unknown state and evidence of an inconsistent first token", () => {
  for (const [nextId, first] of [[0n, 0], [1n << 256n, 0], [1n, 1], [2n, 0], [2n, 4]] as const) {
    assert.throws(() => assertTicketCounterEvidence(nextId, first));
  }
});
test("requires exactly one matching, trusted creation artifact", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pt-deployment-evidence-"));
  try {
    const expected = keccak256("0x6001");
    await assert.rejects(assertTicketCreationArtifact(dir, "Ticket721", expected));
    const nested = join(dir, "contracts", "Ticket721.sol");
    await mkdir(nested, { recursive: true });
    const path = join(nested, "Ticket721.json");
    await writeFile(path, JSON.stringify({ contractName: "Ticket721", bytecode: "0x6001" }));
    await assert.doesNotReject(assertTicketCreationArtifact(dir, "Ticket721", expected));
    await assert.rejects(assertTicketCreationArtifact(dir, "Ticket721", keccak256("0x6002")));
    await writeFile(join(dir, "Ticket721.json"), JSON.stringify({ contractName: "Ticket721", bytecode: "0x6001" }));
    await assert.rejects(assertTicketCreationArtifact(dir, "Ticket721", expected));
    await rm(join(dir, "Ticket721.json"));
    await writeFile(path, JSON.stringify({ contractName: "Ticket1155", bytecode: "0x6001" }));
    await assert.rejects(assertTicketCreationArtifact(dir, "Ticket721", expected));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
