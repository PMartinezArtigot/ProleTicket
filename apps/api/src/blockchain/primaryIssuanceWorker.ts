import { network, assertRuntimeDatabase } from "./network.js";
import 'dotenv/config';
import pg from 'pg';
import { setTimeout as sleep } from 'node:timers/promises';
import { assertIssuanceEnabled, grantLocalMinter, issuanceCycle, localMinter } from './primaryIssuance.js';
import { safeNetworkError } from "./network.js";
async function main(){
 assertIssuanceEnabled();const account=localMinter();const mode=process.argv.slice(2);if(mode.length>1||mode.length===1&&!['--grant','--once'].includes(mode[0]))throw new Error('Usage: primaryIssuanceWorker.ts [--grant|--once]');
 const pool=new pg.Pool({max:3});pool.on('error',()=>console.error('[Issuance] Idle DB connection lost'));
 let stopping=false;const stop=()=>{stopping=true;};process.on('SIGINT',stop);process.on('SIGTERM',stop);
 try{const db=await pool.connect();let locked=false;let discard=false;const lost=()=>{discard=true;stopping=true;};db.on('error',lost);
  try{await assertRuntimeDatabase(db);const r=await db.query<{locked:boolean;database:string}>('SELECT pg_try_advisory_lock(604218,13) AS locked,current_database() AS database');locked=r.rows[0].locked;if(!locked||r.rows[0].database!==network.database)throw new Error('Another issuance worker is active or wrong database');
   if(mode[0]==='--grant'){await grantLocalMinter(pool,db);return;}
   console.log('[Issuance] Selected-network dedicated relayer started');do{try{await issuanceCycle(pool,db,account);}catch{console.error('[Issuance] Cycle deferred; no replacement transaction or automatic refund');if(mode[0]==='--once')process.exitCode=1;}if(mode[0]==='--once'||stopping)break;await sleep(3000);}while(!stopping);
  }finally{db.removeListener('error',lost);if(locked&&!discard){try{await db.query('SELECT pg_advisory_unlock(604218,13)');}catch{discard=true;}}db.release(discard);}
 }finally{process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop);await pool.end();}
}
// Do not print RPC errors or signing material to logs.
main().catch((error: unknown) => {
  console.error("[Issuance] Startup failed:", safeNetworkError(error));

  if (error instanceof Error) {
    console.error("[Issuance] Error type:", error.name);
  }

  process.exitCode = 1;
});
