import { safeNetworkError } from "./network.js";
import { assertWorkerEnvironment, assertRuntimeDatabase, network } from "./network.js";
import 'dotenv/config';
import pg from 'pg';
import { syncTicketDeploymentRegistry, verifiedTicketRegistry } from './ticketDeploymentRegistry.js';
import { createTicketAdapter } from './ticketAdapter.js';
async function main(){
  assertWorkerEnvironment();
  const args=process.argv.slice(2);
  if(args.length>1||(args.length===1&&args[0]!=='--check'))throw new Error('Usage: syncTicketDeployments.ts [--check]');
  const pool=new pg.Pool();
  try {
    await assertRuntimeDatabase(pool);
    const v=args[0]==='--check'?await verifiedTicketRegistry(pool):await syncTicketDeploymentRegistry(pool);
    console.table(v.tickets.map(t=>({variant:t.variant,ticket:t.contract_address,manager:t.manager_contract_address,registryId:t.id,managerRegistryId:t.manager_deployment_uuid})));
    for(const t of v.tickets){const adapter=createTicketAdapter(v,t.manager_deployment_uuid);console.log(`${t.variant} next token ID: ${(await adapter.nextTokenId()).toString()}`);}
    console.log('Both ticket deployments verified. No blockchain writes performed.');
  } finally {await pool.end();}
}
main().catch((e:unknown)=>{console.error(safeNetworkError(e));process.exitCode=1;});
