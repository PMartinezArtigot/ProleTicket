import { defineConfig } from "hardhat/config";
import local from "./hardhat.config.js";

// Separate artifacts/cache: public testnet compilation must not invalidate local manifests.
export default defineConfig({
  ...local,
  paths: { ...local.paths, artifacts: "./.arbitrum/artifacts", cache: "./.arbitrum/cache" },
  solidity: {
    profiles: {
      default: {
        version: "0.8.34",
        settings: { evmVersion: "cancun", optimizer: { enabled: true, runs: 200 } },
      },
      production: {
        version: "0.8.34",
        settings: { evmVersion: "cancun", optimizer: { enabled: true, runs: 200 } },
      },
      arbitrumSepolia: {
        version: "0.8.34",
        settings: { evmVersion: "cancun", optimizer: { enabled: true, runs: 200 } },
      },
    },
  },
  networks: {
    hardhatMainnet: { type: "edr-simulated", chainType: "l1" },
    arbitrumSepolia: {
      type: "http",
      chainType: "generic",
      chainId: 421614,
      url: "https://sepolia-rollup.arbitrum.io/rpc",
      accounts: [], // The script signs locally with the expressly selected dedicated key.
    },
  },
});
