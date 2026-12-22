import type { Pool, PoolClient } from "pg";
import type { Address, Hex } from "viem";
import { parseAbi } from "viem";
import { publicClient } from "./client.js";
import { ensure, same } from "./deploymentsV2.js";
import { assertVersionSnapshots } from "./deploymentRegistry.js";
import { verifiedTicketRegistry } from "./ticketDeploymentRegistry.js";
import { admissionRole, roleAbi, matchTicket, verifyAdmissionDeployments } from "./admissionDeployments.js";
import { activeMembers } from "./resaleDeploymentRegistry.js";
import type { VerifiedControllers } from "./admissionDeployments.js";

const lower = <T extends string>(x: T) => x.toLowerCase() as T;
export function admissionIdentities(v: VerifiedControllers) {
  const m = v.manifest;
  return m.deployments.map((d) => {
    const t = matchTicket(m, d, v.parent);
    return {
      deployment_id: m.deploymentId,
      controller_version: m.controllerVersion,
      ticket_deployment_uuid: t.id,
      ticket_deployment_id: m.ticketDeploymentId,
      variant: d.variant,
      chain_id: m.chainId,
      genesis_block_hash: m.genesisBlockHash,
      ticket_address: lower(d.ticketAddress),
      administrator: lower(m.administrator),
      contract_address: lower(d.address),
      deployment_key: d.deploymentKey,
      deployment_tx_hash: d.deploymentTransactionHash,
      deployment_block_number: d.deploymentBlockNumber,
      deployment_block_hash: d.deploymentBlockHash,
      creation_bytecode_hash: m.creationBytecodeHash,
      runtime_bytecode_hash: d.runtimeBytecodeHash,
      deployment_gas_used: d.deploymentGasUsed,
    };
  });
}
export type AdmissionIdentity = ReturnType<typeof admissionIdentities>[number];
export type RegisteredController = AdmissionIdentity & { id: string };
const columns = [
  "deployment_id",
  "controller_version",
  "ticket_deployment_uuid",
  "ticket_deployment_id",
  "variant",
  "chain_id",
  "genesis_block_hash",
  "ticket_address",
  "administrator",
  "contract_address",
  "deployment_key",
  "deployment_tx_hash",
  "deployment_block_number",
  "deployment_block_hash",
  "creation_bytecode_hash",
  "runtime_bytecode_hash",
  "deployment_gas_used",
] as const;

export async function readRegisteredControllers(db: Pool | PoolClient, expected: AdmissionIdentity[]) {
  const rows: RegisteredController[] = [];
  for (const item of expected) {
    const result = await db.query<RegisteredController>(
      "SELECT id," + columns.join(",") + " FROM admission_controllers WHERE ticket_deployment_uuid=$1",
      [item.ticket_deployment_uuid],
    );
    const row = result.rows[0];
    ensure(
      result.rows.length === 1 && row,
      "Missing " + item.variant + " controller. Run syncAdmissionDeployments.ts --sync",
    );
    ensure(
      columns.every((k) => String(item[k]) === String(row[k])),
      "Admission registry conflict for " + item.variant,
    );
    rows.push(row);
  }
  return rows;
}

export interface RoleTarget {
  variant: AdmissionIdentity["variant"];
  label: "ADMISSION_ROLE";
  address: Address;
  role: Hex;
  account: Address;
  fromBlock: bigint;
}

export function roleTargets(v: VerifiedControllers): RoleTarget[] {
  return v.manifest.deployments.map((d) => {
    const t = matchTicket(v.manifest, d, v.parent);
    return {
      variant: d.variant,
      label: "ADMISSION_ROLE",
      address: d.ticketAddress,
      role: admissionRole,
      account: d.address,
      fromBlock: BigInt(t.deployment_block_number),
    };
  });
}
const admissionRoleAbi = parseAbi(["function ADMISSION_ROLE() view returns (bytes32)"]);

export function checkMembers(target: RoleTarget, members: Address[]) {
  ensure(
    members.every((account) => same(account, target.account)),
    target.variant +
      " unexpected " +
      target.label +
      " holder: " +
      members.filter((account) => !same(account, target.account)).join(", ") +
      ". Review permissions before continuing",
  );
  return members.some((account) => same(account, target.account));
}

export async function inspectPermissions(v: VerifiedControllers) {
  const blockNumber = v.parent.versions.v2.blockNumber;
  const checks = [];
  for (const target of roleTargets(v)) {
    ensure(
      (await publicClient.readContract({
        address: target.address,
        abi: admissionRoleAbi,
        functionName: "ADMISSION_ROLE",
        blockNumber,
      })) === admissionRole,
      "Unexpected pass admission role",
    );
    const members = await activeMembers(target.address, target.role, target.fromBlock, blockNumber);
    const granted = checkMembers(target, members);
    const direct = await publicClient.readContract({
      address: target.address,
      abi: roleAbi,
      functionName: "hasRole",
      args: [target.role, target.account],
      blockNumber,
    });
    ensure(direct === granted, "Role log and membership mismatch");
    checks.push({ ...target, granted });
  }
  await assertVersionSnapshots(v.parent.versions);
  return checks;
}

async function verify(pool: Pool) {
  const evidence = await verifyAdmissionDeployments(await verifiedTicketRegistry(pool));
  const permissions = await inspectPermissions(evidence);
  return { ...evidence, permissions };
}

// Operational callers require all permissions. Only the explicit setup path accepts missing grants.
export async function inspectAdmissionRegistry(pool: Pool) {
  const v = await verify(pool);
  const controllers = await readRegisteredControllers(pool, admissionIdentities(v));
  await assertVersionSnapshots(v.parent.versions);
  return { ...v, controllers };
}

export async function verifiedAdmissionRegistry(pool: Pool) {
  const v = await inspectAdmissionRegistry(pool);
  ensure(
    v.permissions.every((p) => p.granted),
    "Missing admission permissions. Inspect grants before enabling admission",
  );
  return v;
}

export async function syncAdmissionRegistry(pool: Pool) {
  const v = await verify(pool);
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT pg_advisory_xact_lock(604218,20)");
    const identities = admissionIdentities(v);
    const sql =
      "INSERT INTO admission_controllers (" +
      columns.join(",") +
      ") VALUES (" +
      columns.map((_, i) => "$" + (i + 1)).join(",") +
      ") ON CONFLICT DO NOTHING";
    for (const item of identities)
      await db.query(
        sql,
        columns.map((k) => item[k]),
      );
    const controllers = await readRegisteredControllers(db, identities);
    await assertVersionSnapshots(v.parent.versions);
    await db.query("COMMIT");
    return { ...v, controllers };
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
  }
}
