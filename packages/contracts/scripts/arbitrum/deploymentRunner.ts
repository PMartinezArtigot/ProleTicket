import assert from "node:assert/strict";
import { mkdir, writeFile, rename, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  keccak256,
  parseAbi,
  stringToHex,
  zeroHash,
  parseTransaction,
  recoverTransactionAddress,
} from "viem";
import type {
  Address,
  Hex,
  PublicClient,
  TransactionSerializableLegacy,
  TransactionSerializedLegacy,
} from "viem";
import type { Plan, Step, Artifacts, Family } from "./deploymentPlan.js";
import { ORGANIZER_ROLE, VARIANTS, assertPlan } from "./deploymentPlan.js";

export type ReadClient = Pick<
  PublicClient,
  | "getChainId"
  | "getBlock"
  | "getTransactionCount"
  | "getBalance"
  | "getGasPrice"
  | "estimateGas"
  | "getCode"
  | "waitForTransactionReceipt"
  | "getTransactionReceipt"
  | "getTransaction"
  | "readContract"
>;
export interface Ports {
  client: ReadClient;
  sign(tx: TransactionSerializableLegacy): Promise<Hex>;
  broadcast(raw: Hex): Promise<Hex>;
}
export interface Evidence {
  id: string;
  hash: Hex;
  blockNumber: string;
  blockHash: Hex;
  gasUsed: string;
  effectiveGasPrice: string;
  runtimeBytecodeHash?: Hex;
}
export interface Journal {
  schemaVersion: 1;
  status: "DEPLOYING" | "READY";
  network: string;
  chainId: number;
  genesisBlockHash: Hex;
  plan: Plan;
  budgetWei: string;
  maximumCommittedWei: string;
  records: Evidence[];
  inFlight: null | {
    id: string;
    nonce: number;
    expectedAddress: Address;
    transactionHash: Hex;
    maximumFeeWei: string;
  };
}
const same = (a: string | null | undefined, b: string) => a?.toLowerCase() === b.toLowerCase();
const readAbi = parseAbi([
  "function hasRole(bytes32,address) view returns (bool)",
  "function defaultAdmin() view returns (address)",
  "function ORGANIZER_ROLE() view returns (bytes32)",
  "function eventCount() view returns (uint256)",
  "function nextEventId() view returns (uint256)",
  "function MAX_SEAT_BATCH() view returns (uint256)",
  "function ALL_BENEFITS() view returns (uint256)",
  "function nextTokenId() view returns (uint256)",
  "function supportsInterface(bytes4) view returns (bool)",
  "function eventManager() view returns (address)",
  "function ticket() view returns (address)",
  "function manager() view returns (address)",
  "function deploymentKey() view returns (bytes32)",
  "function MAX_CREDENTIAL_LIFETIME() view returns (uint256)",
  "function eip712Domain() view returns (bytes1,string,string,uint256,address,bytes32,uint256[])",
]);
const role = (name: string) => keccak256(stringToHex(name));

export async function assertChain(client: ReadClient, chainId: number, genesis: Hex) {
  assert.equal(await client.getChainId(), chainId, "Wrong RPC chain ID");
  assert(same((await client.getBlock({ blockNumber: 0n })).hash, genesis), "Genesis changed");
}
export async function verifyStep(client: ReadClient, plan: Plan, step: Step, hash: Hex): Promise<Evidence> {
  const [r, t] = await Promise.all([client.getTransactionReceipt({ hash }), client.getTransaction({ hash })]);
  assert(
    r.status === "success" && same(r.transactionHash, hash) && same(t.hash, hash),
    "Missing successful exact receipt",
  );
  assert(same(r.from, plan.administrator) && same(t.from, plan.administrator), "Unexpected signer");
  assert.equal(t.nonce, step.nonce, "Unexpected nonce");
  assert.equal(t.value, 0n, "Nonzero transaction value");
  assert(same(t.input, step.data), "Transaction calldata mismatch");
  assert.equal(t.to?.toLowerCase() ?? null, step.to?.toLowerCase() ?? null);
  assert.equal(r.to?.toLowerCase() ?? null, step.to?.toLowerCase() ?? null);
  assert(
    t.blockNumber === r.blockNumber && same(t.blockHash, r.blockHash),
    "Receipt/transaction block mismatch",
  );
  assert(
    same((await client.getBlock({ blockNumber: r.blockNumber })).hash, r.blockHash),
    "Receipt is not canonical",
  );
  const e: Evidence = {
    id: step.id,
    hash,
    blockNumber: String(r.blockNumber),
    blockHash: r.blockHash,
    gasUsed: String(r.gasUsed),
    effectiveGasPrice: String(r.effectiveGasPrice),
  };
  if (step.type === "CREATE") {
    assert(same(r.contractAddress, step.address), "Unexpected CREATE address");
    const code = await client.getCode({ address: step.address, blockNumber: r.blockNumber });
    assert(code && code !== "0x", "Missing runtime code");
    e.runtimeBytecodeHash = keccak256(code);
  } else assert.equal(r.contractAddress, null, "Grant is not a creation");
  return e;
}

