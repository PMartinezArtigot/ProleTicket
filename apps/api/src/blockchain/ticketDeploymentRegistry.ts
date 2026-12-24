import { CHAIN_ID } from "./network.js";
import type { SupportedChainId } from "./network.js";
import type { Pool, PoolClient } from 'pg';
import type { Address, Hex } from 'viem';
import { ensure } from './deploymentsV2.js';
import { verifyVersions, readRegistered, assertVersionSnapshots } from './deploymentRegistry.js';
import { matchManager, verifyTicketDeployments } from './ticketDeployments.js';
import type { VerifiedTicketManifest, TicketVariant } from './ticketDeployments.js';

export interface TicketIdentity {
  deployment_id:string; manager_deployment_uuid:string; manager_contract_version:2; variant:TicketVariant;
  chain_id:SupportedChainId; manager_contract_address:Address; manager_deployment_block_hash:Hex;
  contract_address:Address; genesis_block_hash:Hex; deployment_block_number:string; deployment_block_hash:Hex;
  deployment_tx_hash:Hex; runtime_bytecode_hash:Hex; creation_bytecode_hash:Hex; administrator:Address; deployment_gas_used:string;
}
export type RegisteredTicketDeployment=TicketIdentity & {id:string};
export interface VerifiedTicketRegistry extends VerifiedTicketManifest { tickets:RegisteredTicketDeployment[] }
const lower=<T extends string>(x:T)=>x.toLowerCase() as T;
export function ticketIdentities(v:VerifiedTicketManifest):TicketIdentity[] {
  const m=v.manifest;
  return m.deployments.map(d=>{
    const manager=matchManager(m,d,v.versions,v.managers);
    return {deployment_id:m.deploymentId,manager_deployment_uuid:manager.id,manager_contract_version:2,variant:d.variant,chain_id:m.chainId,
      manager_contract_address:lower(d.managerAddress),manager_deployment_block_hash:manager.deployment_block_hash,
      contract_address:lower(d.address),genesis_block_hash:m.genesisBlockHash,deployment_block_number:d.deploymentBlockNumber,
      deployment_block_hash:d.deploymentBlockHash,deployment_tx_hash:d.deploymentTransactionHash,runtime_bytecode_hash:d.runtimeBytecodeHash,
      creation_bytecode_hash:d.creationBytecodeHash,administrator:lower(m.administrator),deployment_gas_used:d.deploymentGasUsed};
  });
}
const columns=['deployment_id','manager_deployment_uuid','manager_contract_version','variant','chain_id','manager_contract_address','manager_deployment_block_hash','contract_address','genesis_block_hash','deployment_block_number','deployment_block_hash','deployment_tx_hash','runtime_bytecode_hash','creation_bytecode_hash','administrator','deployment_gas_used'] as const;
export async function readRegisteredTickets(db:Pool|PoolClient,identities:TicketIdentity[]):Promise<RegisteredTicketDeployment[]> {
  const rows:RegisteredTicketDeployment[]=[];
  for(const expected of identities) {
    const r=await db.query<RegisteredTicketDeployment>(`SELECT id, ${columns.join(',')} FROM ticket_deployments WHERE manager_deployment_uuid=$1`,[expected.manager_deployment_uuid]);
    ensure(r.rows.length===1,`Ticket deployment registry missing ${expected.variant}; run ticket-deployments:sync`);
    const row=r.rows[0];
    ensure(columns.every(k=>String(row[k])===String(expected[k])),'Ticket registry conflict: existing manager mapping will not be overwritten');
    rows.push(row);
  }
  return rows;
}
async function verify(db:Pool|PoolClient) {
  const versions=await verifyVersions();
  const managers=await readRegistered(db,versions.identities);
  return verifyTicketDeployments(versions,managers);
}
export async function verifiedTicketRegistry(pool:Pool):Promise<VerifiedTicketRegistry> {
  const v=await verify(pool);
  const tickets=await readRegisteredTickets(pool,ticketIdentities(v));
  await assertVersionSnapshots(v.versions);
  return {...v,tickets};
}
export async function syncTicketDeploymentRegistry(pool:Pool):Promise<VerifiedTicketRegistry> {
  const v=await verify(pool);
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(604218, 10)');
    const expected=ticketIdentities(v);
    for(const d of expected) await client.query(`INSERT INTO ticket_deployments (${columns.join(',')}) VALUES (${columns.map((_,i)=>`$${i+1}`).join(',')}) ON CONFLICT DO NOTHING`,columns.map(k=>d[k]));
    const tickets=await readRegisteredTickets(client,expected);
    await assertVersionSnapshots(v.versions);
    await client.query('COMMIT');
    return {...v,tickets};
  } catch(e) { await client.query('ROLLBACK');throw e; } finally {client.release();}
}
