
import assert from "node:assert/strict";

import {
  mkdir,
  writeFile,
  rename,
} from "node:fs/promises";

import { fileURLToPath } from "node:url";
import { dirname } from "node:path";

import hre from "hardhat";

import {
  getAddress,
  keccak256,
} from "viem";

import type {
  Address,
  Hex,
} from "viem";

// ------------------------------------------------------------
// Local deployment configuration
// ------------------------------------------------------------

const EXPECTED_CHAIN_ID = 31337;

const EXPECTED_ADMINISTRATOR = getAddress(
  "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266",
);

const EXPECTED_ORGANIZER = getAddress(
  "0x70997970c51812dc3a010c7d01b50e0d17dc79c8",
);

const VARIANTS = [
  "ERC721",
  "ERC1155",
] as const;

type Variant = (typeof VARIANTS)[number];

interface DeploymentRecord {
  variant: Variant;
  address: Address;
  administrator: Address;
  organizer: Address;
  organizerRole: Hex;
  deploymentTransactionHash: Hex;
  deploymentBlockNumber: string;
  deploymentBlockHash: Hex;
  roleGrantTransactionHash: Hex;
  deploymentGasUsed: string;
  roleGrantGasUsed: string;
  runtimeBytecodeHash: Hex;
}

// ------------------------------------------------------------
// Deployment procedure
// ------------------------------------------------------------

