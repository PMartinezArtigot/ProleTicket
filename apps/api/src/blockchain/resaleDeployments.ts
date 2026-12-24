import { network } from "./network.js";
import { CHAIN_ID } from "./network.js";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import {
  encodeAbiParameters, getAddress, keccak256, parseAbi, toHex, zeroAddress, zeroHash,
} from "viem";
import type { Address, Hex, TransactionReceipt } from "viem";
import { assertConstructorAdminGrant } from "./deploymentEvidence.js";
import { publicClient } from "./client.js";
import { ensure, same } from "./deploymentsV2.js";
import { assertVersionSnapshots } from "./deploymentRegistry.js";
import type { VerifiedTicketRegistry } from "./ticketDeploymentRegistry.js";

export const manifestPath = new URL(`../../../../deployments/${network.mode}/resale-marketplaces.json`, import.meta.url);
const artifactPath = new URL(`../../../../packages/contracts/${network.artifactDir}/contracts/ResaleMarketplace.sol/ResaleMarketplace.json`, import.meta.url);
export const ADMIN = network.accounts.admin;
export const RELAYER = network.accounts.relayer;
export const SETTLER = network.accounts.settler;
export const marketplaceRole = keccak256(toHex("MARKETPLACE_ROLE"));
export const relayerRole = keccak256(toHex("RELAYER_ROLE"));
export const settlerRole = keccak256(toHex("SETTLER_ROLE"));
export const roleAbi = parseAbi([
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function grantRole(bytes32 role, address account)",
  "event RoleGranted(bytes32 indexed role,address indexed account,address indexed sender)",
]);
const readAbi = parseAbi([
  "function ticket() view returns (address)",
  "function manager() view returns (address)",
  "function deploymentKey() view returns (bytes32)",
  "function defaultAdmin() view returns (address)",
  "function RELAYER_ROLE() view returns (bytes32)",
  "function SETTLER_ROLE() view returns (bytes32)",
]);

const addr = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform(x => getAddress(x.toLowerCase()))
  .refine(x => x !== zeroAddress);
const hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform(x => x.toLowerCase() as Hex)
  .refine(x => x !== zeroHash);
const uuid = z.string().uuid().transform(x => x.toLowerCase());
const positive = z.string().regex(/^[1-9][0-9]{0,18}$/).refine(
  x => /^[1-9][0-9]{0,18}$/.test(x) && BigInt(x) <= 9223372036854775807n,
);
const recordSchema = z.object({
  variant: z.enum(["ERC721", "ERC1155"]), address: addr, deploymentKey: hash,
  ticketAddress: addr, ticketDeploymentTransactionHash: hash, managerAddress: addr,
  deploymentTransactionHash: hash, deploymentBlockNumber: positive, deploymentBlockHash: hash,
  deploymentGasUsed: positive, runtimeBytecodeHash: hash,
}).strict();
const schema = z.object({
  schemaVersion: z.literal(1), kind: z.literal("ResaleMarketplaces"), status: z.literal("READY"),
  network: z.literal(network.manifestNetwork), chainId: z.literal(CHAIN_ID), genesisBlockHash: hash,
  deploymentId: uuid, ticketDeploymentId: uuid, administrator: addr, creationBytecodeHash: hash,
  deployments: z.array(recordSchema).length(2), inFlight: z.null(),
}).strict();
export type ResaleManifest = z.infer<typeof schema>;
export type MarketEntry = z.infer<typeof recordSchema>;
export interface VerifiedMarkets { parent: VerifiedTicketRegistry; manifest: ResaleManifest }

export async function creationCode(): Promise<Hex> {
  const artifact = JSON.parse(await readFile(artifactPath, "utf8"));
  ensure(artifact.contractName === "ResaleMarketplace" && typeof artifact.bytecode === "string" &&
    /^0x([0-9a-fA-F]{2})+$/.test(artifact.bytecode), "Build the ResaleMarketplace artifact first");
  return artifact.bytecode as Hex;
}

export function parseResaleManifest(raw: unknown) {
  const m = schema.parse(raw);
  ensure(m.administrator === ADMIN, "Unexpected local administrator");
  ensure(m.deploymentId !== m.ticketDeploymentId, "Reused deployment UUID");
  for (const k of ["variant", "deploymentKey", "ticketDeploymentTransactionHash", "deploymentTransactionHash"] as const) {
    ensure(new Set(m.deployments.map(d => d[k])).size === 2, "Duplicate " + k);
  }
  const addresses = m.deployments.flatMap(d => [d.address, d.ticketAddress, d.managerAddress]);
  ensure(new Set([...addresses, ADMIN, RELAYER, SETTLER]).size === 9, "Deployment address overlap");
  return m;
}

