
import {
  getAddress,
  parseAbi,
} from "viem";

import type { Address } from "viem";

import {
  publicClient,
  LOCAL_CHAIN_ID,
} from "./client.js";

import {
  VARIANTS,
  ORGANIZER_ROLE,
  getDeployment,
  verifyDeployments,
  assertSnapshot,
} from "./deployments.js";

import type {
  Variant,
} from "./deployments.js";

// ------------------------------------------------------------
// Read-only EventManager ABI
// ------------------------------------------------------------

const simpleReadAbi = parseAbi([
  "function ORGANIZER_ROLE() view returns (bytes32)",

  "function DEFAULT_ADMIN_ROLE() view returns (bytes32)",

  "function hasRole(bytes32 role, address account) view returns (bool)",

  "function eventCount() view returns (uint256)",

  "function eventExists(uint256 eventId) view returns (bool)",

  "function isPrimarySaleOpen(uint256 eventId) view returns (bool)",

  "function isResaleOpen(uint256 eventId) view returns (bool)",

  "function isAdmissionOpen(uint256 eventId) view returns (bool)",

  "function isEventCancelled(uint256 eventId) view returns (bool)",

  "function hasScannerPermission(uint256 eventId, address scanner) view returns (bool)",

  "function isScannerAuthorized(uint256 eventId, address scanner) view returns (bool)",
]);

// Explicit representation of the EventConfig struct.
const configComponents = [
  { name: "maxSupply", type: "uint256" },

  { name: "faceValueMinor", type: "uint256" },

  { name: "maxResalePriceMinor", type: "uint256" },

  { name: "saleStartsAt", type: "uint256" },

  { name: "saleEndsAt", type: "uint256" },

  { name: "resaleEndsAt", type: "uint256" },

  { name: "admissionStartsAt", type: "uint256" },

  { name: "admissionEndsAt", type: "uint256" },
] as const;

// Explicit representation of the getPolicy return value.
export const eventManagerAbi = [
  ...simpleReadAbi,

  {
    type: "function",
    name: "getPolicy",
    stateMutability: "view",

    inputs: [
      {
        name: "eventId",
        type: "uint256",
      },
    ],

    outputs: [
      {
        name: "",
        type: "tuple",

        components: [
          {
            name: "organizer",
            type: "address",
          },

          {
            name: "status",
            type: "uint8",
          },

          {
            name: "config",
            type: "tuple",
            components: configComponents,
          },
        ],
      },
    ],
  },
] as const;

// ------------------------------------------------------------
// Event lifecycle
// ------------------------------------------------------------

const EVENT_STATUSES = [
  "DRAFT",
  "PUBLISHED",
  "CANCELLED",
  "COMPLETED",
] as const;

function getEventStatus(status: number) {
  const value = EVENT_STATUSES[status];

  if (!value) {
    throw new Error(
      `Unknown event status: ${status}`,
    );
  }

  return value;
}

// ------------------------------------------------------------
// Blockchain readiness
// ------------------------------------------------------------

export async function getBlockchainHealth() {
  const verified =
    await verifyDeployments();

  const { manifest, blockNumber } =
    verified;

  const deployments = await Promise.all(
    VARIANTS.map(async (variant) => {
      const deployment =
        getDeployment(manifest, variant);

      const options = {
        address: deployment.address,
        abi: eventManagerAbi,
        blockNumber,
      } as const;

      const [
        eventCount,
        organizerRole,
        adminRole,
      ] = await Promise.all([
        publicClient.readContract({
          ...options,
          functionName: "eventCount",
        }),

        publicClient.readContract({
          ...options,
          functionName: "ORGANIZER_ROLE",
        }),

        publicClient.readContract({
          ...options,
          functionName: "DEFAULT_ADMIN_ROLE",
        }),
      ]);

      if (organizerRole !== ORGANIZER_ROLE) {
        throw new Error(
          `Unexpected ${variant} organizer role`,
        );
      }

      const [
        administratorAuthorized,
        organizerAuthorized,
      ] = await Promise.all([
        publicClient.readContract({
          ...options,

          functionName: "hasRole",

          args: [
            adminRole,
            deployment.administrator,
          ],
        }),

        publicClient.readContract({
          ...options,

          functionName: "hasRole",

          args: [
            organizerRole,
            deployment.organizer,
          ],
        }),
      ]);

      return {
        variant,

        address: deployment.address,

        eventCount: eventCount.toString(),

        administrator: deployment.administrator,

        administratorAuthorized,

        organizer: deployment.organizer,

        organizerAuthorized,

        deploymentVerified: true,
      };
    }),
  );

  await assertSnapshot(verified);

  return {
    status: "READY",

    network: manifest.network,

    chainId: manifest.chainId,

    blockNumber: blockNumber.toString(),

    blockHash: verified.blockHash,

    genesisBlockHash:
      manifest.genesisBlockHash,

    deployments,
  };
}

