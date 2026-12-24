import { createPublicClient, http } from "viem";
import type { Chain, Hex } from "viem";
import { CHAIN_ID, network } from "./network.js";

export { CHAIN_ID, network };
// Kept as backward-compatible exports for older local tooling/tests.
export const LOCAL_CHAIN_ID = 31337;
export const LOCAL_RPC_URL = "http://127.0.0.1:8545";
export const publicClient = createPublicClient({
  chain: network.chain as Chain,
  transport: http(network.rpc, { timeout: network.testnet ? 15000 : 5000, retryCount: 0 }),
  cacheTime: 0,
});
// Only scanLogs uses this optional log provider for historical log scans.
// Contract calls and canonical state verification remain on publicClient.
export const logClient = network.logRpc === network.rpc
  ? publicClient
  : createPublicClient({
      chain: network.chain as Chain,
      transport: http(network.logRpc, { timeout: 15000, retryCount: 0 }),
      cacheTime: 0,
    });
// Optional operational endpoint, separate from historical state verification.
export const broadcastClient = network.writeRpc === network.rpc
  ? publicClient
  : network.writeRpc === network.logRpc
    ? logClient
    : createPublicClient({
        chain: network.chain as Chain,
        transport: http(network.writeRpc, { timeout: 15000, retryCount: 0 }),
        cacheTime: 0,
      });
export async function verifyBlockchainConnection() {
  const chainId = await publicClient.getChainId();
  if (chainId !== CHAIN_ID) throw new Error("Unexpected blockchain chain ID");
  return chainId;
}
export async function assertMiningMode() {
  await verifyBlockchainConnection();
  if (network.testnet) return;
  const response = await fetch(LOCAL_RPC_URL, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "hardhat_getAutomine", params: [] }),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok || (await response.json()).result !== true) throw new Error("Hardhat automining required");
}
// Testnet produces blocks independently of our requests. Keep the pinned block
// canonical and require a bounded age; retain exact local head equality.
export function snapshotAcceptable(testnet: boolean, snapshot: { number: bigint; hash: Hex | null; timestamp: bigint },
  head: { number: bigint | null; hash: Hex | null; timestamp: bigint }, expectedHash: Hex) {
  if (!snapshot.hash || !head.hash || head.number === null || snapshot.hash.toLowerCase() !== expectedHash.toLowerCase()) return false;
  if (!testnet) return head.number === snapshot.number && head.hash.toLowerCase() === expectedHash.toLowerCase();
  return head.number >= snapshot.number && head.timestamp >= snapshot.timestamp &&
    head.timestamp - snapshot.timestamp <= 60n && (head.number !== snapshot.number || head.hash.toLowerCase() === expectedHash.toLowerCase());
}
export async function currentSnapshot(number: bigint, hash: Hex) {
  const head = await publicClient.getBlock({ blockTag: "latest" });
  if (network.testnet && (head.timestamp < BigInt(Math.floor(Date.now()/1000))-120n || head.timestamp > BigInt(Math.floor(Date.now()/1000))+120n)) throw new Error("Testnet head clock outside safety window");
  const pinned = network.testnet && head.number !== number ? await publicClient.getBlock({ blockNumber: number }) : head;
  if (pinned.number !== number || !snapshotAcceptable(network.testnet, { ...pinned, number }, head, hash))
    throw new Error("Blockchain snapshot stale or no longer canonical; refresh");
  return head;
}
