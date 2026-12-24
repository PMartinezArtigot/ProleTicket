import { network } from "./network.js";

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

import { z } from "zod";

import {
  getAddress,
  keccak256,
  stringToHex,
  parseAbi,
  parseEventLogs,
} from "viem";

import type {
  Address,
  Hex,
} from "viem";

import {
  publicClient,
  CHAIN_ID,
  LOCAL_RPC_URL,
  verifyBlockchainConnection,
} from "./client.js";

// ------------------------------------------------------------
// Supported deployment variants
// ------------------------------------------------------------

export const VARIANTS = [
  "ERC721",
  "ERC1155",
] as const;

export type Variant =
  (typeof VARIANTS)[number];

export const ORGANIZER_ROLE = keccak256(
  stringToHex("ORGANIZER_ROLE"),
);

// ------------------------------------------------------------
// Manifest validation schemas
// ------------------------------------------------------------

const addressSchema = z.string()
  .regex(/^0x[0-9a-fA-F]{40}$/)
  .transform(
    (value): Address =>
      getAddress(value.toLowerCase()),
  );

const hashSchema = z.string()
  .regex(/^0x[0-9a-fA-F]{64}$/)
  .transform(
    (value): Hex =>
      value.toLowerCase() as Hex,
  );

const integerStringSchema = z.string()
  .regex(/^(0|[1-9][0-9]*)$/);

const deploymentSchema = z.object({
  variant: z.enum(VARIANTS),

  address: addressSchema,
  administrator: addressSchema,
  organizer: addressSchema,

  organizerRole: hashSchema,

  deploymentTransactionHash: hashSchema,
  deploymentBlockNumber: integerStringSchema,
  deploymentBlockHash: hashSchema,

  roleGrantTransactionHash: hashSchema,

  deploymentGasUsed: integerStringSchema,
  roleGrantGasUsed: integerStringSchema,

  runtimeBytecodeHash: hashSchema,
});

const manifestSchema = z.object({
  schemaVersion: z.literal(1),

  status: z.literal("READY"),

  network: z.literal(network.manifestNetwork),

  chainId: z.literal(CHAIN_ID),

  rpcUrl: z.literal(network.manifestRPC),

  genesisBlockHash: hashSchema,

  generatedAt: z.string(),

  contractName: z.literal("EventManager"),

  creationBytecodeHash: hashSchema,

  abi: z.array(z.unknown()).min(1),

  deployments: z.array(deploymentSchema)
    .length(2),
});

export type DeploymentRecord =
  z.infer<typeof deploymentSchema>;

export type DeploymentManifest =
  z.infer<typeof manifestSchema>;

export interface VerifiedDeployments {
  manifest: DeploymentManifest;
  blockNumber: bigint;
  blockHash: Hex;
}

// ------------------------------------------------------------
// Minimal ABI for historical authorization evidence
// ------------------------------------------------------------

const roleGrantedAbi = parseAbi([
  "event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)",
]);

// ------------------------------------------------------------
// Manifest path
// ------------------------------------------------------------

function getManifestPath(): string {
  const configuredPath =
    process.env.EVENT_MANAGER_MANIFEST_PATH;

  if (configuredPath) {
    return resolve(configuredPath);
  }

  return fileURLToPath(
    new URL(
      `../../../../deployments/${network.mode}/event-managers.json`,
      import.meta.url,
    ),
  );
}

// ------------------------------------------------------------
// Validation helpers
// ------------------------------------------------------------

function ensure(
  condition: unknown,
  message: string,
): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

function sameHex(
  first: string | null | undefined,
  second: string,
): boolean {
  return (
    typeof first === "string" &&
    first.toLowerCase() === second.toLowerCase()
  );
}

// ------------------------------------------------------------
// Load and validate the manifest structure
// ------------------------------------------------------------

export async function loadDeploymentManifest():
  Promise<DeploymentManifest> {

  const content = await readFile(
    getManifestPath(),
    "utf8",
  );

  const manifest = manifestSchema.parse(
    JSON.parse(content),
  );

  const variants = new Set(
    manifest.deployments.map(
      (deployment) => deployment.variant,
    ),
  );

  ensure(
    VARIANTS.every(
      (variant) => variants.has(variant),
    ),
    "Missing EventManager deployment variant",
  );

  const addresses = new Set(
    manifest.deployments.map(
      (deployment) =>
        deployment.address.toLowerCase(),
    ),
  );

  ensure(
    addresses.size === 2,
    "EventManager addresses must be different",
  );

  const runtimeHashes = new Set(
    manifest.deployments.map(
      (deployment) =>
        deployment.runtimeBytecodeHash,
    ),
  );

  ensure(
    runtimeHashes.size === 1,
    "EventManager runtime bytecode mismatch",
  );

  for (const deployment of manifest.deployments) {
    if (network.testnet) ensure(sameHex(deployment.administrator, network.accounts.admin), "Unexpected testnet administrator");
    ensure(
      sameHex(
        deployment.organizerRole,
        ORGANIZER_ROLE,
      ),
      "Unexpected organizer role identifier",
    );
  }

  return manifest;
}

// ------------------------------------------------------------
// Retrieve one deployment by its token variant
// ------------------------------------------------------------

