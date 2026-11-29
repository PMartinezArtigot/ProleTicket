import 'dotenv/config';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import pg from 'pg';
import {verifiedTicketRegistry} from '../src/blockchain/ticketDeploymentRegistry.js';
import {createTicketAdapter} from '../src/blockchain/ticketAdapter.js';
test('both current ticket deployments and adapter reads', {skip:process.env.RUN_TICKET_DEPLOYMENTS_LIVE_TESTS!=='true'}, async()=>{
  const pool=new pg.Pool();
  try{
    const v=await verifiedTicketRegistry(pool);
    assert.equal(v.tickets.length,2);
    for(const d of v.tickets){const adapter=createTicketAdapter(v,d.manager_deployment_uuid);const next=await adapter.nextTokenId();assert(next>=1n);assert.equal(await adapter.getTicket(next),null);}
  }finally{await pool.end();}
});
