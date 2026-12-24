import { getOperationalGasPrice, estimateOperationalGas } from "./gasPricing.js";
import { sendSignedTransaction, assertBroadcastNonce } from "./broadcast.js";
import { createWalletClient, http } from "viem";
import type { Address, Chain, Hex, TransactionSerializedLegacy } from "viem";
import { publicClient, assertMiningMode } from "./client.js";
import { CHAIN_ID, network, assertWorkerEnvironment, requireBroadcast, signerAccount } from "./network.js";

export const LOCAL_ADMIN = network.accounts.admin; // compatibility name, selected administrator
const wallet = createWalletClient({
  chain: network.chain as Chain,
  transport: http(network.rpc, { timeout: network.testnet ? 15000 : 5000, retryCount: 0 }),
});
export async function assertAdministratorReady() {
  assertWorkerEnvironment();
  requireBroadcast();
  await assertMiningMode();
  if (network.testnet) signerAccount("admin", process.env.PT_ADMIN_PRIVATE_KEY, "PT_ADMIN_PRIVATE_KEY");
  else {
    const accounts = await wallet.getAddresses();
    if (!accounts.some(a => a.toLowerCase() === LOCAL_ADMIN.toLowerCase())) throw new Error("Expected local administrator account unavailable");
  }
  if (network.testnet) return assertBroadcastNonce(LOCAL_ADMIN);
  const [latest, pending] = await Promise.all([
    publicClient.getTransactionCount({ address: LOCAL_ADMIN, blockTag: "latest" }),
    publicClient.getTransactionCount({ address: LOCAL_ADMIN, blockTag: "pending" }),
  ]);
  if (latest !== pending) throw new Error("Administrator has an unresolved pending transaction");
  return latest;
}
export async function assertLocalSignerReady() {
  if (process.env.ROLE_SYNC_ENABLED !== "true") throw new Error("Role synchronization is not enabled");
  await assertAdministratorReady();
}
// Only callers that verify the deployment and simulate a fixed role grant/revoke
// may invoke this operation. Testnet never calls eth_sendTransaction.
export async function submitAdministratorCall(to: Address, data: Hex, expectedNonce?: number) {
  const nonce = await assertAdministratorReady();
  if (expectedNonce !== undefined && expectedNonce !== nonce) throw new Error("Administrator nonce changed");
  if (!network.testnet) return wallet.sendTransaction({ account: LOCAL_ADMIN, to, data, value: 0n, nonce });
  const account = signerAccount("admin", process.env.PT_ADMIN_PRIVATE_KEY, "PT_ADMIN_PRIVATE_KEY");
  const [estimate, gasPrice, balance] = await Promise.all([
    estimateOperationalGas({ account: account.address, to, data, value: 0n }),
    getOperationalGasPrice(), publicClient.getBalance({ address: account.address }),
  ]);
  const gas = (estimate * 120n + 99n) / 100n;
  // Fixed small per-transaction test ETH ceiling; no unbounded fee authorization.
  if (gas <= 0n || gas > 3_000_000n || gasPrice <= 0n || gas * gasPrice > 20_000_000_000_000_000n || balance < gas * gasPrice)
    throw new Error("Administrator testnet gas exceeds safety budget");
  const raw = await account.signTransaction({ type: "legacy", chainId: CHAIN_ID, nonce, to, data, value: 0n, gas, gasPrice });
  return sendSignedTransaction({ serializedTransaction: raw as TransactionSerializedLegacy });
}
