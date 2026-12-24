import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool } from "pg";
import { concatHex, encodeAbiParameters, encodeEventTopics, getAddress, keccak256, parseAbi, zeroAddress, zeroHash } from "viem";
import type { Hex, TransactionReceipt } from "viem";
import {
  ADMIN, RELAYER, SETTLER, checkConstructor, matchTicket, parseResaleManifest, verifyInitialMarketplaceAdmin,
} from "../src/blockchain/resaleDeployments.js";
import {
  checkMembers, readRegisteredMarkets, resaleIdentities, roleTargets,
} from "../src/blockchain/resaleDeploymentRegistry.js";
import type { VerifiedTicketRegistry } from "../src/blockchain/ticketDeploymentRegistry.js";

const addr = (n: number) => getAddress("0x" + n.toString(16).padStart(40, "0"));
const h = (n: number) => ("0x" + n.toString(16).padStart(64, "0")) as Hex;
const uuid = (n: number) => "10000000-0000-4000-8000-" + n.toString().padStart(12, "0");
const code = "0x60806040" as const;
function fixture() {
  return {
    schemaVersion: 1, kind: "ResaleMarketplaces", network: "localhost", chainId: 31337, status: "READY",
    deploymentId: uuid(1), ticketDeploymentId: uuid(2), administrator: ADMIN.toLowerCase(), inFlight: null,
    creationBytecodeHash: keccak256(code), genesisBlockHash: h(1),
    deployments: ["ERC721", "ERC1155"].map((variant, i) => ({
      variant, address: addr(10 + i), deploymentKey: h(11 + i), managerAddress: addr(21 + i),
      ticketAddress: addr(31 + i), ticketDeploymentTransactionHash: h(41 + i),
      deploymentTransactionHash: h(51 + i), deploymentBlockHash: h(61 + i),
      deploymentBlockNumber: String(71 + i), deploymentGasUsed: "3000000", runtimeBytecodeHash: h(81 + i),
    })),
  };
}
function verified() {
  const manifest = parseResaleManifest(fixture());
  // Only the fields consumed by the pure match, registry and role helpers.
  const parent = {
    manifest: { deploymentId: uuid(2), genesisBlockHash: h(1) },
    managers: [{ contract_address: addr(21) }, { contract_address: addr(22) }],
    tickets: manifest.deployments.map((entry, i) => ({
      variant: entry.variant, id: uuid(3 + i), deployment_id: uuid(2), genesis_block_hash: h(1),
      administrator: ADMIN, chain_id: 31337, contract_address: entry.ticketAddress,
      manager_contract_address: entry.managerAddress, deployment_tx_hash: h(41 + i), deployment_block_number: "8",
    })),
  } as unknown as VerifiedTicketRegistry;
  return { manifest, parent };
}
test("accepts a complete local pair and normalizes address case", () => {
  const m = parseResaleManifest(fixture());
  assert.equal(m.administrator, ADMIN);
  assert.deepEqual(m.deployments.map(d => d.variant), ["ERC721", "ERC1155"]);
});
test("rejects partial, in-flight, foreign chain and foreign admin manifests", () => {
  for (const patch of [{ status: "DEPLOYING" }, { inFlight: {} }, { network: "testnet" }, { chainId: 1 },
    { administrator: addr(51) }, { deploymentId: uuid(2) }, { deployments: [] }, { unknown: true }]) {
    assert.throws(() => parseResaleManifest({ ...fixture(), ...patch }));
  }
});
test("rejects duplicate variants, keys, transactions and addresses", () => {
  for (const field of ["variant", "deploymentKey", "ticketDeploymentTransactionHash", "deploymentTransactionHash",
    "ticketAddress", "managerAddress", "address"] as const) {
    const f = fixture();
    f.deployments[1] = { ...f.deployments[1], [field]: f.deployments[0][field] };
    assert.throws(() => parseResaleManifest(f));
  }
});
test("prevents cross-standard address collisions and zero keys", () => {
  for (const patch of [{ address: addr(32) }, { address: zeroAddress }, { managerAddress: addr(11) },
    { address: RELAYER }, { deploymentKey: zeroHash }, { deploymentKey: "0x01" }]) {
    const f = fixture();
    Object.assign(f.deployments[0], patch);
    assert.throws(() => parseResaleManifest(f));
  }
});
test("rejects invalid gas and block evidence including bigint overflow", () => {
  for (const n of ["-1", "0", "01", "123.4", "9223372036854775808", "one"]) {
    for (const key of ["deploymentGasUsed", "deploymentBlockNumber"] as const) {
      const f = fixture();
      f.deployments[0][key] = n;
      assert.throws(() => parseResaleManifest(f));
    }
  }
});
test("links each marketplace to its exact ticket registry UUID regardless of order", () => {
  const v = verified();
  v.parent.tickets.reverse();
  assert.deepEqual(resaleIdentities(v).map(r => r.ticket_deployment_uuid), [uuid(3), uuid(4)]);
});
test("rejects old generations and altered genesis evidence", () => {
  const { parent, manifest: m } = verified();
  for (const patch of [{ genesisBlockHash: h(777) }, { ticketDeploymentId: uuid(777) }]) {
    assert.throws(() => matchTicket({ ...m, ...patch }, m.deployments[0], parent));
  }
});
test("rejects a swapped ticket, transaction, manager, variant or impossible block ordering", () => {
  const { parent, manifest: m } = verified();
  for (const patch of [{ ticketAddress: addr(32) }, { managerAddress: addr(22) },
    { variant: "ERC1155" as const }, { ticketDeploymentTransactionHash: h(42) },
    { deploymentBlockNumber: "8" }, { address: addr(22) }]) {
    assert.throws(() => matchTicket(m, { ...m.deployments[0], ...patch }, parent));
  }
});
test("rejects a missing or ambiguous ticket registration", () => {
  const v = verified();
  v.parent.tickets.push(v.parent.tickets[0]);
  assert.throws(() => resaleIdentities(v));
  v.parent.tickets.length = 1;
  assert.throws(() => resaleIdentities(v));
});
test("constructor requires exact code, administrator, pass and deployment key", () => {
  const m = parseResaleManifest(fixture());
  const d = m.deployments[0];
  const input = (admin = ADMIN, ticket = d.ticketAddress, key = d.deploymentKey) =>
    concatHex([code, encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "bytes32" }],
      [admin, ticket, key])]);
  checkConstructor(input(), m.creationBytecodeHash, d);
  for (const data of [input(RELAYER), input(ADMIN, addr(32)), input(ADMIN, d.ticketAddress, h(12)), code]) {
    assert.throws(() => checkConstructor(data, m.creationBytecodeHash, d));
  }
  assert.throws(() => checkConstructor(input(), h(6), d));
});
test("assigns each transfer role to its own marketplace, with separate relay and settlement wallets", () => {
  const v = verified();
  const targets = roleTargets(v);
  assert.equal(targets.length, 6);
  for (const d of v.manifest.deployments) {
    const group = targets.filter(p => p.variant === d.variant);
    assert.deepEqual(group.map(p => p.account), [RELAYER, SETTLER, d.address]);
    assert.deepEqual(group.map(p => p.address), [d.address, d.address, d.ticketAddress]);
    assert.equal(new Set(group.map(p => p.role)).size, 3);
  }
});
test("missing roles are distinguishable from competing operators", () => {
  for (const p of roleTargets(verified())) {
    assert.equal(checkMembers(p, []), false);
    assert.equal(checkMembers(p, [p.account]), true);
    assert.throws(() => checkMembers(p, [ADMIN]));
    assert.throws(() => checkMembers(p, [p.account, ADMIN]));
  }
});
const db = (rows: unknown[]) => ({ query: async () => ({ rows }) }) as unknown as Pool;
test("accepts identical evidence on repeated registry reads", async () => {
  const item = resaleIdentities(verified())[0];
  const row = { ...item, id: uuid(20) };
  assert.deepEqual(await readRegisteredMarkets(db([row]), [item]), [row]);
});
test("rejects missing and conflicting rows without overwriting them", async () => {
  const item = resaleIdentities(verified())[0];
  await assert.rejects(readRegisteredMarkets(db([]), [item]));
  for (const key of Object.keys(item)) {
    await assert.rejects(readRegisteredMarkets(db([{ ...item, [key]: "different" }]), [item]));
  }
});