export async function verifyGraph(client: ReadClient, j: Journal) {
  await assertChain(client, j.chainId, j.genesisBlockHash);
  const latest = await client.getBlock({ blockTag: "latest" });
  assert(latest.number !== null && latest.hash, "Missing verification snapshot");
  const blockNumber = latest.number;
  for (const step of j.plan.steps) {
    const recorded = j.records.find((r) => r.id === step.id);
    assert(recorded, "Missing deployment evidence: " + step.id);
    const actual = await verifyStep(client, j.plan, step, recorded.hash);
    assert.deepEqual(actual, recorded, "Deployment evidence changed");
    assert(BigInt(actual.blockNumber) <= blockNumber, "Receipt beyond verification snapshot");
    const o = { address: step.address, abi: readAbi, blockNumber } as const;
    if (step.type === "GRANT") {
      assert.equal(
        await client.readContract({
          ...o,
          functionName: "hasRole",
          args: [ORGANIZER_ROLE, j.plan.organizer],
        }),
        true,
      );
      continue;
    }
    const code = await client.getCode({ address: step.address, blockNumber });
    assert(
      code && code !== "0x" && same(keccak256(code), actual.runtimeBytecodeHash!),
      "Current runtime changed",
    );
    if (step.family !== "admission") {
      assert.equal(
        await client.readContract({ ...o, functionName: "hasRole", args: [zeroHash, j.plan.administrator] }),
        true,
      );
    }
    if (step.family === "v1" || step.family === "v2") {
      assert.equal(await client.readContract({ ...o, functionName: "ORGANIZER_ROLE" }), ORGANIZER_ROLE);
      assert.equal(
        await client.readContract({
          ...o,
          functionName: "eventCount",
          blockNumber: BigInt(actual.blockNumber),
        }),
        0n,
      );
      if (step.family === "v2") {
        assert.equal(
          await client.readContract({
            ...o,
            functionName: "nextEventId",
            blockNumber: BigInt(actual.blockNumber),
          }),
          1n,
        );
        assert.equal(await client.readContract({ ...o, functionName: "MAX_SEAT_BATCH" }), 100n);
        assert.equal(await client.readContract({ ...o, functionName: "ALL_BENEFITS" }), 63n);
        assert.equal(
          await client.readContract({
            ...o,
            functionName: "hasRole",
            args: [ORGANIZER_ROLE, j.plan.organizer],
          }),
          false,
        );
      }
    } else if (step.family === "ticket") {
      assert(
        same(await client.readContract({ ...o, functionName: "eventManager" }), step.managerAddress!),
        "Wrong manager",
      );
      const iface = step.variant === "ERC721" ? "0x80ac58cd" : "0xd9b67a26",
        other = step.variant === "ERC721" ? "0xd9b67a26" : "0x80ac58cd";
      assert.equal(
        await client.readContract({ ...o, functionName: "supportsInterface", args: [iface] }),
        true,
      );
      assert.equal(
        await client.readContract({ ...o, functionName: "supportsInterface", args: [other] }),
        false,
      );
      assert.equal(
        await client.readContract({
          ...o,
          functionName: "nextTokenId",
          blockNumber: BigInt(actual.blockNumber),
        }),
        1n,
      );
      for (const name of ["MINTER_ROLE", "MARKETPLACE_ROLE", "ADMISSION_ROLE"])
        assert.equal(
          await client.readContract({
            ...o,
            functionName: "hasRole",
            args: [role(name), j.plan.administrator],
          }),
          false,
        );
    } else {
      assert(
        same(await client.readContract({ ...o, functionName: "ticket" }), step.ticketAddress!),
        "Wrong ticket",
      );
      assert(
        same(await client.readContract({ ...o, functionName: "manager" }), step.managerAddress!),
        "Wrong manager",
      );
      assert.equal(await client.readContract({ ...o, functionName: "deploymentKey" }), step.deploymentKey);
      const domain = await client.readContract({ ...o, functionName: "eip712Domain" });
      assert.equal(domain[1], step.family === "resale" ? "ProleTicket Resale" : "ProleTicket Admission");
      assert.equal(domain[2], "1");
      assert.equal(domain[3], BigInt(j.chainId));
      assert(same(domain[4], step.address));
      if (step.family === "admission")
        assert.equal(await client.readContract({ ...o, functionName: "MAX_CREDENTIAL_LIFETIME" }), 120n);
      const ticket = { address: step.ticketAddress!, abi: readAbi, blockNumber } as const;
      assert.equal(
        await client.readContract({
          ...ticket,
          functionName: "hasRole",
          args: [role(step.family === "resale" ? "MARKETPLACE_ROLE" : "ADMISSION_ROLE"), step.address],
        }),
        false,
      );
      if (step.family === "resale")
        for (const name of ["RELAYER_ROLE", "SETTLER_ROLE"])
          assert.equal(
            await client.readContract({
              ...o,
              functionName: "hasRole",
              args: [role(name), j.plan.administrator],
            }),
            false,
          );
    }
  }
  assert(same((await client.getBlock({ blockNumber })).hash, latest.hash), "Verification snapshot changed");
  await assertChain(client, j.chainId, j.genesisBlockHash);
}

