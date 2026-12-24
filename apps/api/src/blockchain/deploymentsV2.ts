import { network } from "./network.js";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { getAddress, keccak256, parseAbi, zeroHash } from "viem";
import type { Address, Hex } from "viem";
import { publicClient, CHAIN_ID, LOCAL_RPC_URL, verifyBlockchainConnection } from "./client.js";
import { VARIANTS, ORGANIZER_ROLE } from "./deployments.js";
import type { Variant } from "./deployments.js";
import { assertConstructorAdminGrant } from "./deploymentEvidence.js";

export const roleReadAbi = parseAbi([
  "function DEFAULT_ADMIN_ROLE() view returns (bytes32)",
  "function ORGANIZER_ROLE() view returns (bytes32)",
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function eventCount() view returns (uint256)",
]);
const verificationAbi = [...roleReadAbi, ...parseAbi([
  "function MAX_SEAT_BATCH() view returns (uint256)",
  "function ALL_BENEFITS() view returns (uint256)",
])] as const;
const localAdmin = network.accounts.admin;
const addressSchema = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform(v => getAddress(v.toLowerCase()));
const hashSchema = z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform(v => v.toLowerCase() as Hex);
const decimal = z.string().regex(/^(0|[1-9][0-9]*)$/);
const recordSchema = z.object({
  variant: z.enum(VARIANTS), address: addressSchema, administrator: addressSchema,
  organizerRole: hashSchema, deploymentTransactionHash: hashSchema,
  deploymentBlockNumber: decimal, deploymentBlockHash: hashSchema,
  deploymentGasUsed: decimal, runtimeBytecodeHash: hashSchema,
});
const schema = z.object({
  schemaVersion: z.literal(2), contractVersion: z.literal(2), deploymentId: z.string().uuid(),
  status: z.literal("READY"), network: z.literal(network.manifestNetwork), chainId: z.literal(CHAIN_ID),
  rpcUrl: z.literal(network.manifestRPC), genesisBlockHash: hashSchema,
  startedAt: z.string(), generatedAt: z.string(), contractName: z.literal("EventManagerV2"),
  creationBytecodeHash: hashSchema, abi: z.array(z.unknown()).min(1),
  organizerBootstrap: z.literal("NONE"), deployments: z.array(recordSchema).length(2), inFlight: z.null(),
});
export type ManifestV2 = z.infer<typeof schema>;
export type RecordV2 = z.infer<typeof recordSchema>;
export interface VerifiedV2 { manifest: ManifestV2; blockNumber: bigint; blockHash: Hex }
export function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
export function same(a: string | null | undefined, b: string): boolean {
  return typeof a === "string" && a.toLowerCase() === b.toLowerCase();
}
export function parseManifestV2(raw: unknown): ManifestV2 {
  const m = schema.parse(raw);
  ensure(new Set(m.deployments.map(d => d.variant)).size === 2, "Duplicate v2 variant");
  ensure(new Set(m.deployments.map(d => d.address.toLowerCase())).size === 2, "Duplicate v2 address");
  ensure(new Set(m.deployments.map(d => d.deploymentTransactionHash)).size === 2, "Duplicate v2 transaction");
  ensure(new Set(m.deployments.map(d => d.runtimeBytecodeHash)).size === 1, "v2 runtime hashes differ");
  for (const d of m.deployments) {
    ensure(same(d.organizerRole, ORGANIZER_ROLE), "Unexpected organizer role");
    ensure(same(d.administrator, localAdmin), "Unexpected local deployment administrator");
    ensure(BigInt(d.deploymentBlockNumber) > 0n && BigInt(d.deploymentBlockNumber) <= 9223372036854775807n, "Invalid deployment block number");
  }
  return m;
}
export async function loadManifestV2(): Promise<ManifestV2> {
  const path = process.env.EVENT_MANAGER_V2_MANIFEST_PATH
    ? resolve(process.env.EVENT_MANAGER_V2_MANIFEST_PATH)
    : fileURLToPath(new URL(`../../../../deployments/${network.mode}/event-managers-v2.json`, import.meta.url));
  return parseManifestV2(JSON.parse(await readFile(path, "utf8")));
}
export function getDeploymentV2(manifest: ManifestV2, variant: Variant): RecordV2 {
  const d = manifest.deployments.find(d => d.variant === variant);
  ensure(d, "Missing v2 variant");
  return d;
}
export async function assertSnapshotV2(v: VerifiedV2): Promise<void> {
  const block = await publicClient.getBlock({ blockNumber: v.blockNumber });
  ensure(same(block.hash, v.blockHash), "v2 blockchain snapshot changed");
}
async function verifyRecord(m: ManifestV2, d: RecordV2, blockNumber: bigint): Promise<void> {
  const label = `v2 ${d.variant}`;
  const [receipt, tx, code] = await Promise.all([
    publicClient.getTransactionReceipt({ hash: d.deploymentTransactionHash }),
    publicClient.getTransaction({ hash: d.deploymentTransactionHash }),
    publicClient.getCode({ address: d.address, blockNumber }),
  ]);
  ensure(receipt.status === "success" && receipt.to === null && tx.to === null, `${label}: invalid creation transaction`);
  ensure(same(receipt.contractAddress, d.address) && same(receipt.from, d.administrator) && same(tx.from, d.administrator), `${label}: deployment identity mismatch`);
  ensure(receipt.blockNumber === BigInt(d.deploymentBlockNumber) && receipt.blockNumber <= blockNumber && same(receipt.blockHash, d.deploymentBlockHash) && same(tx.blockHash, receipt.blockHash), `${label}: deployment block mismatch`);
  ensure(receipt.gasUsed === BigInt(d.deploymentGasUsed), `${label}: gas evidence mismatch`);
  const block = await publicClient.getBlock({ blockNumber: receipt.blockNumber });
  ensure(same(block.hash, receipt.blockHash), `${label}: noncanonical receipt`);
  // EventManagerV2 constructor accepts exactly one static address argument.
  const suffix = d.administrator.slice(2).toLowerCase().padStart(64, "0");
  ensure(tx.value === 0n && tx.input.length > 66 && tx.input.slice(-64).toLowerCase() === suffix, `${label}: constructor mismatch`);
  const creationCode = tx.input.slice(0, -64) as Hex;
  ensure(same(keccak256(creationCode), m.creationBytecodeHash), `${label}: creation bytecode mismatch`);
  ensure(code && code !== "0x" && same(keccak256(code), d.runtimeBytecodeHash), `${label}: runtime bytecode mismatch`);
  const o = { address: d.address, abi: verificationAbi, blockNumber } as const;
  const [adminRole, organizerRole, maxBatch, benefits] = await Promise.all([
    publicClient.readContract({ ...o, functionName: "DEFAULT_ADMIN_ROLE" }),
    publicClient.readContract({ ...o, functionName: "ORGANIZER_ROLE" }),
    publicClient.readContract({ ...o, functionName: "MAX_SEAT_BATCH" }),
    publicClient.readContract({ ...o, functionName: "ALL_BENEFITS" }),
  ]);
  ensure(adminRole === zeroHash && organizerRole === ORGANIZER_ROLE && maxBatch === 100n && benefits === 63n, `${label}: contract interface mismatch`);
  if (network.testnet) {
    assertConstructorAdminGrant(receipt, d.address, d.administrator);
  } else {
    const initialAdmin = await publicClient.readContract({ ...o, blockNumber: receipt.blockNumber, functionName: "hasRole", args: [zeroHash, d.administrator] });
    ensure(initialAdmin, `${label}: initial administrator mismatch`);
  }
}
export async function verifyDeploymentsV2(): Promise<VerifiedV2> {
  const manifest = await loadManifestV2();
  await verifyBlockchainConnection();
  const [genesis, latest] = await Promise.all([publicClient.getBlock({ blockNumber: 0n }), publicClient.getBlock({ blockTag: "latest" })]);
  ensure(same(genesis.hash, manifest.genesisBlockHash), "Stale v2 manifest: genesis mismatch");
  ensure(latest.number !== null && latest.hash !== null, "Missing v2 snapshot");
  const verified = { manifest, blockNumber: latest.number, blockHash: latest.hash };
  await Promise.all(manifest.deployments.map(d => verifyRecord(manifest, d, verified.blockNumber)));
  await assertSnapshotV2(verified);
  return verified;
}
