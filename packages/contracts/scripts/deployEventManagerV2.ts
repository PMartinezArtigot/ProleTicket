import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import hre from "hardhat";
import {
  createPublicClient, createWalletClient, http, getAddress,
  keccak256, stringToHex, zeroHash, parseAbi,
} from "viem";
import type { Address, Hex, Abi } from "viem";
import { hardhat } from "viem/chains";

// Deliberately fixed to the local development node.
const RPC_URL = "http://127.0.0.1:8545";
const CHAIN_ID = 31337;
const ADMIN = getAddress("0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266");
const ORGANIZER_ROLE = keccak256(stringToHex("ORGANIZER_ROLE"));
const VARIANTS = ["ERC721", "ERC1155"] as const;
const publicClient = createPublicClient({
  chain: hardhat, transport: http(RPC_URL, { timeout: 5000, retryCount: 0 }), cacheTime: 0,
});
const wallet = createWalletClient({
  account: ADMIN, chain: hardhat, transport: http(RPC_URL, { timeout: 5000, retryCount: 0 }),
});
const abi = parseAbi([
  "function DEFAULT_ADMIN_ROLE() view returns (bytes32)",
  "function ORGANIZER_ROLE() view returns (bytes32)",
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function eventCount() view returns (uint256)",
  "function nextEventId() view returns (uint256)",
  "function MAX_SEAT_BATCH() view returns (uint256)",
  "function ALL_BENEFITS() view returns (uint256)",
]);
const manifestPath = fileURLToPath(new URL("../../../deployments/local/event-managers-v2.json", import.meta.url));
const v1Path = fileURLToPath(new URL("../../../deployments/local/event-managers.json", import.meta.url));
const same = (a: string | null | undefined, b: string) => a?.toLowerCase() === b.toLowerCase();

interface RecordV2 {
  variant: typeof VARIANTS[number];
  address: Address;
  administrator: Address;
  organizerRole: Hex;
  deploymentTransactionHash: Hex;
  deploymentBlockNumber: string;
  deploymentBlockHash: Hex;
  deploymentGasUsed: string;
  runtimeBytecodeHash: Hex;
}