async function atomicJson(path: string, obj: unknown, initial = false) {
  const contents = JSON.stringify(obj, null, 2) + "\n";
  if (initial) {
    await writeFile(path, contents, { flag: "wx", mode: 0o600, flush: true });
    return;
  }
  const tmp = path + "." + randomUUID() + ".tmp";
  await writeFile(tmp, contents, { flag: "wx", mode: 0o600, flush: true });
  await rename(tmp, path);
}
export function createJournal(
  plan: Plan,
  network: string,
  chainId: number,
  genesisBlockHash: Hex,
  budget: bigint,
): Journal {
  assert(budget > 0n, "Positive fee budget required");
  return {
    schemaVersion: 1,
    status: "DEPLOYING",
    network,
    chainId,
    genesisBlockHash,
    plan,
    budgetWei: String(budget),
    maximumCommittedWei: "0",
    records: [],
    inFlight: null,
  };
}
async function withWriter<T>(dir: string, operation: () => Promise<T>): Promise<T> {
  await mkdir(dir, { recursive: true });
  const lock = join(dir, "deployment-active.lock");
  await writeFile(lock, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + "\n", {
    flag: "wx",
    mode: 0o600,
    flush: true,
  });
  try {
    return await operation();
  } finally {
    await unlink(lock);
  }
}
export async function executeDeployment(ports: Ports, j: Journal, dir: string, confirmations: number) {
  assert(j.status === "DEPLOYING" && !j.records.length && !j.inFlight, "Only a fresh journal can broadcast");
  await assertChain(ports.client, j.chainId, j.genesisBlockHash);
  await withWriter(dir, async () => {
    // Exclusive initial journal creation prevents a second generation from replacing the first.
    await atomicJson(join(dir, "deployment-journal.json"), j, true);
    await sendRemaining(ports, j, dir, confirmations);
  });
}
async function sendRemaining(ports: Ports, j: Journal, dir: string, confirmations: number) {
  const { client } = ports;
  const path = join(dir, "deployment-journal.json");
  assert(j.status === "DEPLOYING" && !j.inFlight, "Resolve the in-flight transaction before continuing");
  for (const step of j.plan.steps.slice(j.records.length)) {
    await assertChain(client, j.chainId, j.genesisBlockHash);
    const [latest, pending, balance, price] = await Promise.all([
      client.getTransactionCount({ address: j.plan.administrator, blockTag: "latest" }),
      client.getTransactionCount({ address: j.plan.administrator, blockTag: "pending" }),
      client.getBalance({ address: j.plan.administrator }),
      client.getGasPrice(),
    ]);
    assert(latest === step.nonce && pending === latest, "Administrator nonce changed or transaction pending");
    if (step.type === "CREATE") {
      const code = await client.getCode({ address: step.address });
      assert(!code || code === "0x", "Predicted address already contains code");
    }
    const gasEstimate = await client.estimateGas({
      account: j.plan.administrator,
      to: step.to ?? undefined,
      data: step.data,
      value: 0n,
    });
    const gas = (gasEstimate * 120n + 99n) / 100n;
    const gasPrice = (price * 115n + 99n) / 100n;
    assert(gas > 0n && gasPrice > 0n, "Invalid gas estimate");
    const maximum = gas * gasPrice;
    assert(
      maximum <= balance && BigInt(j.maximumCommittedWei) + maximum <= BigInt(j.budgetWei),
      "Insufficient test ETH or deployment fee budget",
    );
    const raw = await ports.sign({
      type: "legacy",
      chainId: j.chainId,
      nonce: step.nonce,
      to: step.to ?? undefined,
      data: step.data,
      value: 0n,
      gas,
      gasPrice,
    });
    const signed = parseTransaction(raw);
    assert(
      signed.type === "legacy" &&
        signed.chainId === j.chainId &&
        signed.nonce === step.nonce &&
        (signed.to?.toLowerCase() ?? null) === (step.to?.toLowerCase() ?? null) &&
        same(signed.data, step.data) &&
        (signed.value ?? 0n) === 0n &&
        signed.gas === gas &&
        signed.gasPrice === gasPrice &&
        same(
          await recoverTransactionAddress({ serializedTransaction: raw as TransactionSerializedLegacy }),
          j.plan.administrator,
        ),
      "Signed transaction differs from the intended deployment",
    );
    const hash = keccak256(raw);
    j.inFlight = {
      id: step.id,
      nonce: step.nonce,
      expectedAddress: step.address,
      transactionHash: hash,
      maximumFeeWei: String(maximum),
    };
    j.maximumCommittedWei = String(BigInt(j.maximumCommittedWei) + maximum);
    // Persist exact signed hash before the first network submission. Never persist raw signed bytes or keys.
    await atomicJson(path, j);
    await assertChain(client, j.chainId, j.genesisBlockHash);
    assert(same(await ports.broadcast(raw), hash), "RPC returned a different transaction hash");
    console.log("Submitted", step.id, hash);
    const receipt = await client.waitForTransactionReceipt({
      hash,
      confirmations,
      timeout: 180_000,
      retryCount: 0,
    });
    assert(
      same(receipt.transactionHash, hash) && receipt.status === "success",
      "Unexpected/reverted receipt",
    );
    j.records.push(await verifyStep(client, j.plan, step, hash));
    j.inFlight = null;
    await atomicJson(path, j);
  }
  await verifyGraph(client, j);
  // Only the journal can authorize the manifest export; keep it DEPLOYING until graph is verified.
  j.status = "READY";
  await atomicJson(path, j);
}
/**
 * Resume only a verified prefix. A recorded pending hash must have an exact successful
 * canonical receipt; unknown, dropped, reverted and replacement transactions stop.
 */
