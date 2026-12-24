import { waitForOperationalReceipt } from "./broadcast.js";
import { CHAIN_ID, network, assertWorkerEnvironment, assertRuntimeDatabase } from "./network.js";
import { assertAdministratorReady, submitAdministratorCall } from "./signer.js";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile, rename } from "node:fs/promises";
import type { Pool, PoolClient } from "pg";
import { createWalletClient, getAddress, getContractAddress, encodeFunctionData, http, keccak256, toHex, zeroHash } from "viem";
import type { Address, Hex } from "viem";
import { hardhat } from "viem/chains";
import { LOCAL_RPC_URL, publicClient, verifyBlockchainConnection } from "./client.js";
import { ensure, same } from "./deploymentsV2.js";
import { assertVersionSnapshots } from "./deploymentRegistry.js";
import { verifiedTicketRegistry } from "./ticketDeploymentRegistry.js";
import {
  ADMIN, RELAYER, SETTLER, manifestPath, creationCode, marketplaceRole, roleAbi, verifyResaleDeployments,
} from "./resaleDeployments.js";
import type { MarketEntry, ResaleManifest } from "./resaleDeployments.js";
import {
  activeMembers, inspectResaleRegistry, verifiedResaleRegistry, inspectPermissions,
} from "./resaleDeploymentRegistry.js";

// Local unlocked Hardhat accounts only. No private key or user-supplied target is accepted.
const rpc = "http://127.0.0.1:8545";
const wallet = createWalletClient({ chain: hardhat, transport: http(rpc, { retryCount: 0, timeout: 15000 }) });
const constructorAbi = [{ type: "constructor", stateMutability: "nonpayable", inputs: [
  { type: "address", name: "administrator" }, { type: "address", name: "pass" },
  { type: "bytes32", name: "key" },
] }] as const;
type Progress = Omit<ResaleManifest, "status" | "inFlight"> & {
  status: "DEPLOYING" | "READY";
  inFlight: null | {
    variant: MarketEntry["variant"]; ticketAddress: Address; deploymentKey: Hex;
    nonce: number; expectedAddress: Address; transactionHash: Hex | null;
  };
};

async function persist(state: Progress, initial = false) {
  const serialized = JSON.stringify(state, null, 2) + "\n";
  if (initial) {
    await mkdir(new URL("./", manifestPath), { recursive: true });
    await writeFile(manifestPath, serialized, { flag: "wx", mode: 0o600, flush: true });
    return;
  }
  const tmp = new URL("resale-marketplaces." + randomUUID() + ".tmp", manifestPath);
  await writeFile(tmp, serialized, { flag: "wx", mode: 0o600, flush: true });
  await rename(tmp, manifestPath);
}

async function adminNonce(lock: PoolClient, genesis: Hex) {
  await lock.query("SELECT 1");
  const [chain, block, latest, pending] = await Promise.all([
    publicClient.getChainId(), publicClient.getBlock({ blockNumber: 0n }),
    publicClient.getTransactionCount({ address: ADMIN, blockTag: "latest" }),
    publicClient.getTransactionCount({ address: ADMIN, blockTag: "pending" }),
  ]);
  ensure(chain === CHAIN_ID && same(block.hash, genesis), "Local deployment generation changed");
  ensure(latest === pending, "Administrator has a pending transaction. Reconcile it first");
  return latest;
}

export async function withAdministrator<T>(pool: Pool, action: (lock: PoolClient) => Promise<T>) {
  assertWorkerEnvironment();
  ensure(process.env.MOCK_PAYMENTS_ONLY === "true", "Mock development environment required");
  const lock = await pool.connect();
  let disconnected = false;
  lock.on("error", () => { disconnected = true; });
  try {
    const { rows } = await lock.query("SELECT current_database() AS name, pg_try_advisory_lock(604218,2) AS locked");
    ensure(rows[0].name === network.database && rows[0].locked, "Stop the role-sync worker or other administrator process first");
    await assertRuntimeDatabase(lock);
    await verifyBlockchainConnection();
    if (network.testnet) { await assertAdministratorReady(); ensure(!disconnected, "Administrator lock lost"); return await action(lock); }
    const response = await fetch(rpc, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "hardhat_getAutomine", params: [] }),
      signal: AbortSignal.timeout(5000) });
    const data = await response.json() as { result?: boolean };
    ensure(response.ok && data.result === true, "Local Hardhat automining required");
    const accounts = await wallet.getAddresses();
    ensure(!disconnected && same(accounts[0], ADMIN) && same(accounts[6], RELAYER) && same(accounts[7], SETTLER),
      "Unexpected Hardhat account set. Check accounts 0, 6 and 7");
    return await action(lock);
  } finally {
    // Drop this dedicated connection, releasing its session lock even after an error.
    lock.release(true);
  }
}

