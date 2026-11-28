
import "dotenv/config";

import {
  createPublicClient,
  http,
} from "viem";

import { hardhat } from "viem/chains";

export const LOCAL_CHAIN_ID = 31337;

export const LOCAL_RPC_URL =
  "http://127.0.0.1:8545";

// This implementation is deliberately restricted
// to the standalone local Hardhat blockchain.
export const publicClient = createPublicClient({
  chain: hardhat,

  transport: http(LOCAL_RPC_URL, {
    timeout: 5000,
    retryCount: 0,
  }),

  cacheTime: 0,
});

// Verify the actual network returned by the RPC node.
export async function verifyBlockchainConnection() {
  const configuredUrl =
    process.env.LOCAL_RPC_URL ?? LOCAL_RPC_URL;

  if (configuredUrl !== LOCAL_RPC_URL) {
    throw new Error(
      "Unsupported local blockchain RPC configuration",
    );
  }

  const chainId =
    await publicClient.getChainId();

  if (chainId !== LOCAL_CHAIN_ID) {
    throw new Error(
      `Unexpected blockchain chain ID: ${chainId}`,
    );
  }

  return chainId;
}
