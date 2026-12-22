import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import hre from "hardhat";
import { keccak256 } from "viem";

// Pin the Hardhat build and endpoint. The API process holds the PostgreSQL administrator
// lock and validates both ticket registry rows before sending any creation transaction.
const { networkName, viem } = await hre.network.create();
assert.equal(networkName, "localhost", "Use --network localhost");
const client = await viem.getPublicClient();
assert.equal(await client.getChainId(), 31337);
const genesis = await client.getBlock({ blockNumber: 0n });
assert(genesis.hash, "No local genesis");
const artifact = await hre.artifacts.readArtifact("AdmissionController");
assert(artifact.bytecode.length > 2, "Build the controller first");
execFileSync(
  process.execPath,
  [
    "--import",
    "tsx",
    "src/blockchain/syncAdmissionDeployments.ts",
    "--deploy",
    keccak256(artifact.bytecode),
    genesis.hash,
  ],
  { cwd: fileURLToPath(new URL("../../../apps/api/", import.meta.url)), stdio: "inherit" },
);
