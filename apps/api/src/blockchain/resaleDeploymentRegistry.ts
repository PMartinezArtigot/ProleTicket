import { scanLogs } from "./logRanges.js";
import type { Pool, PoolClient } from "pg";
import type { Address, Hex } from "viem";
import { parseAbiItem } from "viem";
import { publicClient } from "./client.js";
import { ensure, same } from "./deploymentsV2.js";
import { assertVersionSnapshots } from "./deploymentRegistry.js";
import type { VerifiedTicketRegistry } from "./ticketDeploymentRegistry.js";
import { verifiedTicketRegistry } from "./ticketDeploymentRegistry.js";
import {
  RELAYER, SETTLER, relayerRole, settlerRole, marketplaceRole, roleAbi,
  matchTicket, verifyResaleDeployments,
} from "./resaleDeployments.js";
import type { VerifiedMarkets } from "./resaleDeployments.js";

const lower = <T extends string>(x: T) => x.toLowerCase() as T;
export function resaleIdentities(v: VerifiedMarkets) {
  const m = v.manifest;
  return m.deployments.map(d => {
    const t = matchTicket(m, d, v.parent);
    return {
      deployment_id: m.deploymentId, ticket_deployment_uuid: t.id,
      ticket_deployment_id: m.ticketDeploymentId, variant: d.variant, chain_id: m.chainId,
      genesis_block_hash: m.genesisBlockHash, ticket_address: lower(d.ticketAddress),
      administrator: lower(m.administrator), contract_address: lower(d.address),
      deployment_key: d.deploymentKey, deployment_tx_hash: d.deploymentTransactionHash,
      deployment_block_number: d.deploymentBlockNumber, deployment_block_hash: d.deploymentBlockHash,
      creation_bytecode_hash: m.creationBytecodeHash, runtime_bytecode_hash: d.runtimeBytecodeHash,
      deployment_gas_used: d.deploymentGasUsed,
    };
  });
}
export type MarketIdentity = ReturnType<typeof resaleIdentities>[number];
export type RegisteredMarket = MarketIdentity & { id: string };
const columns = [
  "deployment_id", "ticket_deployment_uuid", "ticket_deployment_id", "variant", "chain_id",
  "genesis_block_hash", "ticket_address", "administrator", "contract_address", "deployment_key",
  "deployment_tx_hash", "deployment_block_number", "deployment_block_hash", "creation_bytecode_hash",
  "runtime_bytecode_hash", "deployment_gas_used",
] as const;

export async function readRegisteredMarkets(db: Pool | PoolClient, expected: MarketIdentity[]) {
  const rows: RegisteredMarket[] = [];
  for (const item of expected) {
    const result = await db.query<RegisteredMarket>(
      "SELECT id," + columns.join(",") + " FROM resale_marketplaces WHERE ticket_deployment_uuid=$1",
      [item.ticket_deployment_uuid],
    );
    const row = result.rows[0];
    ensure(result.rows.length === 1 && row, "Missing " + item.variant + " marketplace. Run resale-deployments:sync");
    ensure(columns.every(k => String(item[k]) === String(row[k])), "Resale registry conflict for " + item.variant);
    rows.push(row);
  }
  return rows;
}

// AccessControl is non-enumerable. Use grant logs to discover candidates, then check current
// membership at the same block, so revoked addresses do not count as live operators.
const grantEvent = parseAbiItem("event RoleGranted(bytes32 indexed role,address indexed account,address indexed sender)");
export interface RoleTarget {
  variant: MarketIdentity["variant"];
  label: "MARKETPLACE_ROLE" | "RELAYER_ROLE" | "SETTLER_ROLE";
  address: Address;
  role: Hex;
  account: Address;
  fromBlock: bigint;
}

export function roleTargets(v: VerifiedMarkets): RoleTarget[] {
  return v.manifest.deployments.flatMap((d): RoleTarget[] => {
    const t = matchTicket(v.manifest, d, v.parent);
    const market = { variant: d.variant, address: d.address, fromBlock: BigInt(d.deploymentBlockNumber) };
    return [
      { ...market, label: "RELAYER_ROLE", role: relayerRole, account: RELAYER },
      { ...market, label: "SETTLER_ROLE", role: settlerRole, account: SETTLER },
      { variant: d.variant, label: "MARKETPLACE_ROLE", address: d.ticketAddress, role: marketplaceRole,
        account: d.address, fromBlock: BigInt(t.deployment_block_number) },
    ];
  });
}

export async function activeMembers(address: Address, role: Hex, fromBlock: bigint, blockNumber: bigint) {
  const grants = await scanLogs("role:"+address+":"+role,fromBlock,blockNumber,(fromBlock,toBlock,client)=>client.getLogs({ address, event: grantEvent, args: { role }, fromBlock,
    toBlock, strict: true }));
  const candidates = new Set(grants.map(g => lower(g.args.account)));
  const live: Address[] = [];
  for (const account of candidates) {
    if (await publicClient.readContract({ address, abi: roleAbi, functionName: "hasRole",
      args: [role, account], blockNumber })) live.push(account);
  }
  return live;
}

export function checkMembers(target: RoleTarget, members: Address[]) {
  ensure(members.every(account => same(account, target.account)),
    target.variant + " unexpected " + target.label + " holder. Review permissions before continuing");
  return members.some(account => same(account, target.account));
}

export async function inspectPermissions(v: VerifiedMarkets) {
  const blockNumber = v.parent.versions.v2.blockNumber;
  const checks = [];
  for (const target of roleTargets(v)) {
    const members = await activeMembers(target.address, target.role, target.fromBlock, blockNumber);
    const granted = checkMembers(target, members);
    const direct = await publicClient.readContract({ address: target.address, abi: roleAbi, functionName: "hasRole",
      args: [target.role, target.account], blockNumber });
    ensure(direct === granted, "Role log and membership mismatch");
    checks.push({ ...target, granted });
  }
  await assertVersionSnapshots(v.parent.versions);
  return checks;
}

async function verify(pool: Pool, parent?: VerifiedTicketRegistry) {
  const evidence = await verifyResaleDeployments(parent ?? await verifiedTicketRegistry(pool));
  const permissions = await inspectPermissions(evidence);
  return { ...evidence, permissions };
}

// Operational callers require all permissions. Only the explicit setup path accepts missing grants.
export async function inspectResaleRegistry(pool: Pool, parent?: VerifiedTicketRegistry) {
  const v = await verify(pool, parent);
  const markets = await readRegisteredMarkets(pool, resaleIdentities(v));
  await assertVersionSnapshots(v.parent.versions);
  return { ...v, markets };
}

export async function verifiedResaleRegistry(pool: Pool, parent?: VerifiedTicketRegistry) {
  const v = await inspectResaleRegistry(pool, parent);
  ensure(v.permissions.every(p => p.granted), "Missing resale permissions. Inspect grants before enabling resale");
  return v;
}

export async function syncResaleRegistry(pool: Pool) {
  const v = await verify(pool);
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT pg_advisory_xact_lock(604218,15)");
    const identities = resaleIdentities(v);
    const sql = "INSERT INTO resale_marketplaces (" + columns.join(",") + ") VALUES (" +
      columns.map((_, i) => "$" + (i + 1)).join(",") + ") ON CONFLICT DO NOTHING";
    for (const item of identities) await db.query(sql, columns.map(k => item[k]));
    const markets = await readRegisteredMarkets(db, identities);
    await assertVersionSnapshots(v.parent.versions);
    await db.query("COMMIT");
    return { ...v, markets };
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally { db.release(); }
}