export function getDeployment(
  manifest: DeploymentManifest,
  variant: Variant,
): DeploymentRecord {
  const deployment = manifest.deployments.find(
    (record) => record.variant === variant,
  );

  if (!deployment) {
    throw new Error(
      `Deployment not found: ${variant}`,
    );
  }

  return deployment;
}

// ------------------------------------------------------------
// Verify one contract deployment
// ------------------------------------------------------------

async function verifyDeployment(
  deployment: DeploymentRecord,
  blockNumber: bigint,
) {
  const label = deployment.variant;

  // Retrieve deployment evidence and runtime code.
  const [receipt, runtimeCode, grantReceipt] =
    await Promise.all([
      publicClient.getTransactionReceipt({
        hash: deployment.deploymentTransactionHash,
      }),

      publicClient.getCode({
        address: deployment.address,
        blockNumber,
      }),

      publicClient.getTransactionReceipt({
        hash: deployment.roleGrantTransactionHash,
      }),
    ]);

  ensure(
    receipt.status === "success",
    `${label}: deployment transaction failed`,
  );

  ensure(
    sameHex(
      receipt.contractAddress,
      deployment.address,
    ),
    `${label}: deployed address mismatch`,
  );

  ensure(
    sameHex(
      receipt.from,
      deployment.administrator,
    ),
    `${label}: unexpected deployment sender`,
  );

  ensure(
    receipt.blockNumber ===
      BigInt(deployment.deploymentBlockNumber),
    `${label}: deployment block number mismatch`,
  );

  ensure(
    sameHex(
      receipt.blockHash,
      deployment.deploymentBlockHash,
    ),
    `${label}: deployment block hash mismatch`,
  );

  ensure(
    receipt.blockNumber <= blockNumber,
    `${label}: deployment is outside verified block`,
  );

  // Verify runtime bytecode.
  ensure(
    runtimeCode && runtimeCode !== "0x",
    `${label}: contract bytecode missing`,
  );

  ensure(
    sameHex(
      keccak256(runtimeCode),
      deployment.runtimeBytecodeHash,
    ),
    `${label}: runtime bytecode integrity check failed`,
  );

  // Verify the original organizer grant transaction.
  ensure(
    grantReceipt.status === "success",
    `${label}: organizer grant transaction failed`,
  );

  ensure(
    sameHex(grantReceipt.to, deployment.address),
    `${label}: organizer grant target mismatch`,
  );

  ensure(
    sameHex(
      grantReceipt.from,
      deployment.administrator,
    ),
    `${label}: organizer grant sender mismatch`,
  );

  ensure(
    grantReceipt.blockNumber >= receipt.blockNumber &&
      grantReceipt.blockNumber <= blockNumber,
    `${label}: unexpected organizer grant block`,
  );

  const roleLogs = parseEventLogs({
    abi: roleGrantedAbi,
    logs: grantReceipt.logs,
    eventName: "RoleGranted",
  });

  const matchingGrant = roleLogs.some(
    (log) =>
      sameHex(log.address, deployment.address) &&
      sameHex(log.args.role, ORGANIZER_ROLE) &&
      sameHex(
        log.args.account,
        deployment.organizer,
      ) &&
      sameHex(
        log.args.sender,
        deployment.administrator,
      ),
  );

  ensure(
    matchingGrant,
    `${label}: organizer grant evidence missing`,
  );

  // Verify that both receipts belong to the
  // currently recognized blockchain history.
  const [deploymentBlock, grantBlock] =
    await Promise.all([
      publicClient.getBlock({
        blockNumber: receipt.blockNumber,
      }),

      publicClient.getBlock({
        blockNumber: grantReceipt.blockNumber,
      }),
    ]);

  ensure(
    sameHex(
      deploymentBlock.hash,
      receipt.blockHash,
    ),
    `${label}: deployment block no longer canonical`,
  );

  ensure(
    sameHex(
      grantBlock.hash,
      grantReceipt.blockHash,
    ),
    `${label}: organizer grant block no longer canonical`,
  );
}

// ------------------------------------------------------------
// Detect blockchain changes during verification
// ------------------------------------------------------------

export async function assertSnapshot(
  verified: VerifiedDeployments,
): Promise<void> {
  const block = await publicClient.getBlock({
    blockNumber: verified.blockNumber,
  });

  ensure(
    sameHex(block.hash, verified.blockHash),
    "Blockchain changed during verification",
  );
}

// ------------------------------------------------------------
// Validate both deployments against the running node
// ------------------------------------------------------------

export async function verifyDeployments():
  Promise<VerifiedDeployments> {

  const manifest =
    await loadDeploymentManifest();

  await verifyBlockchainConnection();

  const [genesis, latest] = await Promise.all([
    publicClient.getBlock({
      blockNumber: 0n,
    }),

    publicClient.getBlock({
      blockTag: "latest",
    }),
  ]);

  ensure(
    sameHex(
      genesis.hash,
      manifest.genesisBlockHash,
    ),
    "Stale deployment manifest: genesis mismatch",
  );

  ensure(
    latest.number !== null && latest.hash !== null,
    "Unable to identify latest blockchain block",
  );

  await Promise.all(
    manifest.deployments.map(
      (deployment) =>
        verifyDeployment(
          deployment,
          latest.number,
        ),
    ),
  );

  const verified: VerifiedDeployments = {
    manifest,
    blockNumber: latest.number,
    blockHash: latest.hash,
  };

  await assertSnapshot(verified);

  return verified;
}