// ------------------------------------------------------------
// Current on-chain organizer authorization
// ------------------------------------------------------------

export async function getOrganizerAuthorization(
  address: Address,
) {
  const wallet = getAddress(address);

  const verified =
    await verifyDeployments();

  const permissions = await Promise.all(
    VARIANTS.map(async (variant) => {
      const deployment = getDeployment(
        verified.manifest,
        variant,
      );

      const authorized =
        await publicClient.readContract({
          address: deployment.address,

          abi: eventManagerAbi,

          functionName: "hasRole",

          args: [
            ORGANIZER_ROLE,
            wallet,
          ],

          blockNumber: verified.blockNumber,
        });

      return {
        variant,

        contractAddress: deployment.address,

        authorized,
      };
    }),
  );

  await assertSnapshot(verified);

  return {
    address: wallet,

    chainId: LOCAL_CHAIN_ID,

    blockNumber:
      verified.blockNumber.toString(),

    permissions,
  };
}

// ------------------------------------------------------------
// Retrieve an event and its current eligibility
// ------------------------------------------------------------

export async function readEventPolicy(
  variant: Variant,
  eventId: bigint,
) {
  if (
    eventId <= 0n ||
    eventId >= (1n << 256n)
  ) {
    throw new Error("Invalid event identifier");
  }

  const verified =
    await verifyDeployments();

  const deployment = getDeployment(
    verified.manifest,
    variant,
  );

  const options = {
    address: deployment.address,

    abi: eventManagerAbi,

    args: [eventId] as const,

    blockNumber: verified.blockNumber,
  } as const;

  const exists =
    await publicClient.readContract({
      ...options,
      functionName: "eventExists",
    });

  if (!exists) {
    await assertSnapshot(verified);

    return null;
  }

  const [
    policy,
    primarySaleOpen,
    resaleOpen,
    admissionOpen,
  ] = await Promise.all([
    publicClient.readContract({
      ...options,
      functionName: "getPolicy",
    }),

    publicClient.readContract({
      ...options,
      functionName: "isPrimarySaleOpen",
    }),

    publicClient.readContract({
      ...options,
      functionName: "isResaleOpen",
    }),

    publicClient.readContract({
      ...options,
      functionName: "isAdmissionOpen",
    }),
  ]);

  await assertSnapshot(verified);

  // Convert Solidity uint256 values to strings
  // for safe JSON serialization.
  return {
    variant,

    chainId: LOCAL_CHAIN_ID,

    contractAddress: deployment.address,

    eventId: eventId.toString(),

    organizer: policy.organizer,

    status: getEventStatus(policy.status),

    config: {
      maxSupply:
        policy.config.maxSupply.toString(),

      faceValueMinor:
        policy.config.faceValueMinor.toString(),

      maxResalePriceMinor:
        policy.config.maxResalePriceMinor.toString(),

      saleStartsAt:
        policy.config.saleStartsAt.toString(),

      saleEndsAt:
        policy.config.saleEndsAt.toString(),

      resaleEndsAt:
        policy.config.resaleEndsAt.toString(),

      admissionStartsAt:
        policy.config.admissionStartsAt.toString(),

      admissionEndsAt:
        policy.config.admissionEndsAt.toString(),
    },

    eligibility: {
      primarySaleOpen,
      resaleOpen,
      admissionOpen,
    },

    blockNumber:
      verified.blockNumber.toString(),
  };
}
