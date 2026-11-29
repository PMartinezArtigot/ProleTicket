import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { verifyDeployments, assertSnapshot } from "./deployments.js";
import type { VerifiedDeployments, Variant } from "./deployments.js";
import { verifyDeploymentsV2, assertSnapshotV2, ensure, same } from "./deploymentsV2.js";
import type { VerifiedV2 } from "./deploymentsV2.js";
import type { Address, Hex } from "viem";

export interface RegistryIdentity {
  deployment_id: string; contract_version: 1 | 2; variant: Variant; chain_id: number;
  contract_address: Address; genesis_block_hash: Hex; deployment_block_hash: Hex;
  deployment_block_number: string; deployment_tx_hash: Hex; runtime_bytecode_hash: Hex;
  administrator: Address;
}
export type RegisteredDeployment = RegistryIdentity & { id: string };
export interface VerifiedVersions { v1: VerifiedDeployments; v2: VerifiedV2; identities: RegistryIdentity[] }
// v1 did not have a manifest UUID. Derive a stable local UUIDv8 from its evidence.
export function legacyDeploymentId(m: VerifiedDeployments["manifest"]): string {
  const payload = JSON.stringify(["ProleTicket/EventManager/v1", m.chainId, m.genesisBlockHash.toLowerCase(),
    [...m.deployments].sort((a,b) => a.variant.localeCompare(b.variant)).map(d => [d.variant, d.address.toLowerCase(), d.deploymentTransactionHash.toLowerCase(), d.deploymentBlockHash.toLowerCase()])]);
  const bytes = createHash("sha256").update(payload).digest().subarray(0,16);
  bytes[6] = (bytes[6] & 15) | 128;
  bytes[8] = (bytes[8] & 63) | 128;
  const h = bytes.toString("hex");
  return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20)}`;
}
const lower = <T extends string>(x: T) => x.toLowerCase() as T;
export function identitiesFor(v1: VerifiedDeployments, v2: VerifiedV2): RegistryIdentity[] {
  ensure(v1.manifest.chainId === v2.manifest.chainId && same(v1.manifest.genesisBlockHash,v2.manifest.genesisBlockHash), "Deployment versions belong to different chains");
  const identities: RegistryIdentity[] = [];
  for (const entry of [{ version: 1 as const, id: legacyDeploymentId(v1.manifest), m: v1.manifest }, { version: 2 as const, id: lower(v2.manifest.deploymentId), m: v2.manifest }]) {
    for (const d of entry.m.deployments) identities.push({
      deployment_id: entry.id, contract_version: entry.version, variant: d.variant,
      chain_id: entry.m.chainId, contract_address: lower(d.address), genesis_block_hash: lower(entry.m.genesisBlockHash),
      deployment_block_hash: lower(d.deploymentBlockHash), deployment_block_number: d.deploymentBlockNumber,
      deployment_tx_hash: lower(d.deploymentTransactionHash), runtime_bytecode_hash: lower(d.runtimeBytecodeHash), administrator: lower(d.administrator),
    });
  }
  ensure(new Set(identities.map(d => d.contract_address)).size === 4, "Contract addresses overlap across versions");
  ensure(legacyDeploymentId(v1.manifest) !== lower(v2.manifest.deploymentId), "Deployment group UUID collision");
  return identities;
}
export async function assertVersionSnapshots(v: VerifiedVersions) {
  await Promise.all([assertSnapshot(v.v1), assertSnapshotV2(v.v2)]);
}
export async function verifyVersions(): Promise<VerifiedVersions> {
  const [v1,v2] = await Promise.all([verifyDeployments(), verifyDeploymentsV2()]);
  const result = { v1,v2,identities: identitiesFor(v1,v2) };
  await assertVersionSnapshots(result);
  return result;
}
const columns = ["deployment_id","contract_version","variant","chain_id","contract_address","genesis_block_hash","deployment_block_hash","deployment_block_number","deployment_tx_hash","runtime_bytecode_hash","administrator"] as const;
export async function readRegistered(db: Pool | PoolClient, identities: RegistryIdentity[]): Promise<RegisteredDeployment[]> {
  const rows: RegisteredDeployment[] = [];
  for (const expected of identities) {
    const result = await db.query<RegisteredDeployment>(`SELECT id, ${columns.join(",")} FROM blockchain_deployments WHERE deployment_id=$1 AND variant=$2`, [expected.deployment_id,expected.variant]);
    const row = result.rows[0];
    ensure(result.rows.length === 1 && row, `Deployment registry missing v${expected.contract_version} ${expected.variant}; run deployments:sync`);
    ensure(columns.every(k => String(row[k]) === String(expected[k])), "Deployment registry conflict; historical identity will not be overwritten");
    rows.push(row);
  }
  return rows;
}
// Only invoked by the explicit local CLI. Nothing writes on-chain.
export async function syncDeploymentRegistry(pool: Pool): Promise<RegisteredDeployment[]> {
  const verified = await verifyVersions();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(604218, 7)");
    for (const d of verified.identities) {
      await client.query(`INSERT INTO blockchain_deployments (${columns.join(",")}) VALUES (${columns.map((_,i) => `$${i+1}`).join(",")}) ON CONFLICT DO NOTHING`, columns.map(k => d[k]));
    }
    const rows = await readRegistered(client, verified.identities);
    await assertVersionSnapshots(verified);
    await client.query("COMMIT");
    return rows;
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally { client.release(); }
}
export async function verifiedRegistry(pool: Pool) {
  const verified = await verifyVersions();
  const rows = await readRegistered(pool, verified.identities);
  await assertVersionSnapshots(verified);
  return { ...verified, rows };
}