export async function resumeDeployment(
  ports: Ports,
  dir: string,
  chainId: number,
  network: string,
  artifacts: Artifacts,
  expectedAdmin: Address,
  expectedOrganizer: Address,
  budget: bigint,
  confirmations: number,
): Promise<Journal> {
  return withWriter(dir, async () => {
    const path = join(dir, "deployment-journal.json");
    const j = JSON.parse(await readFile(path, "utf8")) as Journal;
    assert(
      j.schemaVersion === 1 && j.status === "DEPLOYING" && j.chainId === chainId && j.network === network,
      "No matching unfinished deployment",
    );
    assert(
      same(j.plan.administrator, expectedAdmin) && same(j.plan.organizer, expectedOrganizer),
      "Resume wallet identity mismatch",
    );
    assertPlan(j.plan, artifacts);
    assert(j.records.length <= j.plan.steps.length, "Invalid journal prefix");
    assert(
      /^\d+$/.test(j.maximumCommittedWei) && BigInt(j.maximumCommittedWei) <= BigInt(j.budgetWei),
      "Invalid persisted budget",
    );
    assert(budget >= BigInt(j.budgetWei), "Resume cannot reduce the original total fee budget");
    await assertChain(ports.client, chainId, j.genesisBlockHash);
    for (let i = 0; i < j.records.length; i++) {
      const expected = j.plan.steps[i],
        record = j.records[i];
      assert.equal(record.id, expected.id, "Mismatched journal prefix");
      assert.deepEqual(
        await verifyStep(ports.client, j.plan, expected, record.hash),
        record,
        "Previously recorded transaction changed",
      );
    }
    if (j.inFlight) {
      const step = j.plan.steps[j.records.length],
        pending = j.inFlight;
      assert(
        step &&
          pending.id === step.id &&
          pending.nonce === step.nonce &&
          same(pending.expectedAddress, step.address),
        "Invalid in-flight identity",
      );
      // Read receipt first. If unavailable, do not wait indefinitely or sign a replacement.
      const evidence = await verifyStep(ports.client, j.plan, step, pending.transactionHash);
      const confirmed = await ports.client.waitForTransactionReceipt({
        hash: pending.transactionHash,
        confirmations,
        timeout: 180_000,
        retryCount: 0,
      });
      assert(
        same(confirmed.transactionHash, pending.transactionHash) && confirmed.status === "success",
        "Unexpected in-flight receipt",
      );
      assert.deepEqual(
        await verifyStep(ports.client, j.plan, step, pending.transactionHash),
        evidence,
        "In-flight evidence changed",
      );
      j.records.push(evidence);
      j.inFlight = null;
    }
    const nextNonce = j.plan.startingNonce + j.records.length;
    const [latest, pending, balance] = await Promise.all([
      ports.client.getTransactionCount({ address: expectedAdmin, blockTag: "latest" }),
      ports.client.getTransactionCount({ address: expectedAdmin, blockTag: "pending" }),
      ports.client.getBalance({ address: expectedAdmin }),
    ]);
    assert(latest === nextNonce && pending === latest, "Unexpected or unresolved administrator nonce; stop");
    assert(
      budget - BigInt(j.maximumCommittedWei) <= balance,
      "Remaining fee budget exceeds test ETH balance",
    );
    j.budgetWei = String(budget);
    await atomicJson(path, j);
    await sendRemaining(ports, j, dir, confirmations);
    return j;
  });
}
export async function verifySavedDeployment(
  client: ReadClient,
  dir: string,
  chainId: number,
  network: string,
  artifacts: Artifacts,
) {
  const j = JSON.parse(await readFile(join(dir, "deployment-journal.json"), "utf8")) as Journal;
  assert(
    j.schemaVersion === 1 &&
      j.status === "READY" &&
      j.chainId === chainId &&
      j.network === network &&
      j.inFlight === null,
    "No complete matching testnet journal; inspect pending evidence manually",
  );
  assert(j.plan.steps.length === 12 && j.records.length === 12, "Incomplete deployment");
  assertPlan(j.plan, artifacts);
  await verifyGraph(client, j);
  return j;
}