async function main() {
  const { networkName } = await hre.network.create();
  assert.equal(networkName, "localhost", "Use --network localhost");
  assert.equal(await publicClient.getChainId(), CHAIN_ID, "Wrong chain ID");
  const accounts = await wallet.getAddresses();
  assert(accounts.some(a => same(a, ADMIN)), "Local administrator is not unlocked");
  const genesis = await publicClient.getBlock({ blockNumber: 0n });
  assert(genesis.hash, "Missing genesis hash");

  // Guard against accidentally deploying on a freshly reset node while v1 is stale.
  const v1 = JSON.parse(await readFile(v1Path, "utf8"));
  assert.equal(v1.status, "READY");
  assert.equal(v1.chainId, CHAIN_ID);
  assert(same(v1.genesisBlockHash, genesis.hash), "v1 genesis mismatch");
  assert(Array.isArray(v1.deployments) && v1.deployments.length === 2, "Expected two v1 deployments");
  const oldAddresses = new Set<string>();
  for (const variant of VARIANTS) {
    const matches = v1.deployments.filter((d: { variant: string }) => d.variant === variant);
    assert.equal(matches.length, 1, `Missing/duplicate v1 ${variant}`);
    const d = matches[0];
    const address = getAddress(d.address);
    assert(!oldAddresses.has(address.toLowerCase()), "Duplicate v1 address");
    oldAddresses.add(address.toLowerCase());
    const receipt = await publicClient.getTransactionReceipt({ hash: d.deploymentTransactionHash });
    assert.equal(receipt.status, "success");
    assert(same(receipt.contractAddress, address), "v1 receipt address mismatch");
    assert.equal(receipt.blockNumber.toString(), d.deploymentBlockNumber);
    assert(same(receipt.blockHash, d.deploymentBlockHash), "v1 receipt block mismatch");
    const block = await publicClient.getBlock({ blockNumber: receipt.blockNumber });
    assert(same(block.hash, receipt.blockHash), "v1 receipt not canonical");
    const code = await publicClient.getCode({ address });
    assert(code && code !== "0x" && same(keccak256(code), d.runtimeBytecodeHash), "v1 bytecode mismatch");
  }
  const artifact = await hre.artifacts.readArtifact("EventManagerV2");
  const bytecode = artifact.bytecode as Hex;
  assert(/^0x[0-9a-fA-F]+$/.test(bytecode), "Invalid or unlinked deployment bytecode");
  const artifactAbi = artifact.abi as Abi;
  const deploymentId = randomUUID();
  const deployments: RecordV2[] = [];
  const manifest = {
    schemaVersion: 2, contractVersion: 2, deploymentId,
    status: "DEPLOYING" as "DEPLOYING" | "READY",
    network: "localhost", chainId: CHAIN_ID, rpcUrl: RPC_URL,
    genesisBlockHash: genesis.hash, startedAt: new Date().toISOString(),
    generatedAt: null as string | null,
    contractName: "EventManagerV2",
    creationBytecodeHash: keccak256(bytecode), abi: artifactAbi,
    organizerBootstrap: "NONE",
    deployments,
    inFlight: null as null | { variant: typeof VARIANTS[number]; nonce: number; transactionHash: Hex | null },
  };
  const serialize = () => JSON.stringify(manifest, null, 2) + "\n";
  await mkdir(dirname(manifestPath), { recursive: true });
  // Refuse to replace an existing READY or unfinished deployment.
  await writeFile(manifestPath, serialize(), { flag: "wx" });
  const persist = async () => {
    const tmp = `${manifestPath}.${deploymentId}.tmp`;
    await writeFile(tmp, serialize());
    await rename(tmp, manifestPath);
  };

  for (const variant of VARIANTS) {
    assert.equal(await publicClient.getChainId(), CHAIN_ID);
    assert(same((await publicClient.getBlock({ blockNumber: 0n })).hash, genesis.hash), "Chain changed");
    const latest = await publicClient.getTransactionCount({ address: ADMIN, blockTag: "latest" });
    const pending = await publicClient.getTransactionCount({ address: ADMIN, blockTag: "pending" });
    assert.equal(pending, latest, "Administrator has pending transactions");
    manifest.inFlight = { variant, nonce: latest, transactionHash: null };
    await persist();
    const hash = await wallet.deployContract({ abi: artifactAbi, bytecode, args: [ADMIN], nonce: latest });
    manifest.inFlight.transactionHash = hash;
    await persist();
    console.log(`${variant} deployment submitted: ${hash}`);
    const receipt = await publicClient.waitForTransactionReceipt({ hash, confirmations: 1, timeout: 15000 });
    assert(same(receipt.transactionHash, hash), "Unexpected replacement transaction");
    assert.equal(receipt.status, "success");
    assert(same(receipt.from, ADMIN), "Unexpected deployment sender");
    assert.equal(receipt.to, null);
    assert(receipt.contractAddress, "Missing contract address");
    const address = getAddress(receipt.contractAddress);
    assert(!oldAddresses.has(address.toLowerCase()), "v2 overlaps v1");
    assert(!deployments.some(d => same(d.address, address)), "Duplicate v2 address");
    const block = await publicClient.getBlock({ blockNumber: receipt.blockNumber });
    assert(same(block.hash, receipt.blockHash), "Deployment receipt not canonical");
    const code = await publicClient.getCode({ address, blockNumber: receipt.blockNumber });
    assert(code && code !== "0x", "Missing deployed bytecode");
    const options = { address, abi, blockNumber: receipt.blockNumber } as const;
    const [adminRole, organizerRole, adminAuthorized, adminOrganizer, count, nextId, maxBatch, benefits] = await Promise.all([
      publicClient.readContract({ ...options, functionName: "DEFAULT_ADMIN_ROLE" }),
      publicClient.readContract({ ...options, functionName: "ORGANIZER_ROLE" }),
      publicClient.readContract({ ...options, functionName: "hasRole", args: [zeroHash, ADMIN] }),
      publicClient.readContract({ ...options, functionName: "hasRole", args: [ORGANIZER_ROLE, ADMIN] }),
      publicClient.readContract({ ...options, functionName: "eventCount" }),
      publicClient.readContract({ ...options, functionName: "nextEventId" }),
      publicClient.readContract({ ...options, functionName: "MAX_SEAT_BATCH" }),
      publicClient.readContract({ ...options, functionName: "ALL_BENEFITS" }),
    ]);
    assert.equal(adminRole, zeroHash);
    assert.equal(organizerRole, ORGANIZER_ROLE);
    assert.equal(adminAuthorized, true);
    assert.equal(adminOrganizer, false);
    assert.equal(count, 0n);
    assert.equal(nextId, 1n);
    assert.equal(maxBatch, 100n);
    assert.equal(benefits, 63n);
    deployments.push({ variant, address, administrator: ADMIN, organizerRole,
      deploymentTransactionHash: hash, deploymentBlockNumber: receipt.blockNumber.toString(),
      deploymentBlockHash: receipt.blockHash, deploymentGasUsed: receipt.gasUsed.toString(),
      runtimeBytecodeHash: keccak256(code),
    });
    manifest.inFlight = null;
    await persist();
  }
  assert.equal(deployments.length, 2);
  assert.equal(deployments[0].runtimeBytecodeHash, deployments[1].runtimeBytecodeHash, "Runtime bytecode differs");
  // Check both contracts remain on the same canonical chain before publishing READY.
  assert(same((await publicClient.getBlock({ blockNumber: 0n })).hash, genesis.hash), "Chain changed");
  for (const d of deployments) {
    const block = await publicClient.getBlock({ blockNumber: BigInt(d.deploymentBlockNumber) });
    assert(same(block.hash, d.deploymentBlockHash), "Deployment block changed");
    const code = await publicClient.getCode({ address: d.address });
    assert(code && code !== "0x" && same(keccak256(code), d.runtimeBytecodeHash), "Deployment code changed");
  }
  manifest.status = "READY";
  manifest.generatedAt = new Date().toISOString();
  await persist();
  console.log(`EventManager v2 READY: ${deploymentId}`);
  console.table(deployments.map(({ variant, address, deploymentGasUsed }) => ({ variant, address, deploymentGasUsed })));
  console.log(`Manifest: ${manifestPath}`);
  console.log("No organizer roles granted. Existing v1 manifest unchanged.");
}

main().catch((error: unknown) => {
  console.error("v2 deployment failed:", error);
  console.error("If a v2 manifest exists, inspect it and reconcile any submitted transaction before retrying. Do not delete it blindly.");
  process.exitCode = 1;
});