export function matchTicket(m: ResaleManifest, d: MarketEntry, parent: VerifiedTicketRegistry) {
  ensure(same(m.genesisBlockHash, parent.manifest.genesisBlockHash) &&
    m.ticketDeploymentId === parent.manifest.deploymentId, "Stale marketplace generation");
  const matches = parent.tickets.filter(t => t.variant === d.variant);
  const t = matches[0];
  ensure(matches.length === 1 && t && t.chain_id === m.chainId && t.deployment_id === m.ticketDeploymentId &&
    same(t.administrator, m.administrator) && same(t.genesis_block_hash, m.genesisBlockHash) &&
    same(t.contract_address, d.ticketAddress) && same(t.deployment_tx_hash, d.ticketDeploymentTransactionHash) &&
    same(t.manager_contract_address, d.managerAddress), "Wrong registered ticket or manager");
  ensure(!parent.managers.some(row => same(row.contract_address, d.address)), "Marketplace overlaps manager");
  ensure(BigInt(d.deploymentBlockNumber) > BigInt(t.deployment_block_number), "Marketplace predates ticket");
  return t;
}

export function checkConstructor(input: Hex, codeHash: Hex, d: MarketEntry) {
  const args = encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "bytes32" }],
    [ADMIN, d.ticketAddress, d.deploymentKey]).slice(2);
  ensure(input.length > args.length + 2 && input.toLowerCase().endsWith(args.toLowerCase()),
    "Marketplace constructor mismatch");
  ensure(same(keccak256(input.slice(0, -args.length) as Hex), codeHash), "Creation code mismatch");
}

/**
 * The deployment receipt proves the constructor grant on Sepolia. Keep the
 * historical storage check on Hardhat. Neither replaces the separate current
 * defaultAdmin and exclusive operational-role checks.
 */
export async function verifyInitialMarketplaceAdmin(
  testnet: boolean,
  receipt: Pick<TransactionReceipt, "logs">,
  address: Address,
  administrator: Address,
  readHistoricalAdmin: () => Promise<boolean>,
): Promise<void> {
  if (testnet) {
    assertConstructorAdminGrant(receipt, address, administrator);
  } else {
    ensure(await readHistoricalAdmin(), "Marketplace binding or role mismatch");
  }
}

export async function verifyResaleDeployments(parent: VerifiedTicketRegistry, raw?: unknown): Promise<VerifiedMarkets> {
  const m = parseResaleManifest(raw === undefined ? JSON.parse(await readFile(manifestPath, "utf8")) : raw);
  ensure(same(m.creationBytecodeHash, keccak256(await creationCode())), "Marketplace artifact mismatch");
  const blockNumber = parent.versions.v2.blockNumber;
  for (const d of m.deployments) {
    matchTicket(m, d, parent);
    const hash = d.deploymentTransactionHash;
    const [tx, r, code, canonical] = await Promise.all([
      publicClient.getTransaction({ hash }), publicClient.getTransactionReceipt({ hash }),
      publicClient.getCode({ address: d.address, blockNumber }),
      publicClient.getBlock({ blockNumber: BigInt(d.deploymentBlockNumber) }),
    ]);
    ensure(r.status === "success" && tx.to === null && r.to === null && tx.value === 0n &&
      same(tx.hash, hash) && same(r.transactionHash, hash) && same(r.contractAddress, d.address) &&
      same(tx.from, ADMIN) && same(r.from, ADMIN), "Wrong marketplace creation transaction");
    ensure(r.blockNumber === BigInt(d.deploymentBlockNumber) && r.blockNumber <= blockNumber &&
      tx.blockNumber === r.blockNumber && same(canonical.hash, d.deploymentBlockHash) &&
      same(r.blockHash, d.deploymentBlockHash) && same(tx.blockHash, r.blockHash) &&
      r.gasUsed === BigInt(d.deploymentGasUsed), "Noncanonical or inconsistent deployment receipt");
    checkConstructor(tx.input, m.creationBytecodeHash, d);
    ensure(code && code !== "0x" && same(keccak256(code), d.runtimeBytecodeHash), "Marketplace runtime mismatch");
    const o = { address: d.address, abi: readAbi, blockNumber } as const;
    const [ticket, manager, key, admin, relay, settle] = await Promise.all([
      publicClient.readContract({ ...o, functionName: "ticket" }),
      publicClient.readContract({ ...o, functionName: "manager" }),
      publicClient.readContract({ ...o, functionName: "deploymentKey" }),
      publicClient.readContract({ ...o, functionName: "defaultAdmin" }),
      publicClient.readContract({ ...o, functionName: "RELAYER_ROLE" }),
      publicClient.readContract({ ...o, functionName: "SETTLER_ROLE" }),
    ]);
    ensure(same(ticket, d.ticketAddress) && same(manager, d.managerAddress) && same(key, d.deploymentKey) &&
      same(admin, ADMIN) && relay === relayerRole && settle === settlerRole,
      "Marketplace binding or role mismatch");
    await verifyInitialMarketplaceAdmin(network.testnet, r, d.address, ADMIN, () =>
      publicClient.readContract({ address: d.address, blockNumber: r.blockNumber, abi: roleAbi,
        functionName: "hasRole", args: [zeroHash, ADMIN] }));
  }
  await assertVersionSnapshots(parent.versions);
  return { manifest: m, parent };
}
