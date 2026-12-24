import { scanLogs } from "./logRanges.js";
import { encodeFunctionData, parseAbi, parseAbiItem } from "viem";
import type { Address, Hex } from "viem";
import { publicClient } from "./client.js";
import { assertSnapshot, ORGANIZER_ROLE } from "./deployments.js";
import type { DeploymentRecord, VerifiedDeployments } from "./deployments.js";
import { assertLocalSignerReady, LOCAL_ADMIN, submitAdministratorCall } from "./signer.js";

const roleAbi = parseAbi([
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function grantRole(bytes32 role, address account)",
  "function revokeRole(bytes32 role, address account)",
]);
const roleGranted = parseAbiItem(
  "event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)",
);
const DEFAULT_ADMIN_ROLE = `0x${"00".repeat(32)}` as Hex;

export async function hasOrganizerRole(deployment: DeploymentRecord, wallet: Address) {
  return publicClient.readContract({
    address: deployment.address,
    abi: roleAbi,
    functionName: "hasRole",
    args: [ORGANIZER_ROLE, wallet],
  });
}

// Discover manual grants, even for wallets not registered in PostgreSQL.
// A full historical scan is acceptable only on our small local chain.
export async function discoverOrganizerWallets(
  deployment: DeploymentRecord, verified: VerifiedDeployments,
): Promise<string[]> {
  const logs = await scanLogs("role:"+deployment.address+":"+ORGANIZER_ROLE,BigInt(deployment.deploymentBlockNumber),verified.blockNumber,(fromBlock,toBlock,client)=>client.getLogs({
    address: deployment.address,
    event: roleGranted,
    args: { role: ORGANIZER_ROLE },
    fromBlock,
    toBlock,
    strict: true,
  }));
  return [...new Set(logs.flatMap(log => log.args.account ? [log.args.account.toLowerCase()] : []))];
}

export async function submitOrganizerRole(
  deployment: DeploymentRecord,
  verified: VerifiedDeployments,
  wallet: Address,
  desired: boolean,
): Promise<Hex> {
  await assertLocalSignerReady();
  await assertSnapshot(verified);
  if (deployment.administrator.toLowerCase() !== LOCAL_ADMIN.toLowerCase()) {
    throw new Error("Unexpected deployment administrator");
  }
  const authorized = await publicClient.readContract({
    address: deployment.address, abi: roleAbi, functionName: "hasRole",
    args: [DEFAULT_ADMIN_ROLE, LOCAL_ADMIN],
  });
  if (!authorized) throw new Error("Signer no longer has the default admin role");

  await publicClient.simulateContract({
    address: deployment.address,
    abi: roleAbi,
    functionName: desired ? "grantRole" : "revokeRole",
    args: [ORGANIZER_ROLE, wallet],
    account: LOCAL_ADMIN,
  });
  // Only the fixed role and verified EventManager address can be used.
  return submitAdministratorCall(deployment.address, encodeFunctionData({abi:roleAbi,functionName:desired ? "grantRole":"revokeRole",args:[ORGANIZER_ROLE,wallet]}));
}
