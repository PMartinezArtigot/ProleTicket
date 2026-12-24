import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool } from "pg";
import { concatHex, encodeAbiParameters, getAddress, keccak256, zeroAddress, zeroHash } from "viem";
import type { Hex } from "viem";
import {
  ADMIN,
  admissionRole,
  checkConstructor,
  matchTicket,
  parseAdmissionManifest,
  verifyControllerRuntime,
} from "../src/blockchain/admissionDeployments.js";
import {
  checkMembers,
  readRegisteredControllers,
  admissionIdentities,
  roleTargets,
} from "../src/blockchain/admissionDeploymentRegistry.js";
import type { VerifiedTicketRegistry } from "../src/blockchain/ticketDeploymentRegistry.js";

const addr = (n: number) => getAddress("0x" + n.toString(16).padStart(40, "0"));
const h = (n: number) => ("0x" + n.toString(16).padStart(64, "0")) as Hex;
const uuid = (n: number) => "10000000-0000-4000-8000-" + n.toString().padStart(12, "0");
const code = "0x60806040" as const;
function fixture() {
  return {
    schemaVersion: 1,
    controllerVersion: 1,
    kind: "AdmissionControllers",
    network: "localhost",
    chainId: 31337,
    status: "READY",
    deploymentId: uuid(1),
    ticketDeploymentId: uuid(2),
    administrator: ADMIN.toLowerCase(),
    inFlight: null,
    creationBytecodeHash: keccak256(code),
    genesisBlockHash: h(1),
    deployments: ["ERC721", "ERC1155"].map((variant, i) => ({
      variant,
      address: addr(10 + i),
      deploymentKey: h(11 + i),
      managerAddress: addr(21 + i),
      ticketAddress: addr(31 + i),
      ticketDeploymentTransactionHash: h(41 + i),
      deploymentTransactionHash: h(51 + i),
      deploymentBlockHash: h(61 + i),
      deploymentBlockNumber: String(71 + i),
      deploymentGasUsed: "3000000",
      runtimeBytecodeHash: h(81 + i),
    })),
  };
}
function verified() {
  const manifest = parseAdmissionManifest(fixture());
  // Only the fields consumed by the pure match, registry and role helpers.
  const parent = {
    manifest: { deploymentId: uuid(2), genesisBlockHash: h(1) },
    managers: [{ contract_address: addr(21) }, { contract_address: addr(22) }],
    tickets: manifest.deployments.map((entry, i) => ({
      variant: entry.variant,
      id: uuid(3 + i),
      deployment_id: uuid(2),
      genesis_block_hash: h(1),
      administrator: ADMIN,
      chain_id: 31337,
      contract_address: entry.ticketAddress,
      manager_contract_address: entry.managerAddress,
      deployment_tx_hash: h(41 + i),
      deployment_block_number: "8",
    })),
  } as unknown as VerifiedTicketRegistry;
  return { manifest, parent };
}
test("accepts a complete local pair and normalizes address case", () => {
  const m = parseAdmissionManifest(fixture());
  assert.equal(m.administrator, ADMIN);
  assert.deepEqual(
    m.deployments.map((d) => d.variant),
    ["ERC721", "ERC1155"],
  );
});
test("rejects partial, in-flight, foreign chain and foreign admin manifests", () => {
  for (const patch of [
    { status: "DEPLOYING" },
    { inFlight: {} },
    { controllerVersion: 2 },
    { network: "testnet" },
    { chainId: 1 },
    { administrator: addr(51) },
    { deploymentId: uuid(2) },
    { deployments: [] },
    { unknown: true },
  ]) {
    assert.throws(() => parseAdmissionManifest({ ...fixture(), ...patch }));
  }
});
test("rejects duplicate variants, keys, transactions and addresses", () => {
  for (const field of [
    "variant",
    "deploymentKey",
    "ticketDeploymentTransactionHash",
    "deploymentTransactionHash",
    "ticketAddress",
    "managerAddress",
    "address",
  ] as const) {
    const f = fixture();
    f.deployments[1] = { ...f.deployments[1], [field]: f.deployments[0][field] };
    assert.throws(() => parseAdmissionManifest(f));
  }
});
test("prevents cross-standard address collisions and zero keys", () => {
  for (const patch of [
    { address: addr(32) },
    { address: zeroAddress },
    { managerAddress: addr(11) },
    { address: ADMIN },
    { deploymentKey: zeroHash },
    { deploymentKey: "0x01" },
  ]) {
    const f = fixture();
    Object.assign(f.deployments[0], patch);
    assert.throws(() => parseAdmissionManifest(f));
  }
});
test("rejects invalid gas and block evidence including bigint overflow", () => {
  for (const n of ["-1", "0", "01", "123.4", "9223372036854775808", "one"]) {
    for (const key of ["deploymentGasUsed", "deploymentBlockNumber"] as const) {
      const f = fixture();
      f.deployments[0][key] = n;
      assert.throws(() => parseAdmissionManifest(f));
    }
  }
});
test("links each controller to its exact ticket registry UUID regardless of order", () => {
  const v = verified();
  v.parent.tickets.reverse();
  assert.deepEqual(
    admissionIdentities(v).map((r) => r.ticket_deployment_uuid),
    [uuid(3), uuid(4)],
  );
});
test("rejects old generations and altered genesis evidence", () => {
  const { parent, manifest: m } = verified();
  for (const patch of [{ genesisBlockHash: h(777) }, { ticketDeploymentId: uuid(777) }]) {
    assert.throws(() => matchTicket({ ...m, ...patch }, m.deployments[0], parent));
  }
});
test("rejects a swapped ticket, transaction, manager, variant or impossible block ordering", () => {
  const { parent, manifest: m } = verified();
  for (const patch of [
    { ticketAddress: addr(32) },
    { managerAddress: addr(22) },
    { variant: "ERC1155" as const },
    { ticketDeploymentTransactionHash: h(42) },
    { deploymentBlockNumber: "8" },
    { address: addr(22) },
  ]) {
    assert.throws(() => matchTicket(m, { ...m.deployments[0], ...patch }, parent));
  }
});
test("rejects a missing or ambiguous ticket registration", () => {
  const v = verified();
  v.parent.tickets.push(v.parent.tickets[0]);
  assert.throws(() => admissionIdentities(v));
  v.parent.tickets.length = 1;
  assert.throws(() => admissionIdentities(v));
});
test("constructor requires exact code, pass and deployment key (no admin argument)", () => {
  const m = parseAdmissionManifest(fixture());
  const d = m.deployments[0];
  const input = (ticket = d.ticketAddress, key = d.deploymentKey) =>
    concatHex([code, encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [ticket, key])]);
  checkConstructor(input(), m.creationBytecodeHash, d);
  for (const data of [
    input(addr(32)),
    input(d.ticketAddress, h(12)),
    code,
    concatHex([
      code,
      encodeAbiParameters(
        [{ type: "address" }, { type: "address" }, { type: "bytes32" }],
        [ADMIN, d.ticketAddress, d.deploymentKey],
      ),
    ]),
  ]) {
    assert.throws(() => checkConstructor(data, m.creationBytecodeHash, d));
  }
  assert.throws(() => checkConstructor(input(), h(6), d));
});
test("assigns each admission role exclusively to its own controller", () => {
  const v = verified();
  const targets = roleTargets(v);
  assert.equal(targets.length, 2);
  for (const d of v.manifest.deployments) {
    const group = targets.filter((p) => p.variant === d.variant);
    assert.deepEqual(
      group.map((p) => p.account),
      [d.address],
    );
    assert.deepEqual(
      group.map((p) => p.address),
      [d.ticketAddress],
    );
    assert.deepEqual(
      group.map((p) => p.role),
      [admissionRole],
    );
    assert.equal(group[0].fromBlock, 8n);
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
  const item = admissionIdentities(verified())[0];
  const row = { ...item, id: uuid(20) };
  assert.deepEqual(await readRegisteredControllers(db([row]), [item]), [row]);
});
test("rejects missing and conflicting rows without overwriting them", async () => {
  const item = admissionIdentities(verified())[0];
  await assert.rejects(readRegisteredControllers(db([]), [item]));
  for (const key of Object.keys(item)) {
    await assert.rejects(readRegisteredControllers(db([{ ...item, [key]: "different" }]), [item]));
  }
});


test("Sepolia controller requires matching current runtime hash without deployment-block state", async () => {
  let historicalReads = 0;
  const read = async () => { historicalReads++; throw new Error("archive state unavailable"); };
  const expected = keccak256(code);
  await verifyControllerRuntime(true, code, expected, read);
  for (const bad of [undefined, "0x" as const, "0x60ff" as const]) {
    await assert.rejects(verifyControllerRuntime(true, bad, expected, read), /runtime mismatch/);
  }
  await assert.rejects(verifyControllerRuntime(true, code, h(99), read), /runtime mismatch/);
  assert.equal(historicalReads, 0);
});
test("Hardhat controller still requires identical creation-block runtime", async () => {
  let historicalReads = 0;
  const expected = keccak256(code);
  await verifyControllerRuntime(false, code, expected, async () => { historicalReads++; return code; });
  for (const bad of [undefined, "0x" as const, "0x60ff" as const]) {
    await assert.rejects(verifyControllerRuntime(false, code, expected, async () => {
      historicalReads++;
      return bad;
    }), /runtime mismatch/);
  }
  assert.equal(historicalReads, 4);
  await assert.rejects(verifyControllerRuntime(false, code, expected,
    async () => { throw new Error("archive state unavailable"); }), /archive state unavailable/);
});
