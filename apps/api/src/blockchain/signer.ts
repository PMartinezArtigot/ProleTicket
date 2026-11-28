import { createWalletClient, getAddress, http } from "viem";
import { hardhat } from "viem/chains";
import { publicClient, LOCAL_RPC_URL, verifyBlockchainConnection } from "./client.js";

// Publicly known Hardhat development account. Never use on a public network.
export const LOCAL_ADMIN = getAddress("0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266");

export const roleWallet = createWalletClient({
  account: LOCAL_ADMIN,
  chain: hardhat,
  transport: http(LOCAL_RPC_URL, { timeout: 5000, retryCount: 0 }),
});

export async function assertLocalSignerReady(): Promise<void> {
  if (process.env.ROLE_SYNC_ENABLED !== "true") {
    throw new Error("Role synchronization is not enabled");
  }
  if (process.env.NODE_ENV !== "development" ||
      LOCAL_RPC_URL !== "http://127.0.0.1:8545") {
    throw new Error("Role synchronization is restricted to local development");
  }
  await verifyBlockchainConnection();

  const accounts = await roleWallet.getAddresses();
  if (!accounts.some(a => a.toLowerCase() === LOCAL_ADMIN.toLowerCase())) {
    throw new Error("Expected local administrator account unavailable");
  }

  // This prototype relies on immediate local mining and a single writer.
  const response = await fetch(LOCAL_RPC_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "hardhat_getAutomine", params: [] }),
    signal: AbortSignal.timeout(5000),
  });
  const body: unknown = await response.json();
  if (!response.ok || !body || typeof body !== "object" ||
      !("result" in body) || body.result !== true) {
    throw new Error("Hardhat automining must be enabled");
  }
  const [latest, pending] = await Promise.all([
    publicClient.getTransactionCount({ address: LOCAL_ADMIN, blockTag: "latest" }),
    publicClient.getTransactionCount({ address: LOCAL_ADMIN, blockTag: "pending" }),
  ]);
  if (latest !== pending) {
    throw new Error("Administrator has an unresolved pending transaction");
  }
}