const constructorRoleAbi = parseAbi([
  "event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)",
]);
type ReceiptLog = TransactionReceipt["logs"][number];
function constructorGrant(address = addr(10), account = ADMIN, sender = ADMIN): ReceiptLog {
  return {
    address,
    topics: encodeEventTopics({
      abi: constructorRoleAbi, eventName: "RoleGranted", args: { role: zeroHash, account, sender },
    }) as ReceiptLog["topics"],
    data: "0x", blockHash: h(1), blockNumber: 1n, logIndex: 0,
    transactionHash: h(2), transactionIndex: 0, removed: false,
  };
}
test("Sepolia marketplace uses constructor evidence without historical state reads", async () => {
  let historicalReads = 0;
  const read = async () => { historicalReads++; throw new Error("archive state unavailable"); };
  await verifyInitialMarketplaceAdmin(true, { logs: [constructorGrant()] }, addr(10), ADMIN, read);
  assert.equal(historicalReads, 0);
});
test("Sepolia marketplace rejects missing or conflicting constructor evidence without fallback", async () => {
  let historicalReads = 0;
  const read = async () => { historicalReads++; return true; };
  for (const logs of [[], [constructorGrant(addr(11))], [constructorGrant(addr(10), RELAYER)],
    [constructorGrant(addr(10), ADMIN, SETTLER)], [constructorGrant(), constructorGrant()]]) {
    await assert.rejects(verifyInitialMarketplaceAdmin(true, { logs }, addr(10), ADMIN, read),
      /constructor administrator grant/);
  }
  assert.equal(historicalReads, 0);
});
test("Hardhat marketplace still requires a successful historical administrator check", async () => {
  let historicalReads = 0;
  await verifyInitialMarketplaceAdmin(false, { logs: [] }, addr(10), ADMIN,
    async () => { historicalReads++; return true; });
  await assert.rejects(verifyInitialMarketplaceAdmin(false, { logs: [] }, addr(10), ADMIN,
    async () => { historicalReads++; return false; }), /role mismatch/);
  assert.equal(historicalReads, 2);
  await assert.rejects(verifyInitialMarketplaceAdmin(false, { logs: [] }, addr(10), ADMIN,
    async () => { throw new Error("archive state unavailable"); }), /archive state unavailable/);
});