/** Manifest fields intentionally follow the existing registry schema; network and signer policy must be adapted in S5-02. */
export function manifests(j: Journal, artifacts: Artifacts) {
  assert(j.status === "READY" && j.inFlight === null && j.records.length === 12, "Deployment is incomplete");
  const records = new Map(j.records.map((r) => [r.id, r]));
  const stepFor = (family: Family, variant: string) =>
    j.plan.steps.find((s) => s.family === family && s.variant === variant && s.type === "CREATE")!;
  const common = {
    status: "READY",
    network: j.network,
    chainId: j.chainId,
    genesisBlockHash: j.genesisBlockHash,
  };
  const evidence = (s: Step) => {
    const r = records.get(s.id)!;
    return {
      variant: s.variant,
      address: s.address,
      deploymentTransactionHash: r.hash,
      deploymentBlockNumber: r.blockNumber,
      deploymentBlockHash: r.blockHash,
      deploymentGasUsed: r.gasUsed,
      runtimeBytecodeHash: r.runtimeBytecodeHash,
    };
  };
  const creation = (family: Family) => VARIANTS.map((v) => stepFor(family, v));
  const managerInfo = (family: "v1" | "v2") => {
    const a = artifacts[family === "v1" ? "EventManager" : "EventManagerV2"];
    return {
      rpcUrl: "https://sepolia-rollup.arbitrum.io/rpc",
      generatedAt: new Date().toISOString(),
      contractName: family === "v1" ? "EventManager" : "EventManagerV2",
      creationBytecodeHash: keccak256(a.bytecode),
      abi: a.abi,
    };
  };
  const v1 = {
    schemaVersion: 1,
    ...common,
    ...managerInfo("v1"),
    deployments: creation("v1").map((s) => {
      const grant = records.get(`v1:${s.variant}:GRANT`)!;
      return {
        ...evidence(s),
        administrator: j.plan.administrator,
        organizer: j.plan.organizer,
        organizerRole: ORGANIZER_ROLE,
        roleGrantTransactionHash: grant.hash,
        roleGrantGasUsed: grant.gasUsed,
      };
    }),
  };
  const v2 = {
    schemaVersion: 2,
    contractVersion: 2,
    ...common,
    ...managerInfo("v2"),
    deploymentId: j.plan.generation.v2,
    startedAt: j.plan.startedAt,
    organizerBootstrap: "NONE",
    inFlight: null,
    deployments: creation("v2").map((s) => ({
      ...evidence(s),
      administrator: j.plan.administrator,
      organizerRole: ORGANIZER_ROLE,
    })),
  };
  const tickets = {
    schemaVersion: 1,
    kind: "TicketPasses",
    ...common,
    deploymentId: j.plan.generation.ticket,
    eventManagerDeploymentId: j.plan.generation.v2,
    administrator: j.plan.administrator,
    operationalRolesGranted: false,
    inFlight: null,
    deployments: creation("ticket").map((s) => ({
      ...evidence(s),
      contractName: s.contract,
      managerAddress: s.managerAddress,
      managerDeploymentTransactionHash: records.get(stepFor("v2", s.variant).id)!.hash,
      creationBytecodeHash: s.creationBytecodeHash,
    })),
  };
  function dependent(family: "resale" | "admission") {
    const rows = creation(family);
    return {
      schemaVersion: 1,
      ...(family === "admission" ? { controllerVersion: 1 } : {}),
      kind: family === "resale" ? "ResaleMarketplaces" : "AdmissionControllers",
      ...common,
      deploymentId: j.plan.generation[family],
      ticketDeploymentId: j.plan.generation.ticket,
      administrator: j.plan.administrator,
      creationBytecodeHash: rows[0].creationBytecodeHash,
      inFlight: null,
      deployments: rows.map((s) => ({
        ...evidence(s),
        deploymentKey: s.deploymentKey,
        ticketAddress: s.ticketAddress,
        ticketDeploymentTransactionHash: records.get(stepFor("ticket", s.variant).id)!.hash,
        managerAddress: s.managerAddress,
      })),
    };
  }
  return {
    "event-managers.json": v1,
    "event-managers-v2.json": v2,
    "ticket-passes.json": tickets,
    "resale-marketplaces.json": dependent("resale"),
    "admission-controllers.json": dependent("admission"),
  };
}
export async function exportManifests(j: Journal, artifacts: Artifacts, dir: string) {
  // Artifact identity must still match the exact creation code in the journal.
  assertPlan(j.plan, artifacts);
  for (const [name, value] of Object.entries(manifests(j, artifacts))) {
    const path = join(dir, name);
    try {
      const existing = JSON.parse(await readFile(path, "utf8"));
      assert.deepEqual(
        { ...existing, generatedAt: undefined },
        { ...value, generatedAt: undefined },
        "Existing manifest differs: " + name,
      );
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      await atomicJson(path, value, true);
    }
  }
}