async function main() {
  const {
    viem,
    networkName,
  } = await hre.network.create();

  // Prevent deployment to an unintended network.
  assert.equal(
    networkName,
    "localhost",
    "Deployment requires --network localhost",
  );

  const publicClient =
    await viem.getPublicClient();

  const chainId =
    await publicClient.getChainId();

  assert.equal(
    chainId,
    EXPECTED_CHAIN_ID,
    "Unexpected blockchain network",
  );

  const [admin, organizer] =
    await viem.getWalletClients();

  if (!admin || !organizer) {
    throw new Error(
      "Required Hardhat accounts unavailable",
    );
  }

  const administratorAddress = getAddress(
    admin.account.address,
  );

  const organizerAddress = getAddress(
    organizer.account.address,
  );

  // Verify that the expected local accounts are used.
  assert.equal(
    administratorAddress,
    EXPECTED_ADMINISTRATOR,
    "Unexpected administrator account",
  );

  assert.equal(
    organizerAddress,
    EXPECTED_ORGANIZER,
    "Unexpected organizer account",
  );

  console.log("Network:", networkName);
  console.log("Chain ID:", chainId);
  console.log("Administrator:", administratorAddress);
  console.log("Organizer:", organizerAddress);

  // Retrieve the compiled Solidity artifact.
  const artifact =
    await hre.artifacts.readArtifact("EventManager");

  assert.ok(
    artifact.bytecode.length > 2,
    "Missing contract bytecode",
  );

  // Resolve the repository-level deployment file.
  const outputPath = fileURLToPath(
    new URL(
      "../../../deployments/local/event-managers.json",
      import.meta.url,
    ),
  );

  await mkdir(
    dirname(outputPath),
    { recursive: true },
  );

  // Store the initial blockchain fingerprint.
  const genesis = await publicClient.getBlock({
    blockNumber: 0n,
  });

  // Prevent accidental duplicate deployments.
  // If the file exists, this operation will fail.
  await writeFile(
    outputPath,
    JSON.stringify({
      status: "DEPLOYING",
      chainId,
      genesisBlockHash: genesis.hash,
      startedAt: new Date().toISOString(),
    }, null, 2),
    { flag: "wx" },
  );

  const deployments: DeploymentRecord[] = [];

  // ----------------------------------------------------------
  // Deploy one independent instance for each token variant.
  // ----------------------------------------------------------

  for (const variant of VARIANTS) {
    console.log(`\nDeploying ${variant} EventManager...`);

    const deploymentHash =
      await admin.deployContract({
        abi: artifact.abi,
        bytecode: artifact.bytecode as Hex,
        args: [administratorAddress],
        account: admin.account,
        chain: admin.chain,
      });

    console.log(
      "Deployment transaction:",
      deploymentHash,
    );

    const deploymentReceipt =
      await publicClient.waitForTransactionReceipt({
        hash: deploymentHash,
        confirmations: 1,
      });

    assert.equal(
      deploymentReceipt.status,
      "success",
      `${variant} deployment failed`,
    );

    const contractAddress =
      deploymentReceipt.contractAddress;

    if (!contractAddress) {
      throw new Error(
        "Deployment receipt has no contract address",
      );
    }

    const address = getAddress(contractAddress);

    console.log("Contract address:", address);

    // Retrieve a typed contract instance.
    const manager = await viem.getContractAt(
      "EventManager",
      address,
      {
        client: { wallet: admin },
      },
    );

    // Verify the administrator.
    const adminRole =
      await manager.read.DEFAULT_ADMIN_ROLE();

    assert.equal(
      await manager.read.hasRole([
        adminRole,
        administratorAddress,
      ]),
      true,
      "Administrator role verification failed",
    );

    // Grant organizer permissions.
    const organizerRole =
      await manager.read.ORGANIZER_ROLE();

    const roleGrantHash =
      await manager.write.grantRole(
        [
          organizerRole,
          organizerAddress,
        ],
        {
          account: admin.account,
        },
      );

    const roleGrantReceipt =
      await publicClient.waitForTransactionReceipt({
        hash: roleGrantHash,
        confirmations: 1,
      });

    assert.equal(
      roleGrantReceipt.status,
      "success",
      "Organizer role assignment failed",
    );

    // Independently verify the assigned permission.
    assert.equal(
      await manager.read.hasRole([
        organizerRole,
        organizerAddress,
      ]),
      true,
      "Organizer role verification failed",
    );

    assert.equal(
      await manager.read.eventCount(),
      0n,
      "Unexpected initial event count",
    );

    // Verify that runtime bytecode exists.
    const runtimeCode =
      await publicClient.getCode({
        address,
      });

    if (!runtimeCode || runtimeCode === "0x") {
      throw new Error(
        "No runtime bytecode at deployed address",
      );
    }

    const record: DeploymentRecord = {
      variant,
      address,
      administrator: administratorAddress,
      organizer: organizerAddress,
      organizerRole,

      deploymentTransactionHash: deploymentHash,

      deploymentBlockNumber:
        deploymentReceipt.blockNumber.toString(),

      deploymentBlockHash:
        deploymentReceipt.blockHash,

      roleGrantTransactionHash: roleGrantHash,

      deploymentGasUsed:
        deploymentReceipt.gasUsed.toString(),

      roleGrantGasUsed:
        roleGrantReceipt.gasUsed.toString(),

      runtimeBytecodeHash:
        keccak256(runtimeCode),
    };

    deployments.push(record);

    console.log("Organizer authorization: VERIFIED");
    console.log("Initial event count: 0");

    console.log(
      "Deployment gas:",
      record.deploymentGasUsed,
    );

    // Preserve completed deployment records
    // even if a subsequent operation fails.
    await writeFile(
      outputPath,
      JSON.stringify({
        status: "DEPLOYING",
        chainId,
        genesisBlockHash: genesis.hash,
        deployments,
      }, null, 2),
    );
  }

  // Verify that the variants are separate deployments.
  assert.equal(deployments.length, 2);

  assert.notEqual(
    deployments[0].address,
    deployments[1].address,
    "Contract addresses must be different",
  );

  assert.equal(
    deployments[0].runtimeBytecodeHash,
    deployments[1].runtimeBytecodeHash,
    "Unexpected runtime bytecode difference",
  );

  // ----------------------------------------------------------
  // Export the complete deployment manifest.
  // ----------------------------------------------------------

  const manifest = {
    schemaVersion: 1,
    status: "READY",
    network: networkName,
    chainId,
    rpcUrl: "http://127.0.0.1:8545",
    genesisBlockHash: genesis.hash,
    generatedAt: new Date().toISOString(),

    contractName: artifact.contractName,

    creationBytecodeHash:
      keccak256(artifact.bytecode as Hex),

    abi: artifact.abi,

    deployments,
  };

  const temporaryPath = `${outputPath}.tmp`;

  await writeFile(
    temporaryPath,
    JSON.stringify(manifest, null, 2),
  );

  await rename(
    temporaryPath,
    outputPath,
  );

  console.log("\nDeployment completed successfully.");

  console.table(
    deployments.map((deployment) => ({
      variant: deployment.variant,
      address: deployment.address,
      deploymentGas: deployment.deploymentGasUsed,
      organizerAuthorized: true,
    })),
  );

  console.log("\nDeployment manifest:");
  console.log(outputPath);
}

await main().catch((error: unknown) => {
  console.error("\nDeployment failed:");
  console.error(error);

  process.exitCode = 1;
});
