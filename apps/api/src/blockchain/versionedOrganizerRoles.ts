import { scanLogs } from "./logRanges.js";
import { CHAIN_ID } from "./network.js";
import { encodeFunctionData, getAddress, parseAbi, parseAbiItem, zeroHash } from "viem";
import type { Address, Hex } from "viem";
import { publicClient } from "./client.js";
import { ORGANIZER_ROLE } from "./deployments.js";
import { ensure, same } from "./deploymentsV2.js";
import { assertVersionSnapshots } from "./deploymentRegistry.js";
import type { RegisteredDeployment, VerifiedVersions } from "./deploymentRegistry.js";
import { assertLocalSignerReady, LOCAL_ADMIN, submitAdministratorCall } from "./signer.js";

const roleAbi = parseAbi([
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function grantRole(bytes32 role, address account)",
  "function revokeRole(bytes32 role, address account)",
]);
const roleGranted = parseAbiItem("event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)");
export interface RoleObservation { authorized: boolean; blockNumber: bigint; blockHash: Hex }
export interface RoleReceipt { status: "CONFIRMED" | "REVERTED"; blockNumber: bigint; blockHash: Hex }
export interface RoleTransaction { from: Address; to: Address | null; input: Hex; value: bigint }

export function roleTransactionData(wallet: Address, desired: boolean): Hex {
  return encodeFunctionData({ abi: roleAbi, functionName: desired ? "grantRole" : "revokeRole", args: [ORGANIZER_ROLE, wallet] });
}
export function assertRoleTransaction(tx: RoleTransaction, deployment: RegisteredDeployment, wallet: Address, desired: boolean): void {
  ensure(same(tx.from, LOCAL_ADMIN) && same(tx.from, deployment.administrator), "Unexpected role transaction sender");
  ensure(same(tx.to, deployment.contract_address), "Unexpected role transaction destination");
  ensure(tx.value === 0n && same(tx.input, roleTransactionData(wallet, desired)), "Unexpected role transaction calldata or value");
}
function assertTarget(deployment: RegisteredDeployment, verified: VerifiedVersions): void {
  const expected = verified.identities.find(d => d.deployment_id === deployment.deployment_id && d.variant === deployment.variant);
  ensure(expected && Object.entries(expected).every(([key, value]) => String(deployment[key as keyof RegisteredDeployment]) === String(value)), "Target is not a verified current deployment");
  ensure(deployment.chain_id === CHAIN_ID && same(deployment.administrator, LOCAL_ADMIN), "Unexpected local role target");
}
export async function assertObservation(observation: RoleObservation): Promise<void> {
  const block = await publicClient.getBlock({ blockNumber: observation.blockNumber });
  ensure(same(block.hash, observation.blockHash), "Role observation is no longer canonical");
}
export async function observeOrganizerRole(deployment: RegisteredDeployment, verified: VerifiedVersions, wallet: Address): Promise<RoleObservation> {
  assertTarget(deployment, verified);
  await assertVersionSnapshots(verified);
  const block = await publicClient.getBlock({ blockTag: "latest" });
  ensure(block.number !== null && block.hash !== null && block.number >= BigInt(deployment.deployment_block_number), "Missing role observation block");
  const authorized = await publicClient.readContract({ address: deployment.contract_address, abi: roleAbi, functionName: "hasRole", args: [ORGANIZER_ROLE, wallet], blockNumber: block.number });
  const observation = { authorized, blockNumber: block.number, blockHash: block.hash };
  await assertObservation(observation);
  await assertVersionSnapshots(verified);
  return observation;
}
export async function discoverVersionedOrganizerWallets(deployment: RegisteredDeployment, verified: VerifiedVersions): Promise<string[]> {
  assertTarget(deployment, verified);
  const snapshot = deployment.contract_version === 1 ? verified.v1 : verified.v2;
  const logs = await scanLogs("role:"+deployment.contract_address+":"+ORGANIZER_ROLE,BigInt(deployment.deployment_block_number),snapshot.blockNumber,(fromBlock,toBlock,client)=>client.getLogs({ address: deployment.contract_address, event: roleGranted, args: { role: ORGANIZER_ROLE }, fromBlock, toBlock, strict: true }));
  await assertVersionSnapshots(verified);
  return [...new Set(logs.flatMap(log => log.args.account ? [log.args.account.toLowerCase()] : []))];
}
// All preflight checks precede durable STARTED insertion. The returned closure
// only submits the already simulated fixed role operation; no generic signer API.
export async function prepareOrganizerChange(deployment: RegisteredDeployment, verified: VerifiedVersions, wallet: Address, desired: boolean): Promise<() => Promise<Hex>> {
  assertTarget(deployment, verified);
  await assertLocalSignerReady();
  await assertVersionSnapshots(verified);
  const authorized = await publicClient.readContract({ address: deployment.contract_address, abi: roleAbi, functionName: "hasRole", args: [zeroHash, LOCAL_ADMIN] });
  ensure(authorized, "Local signer no longer has default administrator role");
  await publicClient.simulateContract({ address: deployment.contract_address, abi: roleAbi, functionName: desired ? "grantRole" : "revokeRole", args: [ORGANIZER_ROLE, wallet], account: LOCAL_ADMIN });
  await assertVersionSnapshots(verified);
  return () => submitAdministratorCall(deployment.contract_address, roleTransactionData(wallet,desired));
}
// A successful receipt proves execution, not the current role: the worker
// separately observes the latest state before marking the job SYNCED.
export async function verifyOrganizerReceipt(deployment: RegisteredDeployment, verified: VerifiedVersions, wallet: Address, desired: boolean, hash: Hex): Promise<RoleReceipt> {
  assertTarget(deployment, verified);
  const [receipt, tx] = await Promise.all([publicClient.getTransactionReceipt({ hash }), publicClient.getTransaction({ hash })]);
  assertRoleTransaction(tx, deployment, getAddress(wallet), desired);
  ensure(same(receipt.transactionHash, hash) && same(tx.hash, hash) && same(receipt.from, LOCAL_ADMIN) && same(receipt.to, deployment.contract_address), "Receipt identity mismatch");
  ensure(receipt.blockNumber >= BigInt(deployment.deployment_block_number) && tx.blockNumber === receipt.blockNumber && same(tx.blockHash, receipt.blockHash), "Receipt block mismatch");
  const block = await publicClient.getBlock({ blockNumber: receipt.blockNumber });
  ensure(same(block.hash, receipt.blockHash), "Role receipt is not canonical");
  await assertVersionSnapshots(verified);
  ensure(receipt.status === "success" || receipt.status === "reverted", "Unexpected receipt status");
  return { status: receipt.status === "success" ? "CONFIRMED" : "REVERTED", blockNumber: receipt.blockNumber, blockHash: receipt.blockHash };
}