export async function deployMarkets(pool: Pool, lock: PoolClient, artifactHash: string, genesisHash: string) {
  ensure(!network.testnet,"S5-01 is the only public testnet deployment path");
  const bytecode = await creationCode();
  ensure(same(keccak256(bytecode), artifactHash), "Hardhat and API artifact mismatch");
  const v = await verifiedTicketRegistry(pool);
  const genesis = v.manifest.genesisBlockHash;
  ensure(same(genesis, genesisHash), "Hardhat and API refer to different chains");
  const present = await lock.query("SELECT id FROM resale_marketplaces WHERE ticket_deployment_uuid=ANY($1::uuid[])",
    [v.tickets.map(t => t.id)]);
  ensure(!present.rows.length, "A marketplace is already registered for this ticket generation");
  for (const t of v.tickets) {
    const blockNumber = v.versions.v2.blockNumber;
    ensure(await publicClient.readContract({ address: t.contract_address, abi: roleAbi, blockNumber,
      functionName: "hasRole", args: [zeroHash, ADMIN] }), "Ticket administrator changed");
    const members = await activeMembers(t.contract_address, marketplaceRole, BigInt(t.deployment_block_number), blockNumber);
    ensure(!members.length, "Ticket pass already has a marketplace operator. Review current grants");
  }
  await adminNonce(lock, genesis);
  const m: Progress = {
    schemaVersion: 1, kind: "ResaleMarketplaces", network: "localhost", chainId: 31337, status: "DEPLOYING",
    deploymentId: randomUUID(), ticketDeploymentId: v.manifest.deploymentId, genesisBlockHash: genesis,
    creationBytecodeHash: keccak256(bytecode), administrator: ADMIN, deployments: [], inFlight: null,
  };
  await persist(m, true);
  for (const t of v.tickets) {
    await assertVersionSnapshots(v.versions);
    const nonce = await adminNonce(lock, genesis);
    const key = toHex(randomBytes(32));
    const expected = getContractAddress({ from: ADMIN, nonce: BigInt(nonce) });
    m.inFlight = { variant: t.variant, ticketAddress: t.contract_address, deploymentKey: key,
      nonce, expectedAddress: expected, transactionHash: null };
    await persist(m);
    const hash = await wallet.deployContract({ account: ADMIN, abi: constructorAbi, bytecode,
      args: [ADMIN, t.contract_address, key], nonce });
    m.inFlight.transactionHash = hash;
    await persist(m);
    console.log("Submitted", t.variant, hash);
    const r = await waitForOperationalReceipt({ hash, timeout: network.testnet ? 60000 : 30000 });
    ensure(r.status === "success" && same(r.transactionHash, hash) && same(r.contractAddress, expected)
      && same(r.from, ADMIN) && r.to === null, "Unexpected marketplace receipt");
    const code = await publicClient.getCode({ address: expected, blockNumber: r.blockNumber });
    ensure(code && code !== "0x", "No marketplace runtime");
    m.deployments.push({
      variant: t.variant, address: expected, deploymentKey: key, ticketAddress: getAddress(t.contract_address),
      ticketDeploymentTransactionHash: t.deployment_tx_hash, managerAddress: getAddress(t.manager_contract_address),
      deploymentTransactionHash: hash, deploymentBlockNumber: String(r.blockNumber),
      deploymentBlockHash: r.blockHash, deploymentGasUsed: String(r.gasUsed), runtimeBytecodeHash: keccak256(code),
    });
    m.inFlight = null;
    await persist(m);
  }
  const confirmed = await verifyResaleDeployments(await verifiedTicketRegistry(pool), { ...m, status: "READY" });
  ensure((await inspectPermissions(confirmed)).every(p => !p.granted), "Unexpected initial role grants");
  await persist(confirmed.manifest);
  console.log("Marketplaces READY. No roles granted. Run resale-deployments:sync.");
}

export async function grantMarkets(pool: Pool, lock: PoolClient) {
  const initial = await inspectResaleRegistry(pool);
  const id = initial.manifest.deploymentId;
  // Preflight both standards before the first transaction. Make each pass transferable last.
  for (const p of initial.permissions) {
    ensure(await publicClient.readContract({ address: p.address, abi: roleAbi,
      functionName: "hasRole", args: [zeroHash, ADMIN] }), "Admin role missing on " + p.variant);
  }
  for (const target of initial.permissions) {
    if (target.granted) continue;
    const current = await inspectResaleRegistry(pool);
    ensure(current.manifest.deploymentId === id, "Marketplace generation changed during grant");
    const p = current.permissions.find(item => same(item.address, target.address) && item.role === target.role);
    ensure(p && same(p.account, target.account), "Grant target changed");
    if (p.granted) continue;
    const nonce = await adminNonce(lock, current.manifest.genesisBlockHash);
    await publicClient.simulateContract({ address: p.address, abi: roleAbi, account: ADMIN,
      functionName: "grantRole", args: [p.role, p.account] });
    const hash = await submitAdministratorCall(p.address, encodeFunctionData({abi:roleAbi,functionName:"grantRole",args:[p.role,p.account]}),nonce);
    console.log(p.variant, p.label, hash);
    const receipt = await waitForOperationalReceipt({ hash, timeout: network.testnet ? 60000 : 30000 });
    ensure(receipt.status === "success" && same(receipt.transactionHash, hash) &&
      same(receipt.from, ADMIN) && same(receipt.to, p.address) &&
      same((await publicClient.getBlock({ blockNumber: receipt.blockNumber })).hash, receipt.blockHash),
      "Grant receipt unavailable or inconsistent");
  }
  const result = await verifiedResaleRegistry(pool);
  ensure(result.manifest.deploymentId === id, "Deployment changed while granting");
  return result;
}
