import "dotenv/config";
import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import cookieParser from "cookie-parser";
import type { AddressInfo } from "node:net";
import pg from "pg";
import type { Pool } from "pg";
import { hashToken } from "../src/auth/session.js";
import { classifyStatus, createRoleSyncStatusRouter, readRoleSyncStatus } from "../src/routes/roleSyncStatus.js";
import type { Observation, RegistrySnapshot, StatusDependencies } from "../src/routes/roleSyncStatus.js";

const userId = "00000000-0000-4000-8000-000000000001";
const adminId = "00000000-0000-4000-8000-000000000002";
const wallet = "0x000000000000000000000000000000000000002a";
const token = "ab".repeat(32);
const now = new Date("2026-11-29T12:00:00Z");
const blockHash = `0x${"ab".repeat(32)}` as const;
const baseline: Observation = {
  storedStatus:"SYNCED",desiredAuthorized:true,observedAuthorized:true,
  checkedAt:new Date(now.getTime()-10_000),observedBlockNumber:"100",observedBlockHash:blockHash,hasUnresolvedAttempt:false,
};
const deployments: RegistrySnapshot["rows"] = ([1,2] as const).flatMap(v => (["ERC721","ERC1155"] as const).map((variant,i) => ({
  id:`00000000-0000-4000-8000-00000000000${v*2+i+2}`,
  deployment_id:`00000000-0000-4000-8000-00000000001${v}`,
  contract_version:v,variant,chain_id:31337,
  contract_address:`0x${(v*2+i).toString(16).padStart(40,"0")}` as `0x${string}`,
  deployment_block_hash:blockHash,deployment_block_number:"10",
})));
const rows = () => deployments.map(d => ({...baseline,walletAddress:wallet,deploymentUuid:d.id,hasError:false,asOf:now}));
function deps(overrides: Partial<StatusDependencies> = {}): StatusDependencies {
  return {loadRegistry:async()=>({rows:deployments,assertCurrent:async()=>{}}),canonicalBlock:async()=>blockHash,...overrides};
}
function fakePool(opts: { roles?: string[]; targetRows?: unknown[]; onStatusQuery?: (args: unknown[])=>void; expired?:boolean; sessionError?:boolean } = {}): Pool {
  // The actual session and RBAC middleware run against a test double. No SQL or
  // RPC writes, and no fabricated session is installed directly on res.locals.
  return {async query(sql:string,args:unknown[]) {
    if (sql.includes("FROM sessions s")) {
      if (opts.sessionError) throw new Error("private database details");
      assert.equal(args[0],hashToken(token));
      return {rows:opts.expired ? [] : [{userId:adminId,address:wallet,chainId:31337,roles:opts.roles ?? ["CUSTOMER","ADMINISTRATOR"],expiresAt:new Date(Date.now()+3600_000)}]};
    }
    assert.match(sql,/LEFT JOIN unnest\(\$2::uuid\[\]\)/);
    assert.match(sql,/versioned_organizer_role_sync_attempts/);
    assert.equal(args[0],userId);
    assert.deepEqual(args[1],deployments.map(d=>d.id));
    opts.onStatusQuery?.(args);
    return {rows:opts.targetRows ?? rows()};
  }} as unknown as Pool;
}
async function request(pool:Pool, options:{cookie?:boolean;path?:string;deps?:StatusDependencies} = {}) {
  const app = express(); app.use(cookieParser());
  app.use("/api/admin/role-sync",createRoleSyncStatusRouter(pool,options.deps ?? deps()));
  const server = app.listen(0,"127.0.0.1");
  try {
    await new Promise<void>((resolve,reject)=>{server.once("listening",resolve);server.once("error",reject);});
    const port=(server.address() as AddressInfo).port;
    const r=await fetch(`http://127.0.0.1:${port}/api/admin/role-sync/users/${options.path ?? userId}`,{
      headers:options.cookie===false?{}:{cookie:`pt_session=${token}`},
    });
    return {status:r.status,cache:r.headers.get("cache-control"),body:await r.json() as {userId:string;deploymentCount:number;status?:string;jobs:Array<{deploymentUuid:string;status:string;hasUnresolvedAttempt:boolean}>}};
  } finally {await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));}
}

test("fresh matching observations are SYNCED, including revoked permissions",()=>{
  assert.equal(classifyStatus(baseline,now),"SYNCED");
  assert.equal(classifyStatus({...baseline,desiredAuthorized:false,observedAuthorized:false},now),"SYNCED");
});
test("stale, future-dated, incomplete and invalid observations are never SYNCED",()=>{
  for(const checkedAt of [new Date(now.getTime()-60_001),new Date(now.getTime()+1),null,new Date(NaN)])
    assert.equal(classifyStatus({...baseline,checkedAt},now),"STALE");
  assert.equal(classifyStatus({...baseline,observedBlockHash:null},now),"STALE");
  assert.equal(classifyStatus({...baseline,observedBlockNumber:null},now),"STALE");
  assert.equal(classifyStatus({...baseline,observedAuthorized:null},now),"STALE");
  assert.equal(classifyStatus({...baseline,checkedAt:new Date(now.getTime()-60_000)},now),"SYNCED");
});
test("pending, retry, missing jobs and changed decisions are distinguished",()=>{
  assert.equal(classifyStatus({...baseline,storedStatus:"PENDING"},now),"PENDING");
  assert.equal(classifyStatus({...baseline,storedStatus:"RETRY"},now),"RETRY");
  assert.equal(classifyStatus({...baseline,storedStatus:null},now),"UNAVAILABLE");
  assert.equal(classifyStatus({...baseline,desiredAuthorized:false},now),"PENDING");
  assert.equal(classifyStatus({...baseline,hasUnresolvedAttempt:true},now),"PENDING");
});
test("unauthenticated requests are rejected before registry access",async()=>{
  const r=await request(fakePool(),{cookie:false,deps:deps({loadRegistry:async()=>{assert.fail("must not access registry");}})});
  assert.equal(r.status,401);assert.equal(r.cache,"no-store");
});
test("expired sessions are rejected",async()=>{assert.equal((await request(fakePool({expired:true}))).status,401);});
test("customers and organizers cannot view administrative synchronization",async()=>{
  for(const roles of [["CUSTOMER"],["CUSTOMER","ORGANIZER"]]) {
    const r=await request(fakePool({roles}),{deps:deps({loadRegistry:async()=>{assert.fail("must not access registry");}})});
    assert.equal(r.status,403);
  }
});
test("session database failure is sanitized and returns 503",async()=>{
  const r=await request(fakePool({sessionError:true}));
  assert.equal(r.status,503);assert.equal(r.body.status,"UNAVAILABLE");assert(!JSON.stringify(r.body).includes("private database details"));
});
test("invalid user identifiers are rejected",async()=>{assert.equal((await request(fakePool(),{path:"invalid"})).status,400);});
test("unknown users return 404, existing users without wallets return empty jobs",async()=>{
  assert.equal((await request(fakePool({targetRows:[]}))).status,404);
  const r=await request(fakePool({targetRows:[{...baseline,walletAddress:null,deploymentUuid:null,asOf:now}]}));
  assert.equal(r.status,200);assert.deepEqual(r.body.jobs,[]);assert.equal(r.body.deploymentCount,4);
});
test("administrator receives exactly four independent current deployment jobs",async()=>{
  let blockReads=0;let snapshotChecked=false;
  const r=await request(fakePool(),{deps:deps({canonicalBlock:async()=>{blockReads++;return blockHash;},loadRegistry:async()=>({rows:deployments,assertCurrent:async()=>{snapshotChecked=true;}})})});
  assert.equal(r.status,200);assert.equal(r.cache,"no-store");assert.equal(r.body.userId,userId);
  assert.equal(r.body.jobs.length,4);assert.equal(new Set(r.body.jobs.map((j:{deploymentUuid:string})=>j.deploymentUuid)).size,4);
  assert(r.body.jobs.every((j:{status:string})=>j.status==="SYNCED"));
  assert.equal(blockReads,1);assert(snapshotChecked);
});
test("missing jobs and unresolved transaction attempts are visible, not hidden",async()=>{
  const r=rows();
  const result=await request(fakePool({targetRows:[{...r[0],storedStatus:null,checkedAt:null,observedAuthorized:null,observedBlockNumber:null,observedBlockHash:null},{...r[1],hasUnresolvedAttempt:true},r[2],r[3]]}));
  assert.equal(result.status,200);
  const byId=new Map<string,{status:string;hasUnresolvedAttempt:boolean}>(result.body.jobs.map((j:{deploymentUuid:string;status:string;hasUnresolvedAttempt:boolean})=>[j.deploymentUuid,j]));
  assert.equal(byId.get(r[0].deploymentUuid)?.status,"UNAVAILABLE");
  assert.equal(byId.get(r[1].deploymentUuid)?.status,"PENDING");
  assert.equal(byId.get(r[1].deploymentUuid)?.hasUnresolvedAttempt,true);
});
test("canonical observation mismatch or RPC block-read failure marks observations stale",async()=>{
  for(const canonicalBlock of [async()=>`0x${"cd".repeat(32)}`,async()=>{throw new Error("RPC offline");}]) {
    const r=await request(fakePool(),{deps:deps({canonicalBlock})});
    assert.equal(r.status,200);assert(r.body.jobs.every((j:{status:string})=>j.status==="STALE"));
  }
});
test("current registry failure is sanitized and returns 503 without stale jobs",async()=>{
  const r=await request(fakePool(),{deps:deps({loadRegistry:async()=>{throw new Error("private manifest path");}})});
  assert.equal(r.status,503);assert.equal(r.body.status,"UNAVAILABLE");assert.equal(r.body.jobs,undefined);assert(!JSON.stringify(r.body).includes("private manifest path"));
});
test("historical or incomplete deployment sets cannot produce a successful response",async()=>{
  const r=await request(fakePool(),{deps:deps({loadRegistry:async()=>({rows:deployments.slice(0,3),assertCurrent:async()=>{}})})});
  assert.equal(r.status,503);
  const historical={...rows()[0],deploymentUuid:"00000000-0000-4000-8000-000000000099"};
  assert.equal((await request(fakePool({targetRows:[historical,...rows().slice(1)]}))).status,503);
});
test("a changed verification snapshot rejects the whole status response",async()=>{
  const r=await request(fakePool(),{deps:deps({loadRegistry:async()=>({rows:deployments,assertCurrent:async()=>{throw new Error("changed chain");}})})});
  assert.equal(r.status,503);assert.equal(r.body.jobs,undefined);
});
test("multiple wallets have four jobs each and duplicate jobs fail closed",async()=>{
  const second=rows().map(r=>({...r,walletAddress:"0x000000000000000000000000000000000000002b"}));
  const r=await request(fakePool({targetRows:[...rows(),...second]}));
  assert.equal(r.status,200);assert.equal(r.body.jobs.length,8);
  assert.equal((await request(fakePool({targetRows:[...rows().slice(0,3),rows()[0]]}))).status,503);
});
// Opt-in real SQL/RPC read test. No sessions or roles are created, no writes.
test("live status query against current deployments and an existing wallet",{skip:process.env.RUN_ROLE_SYNC_STATUS_LIVE_TESTS!=="true"},async()=>{
  assert.equal(process.env.PGHOST,"127.0.0.1","Live status test requires the local database");
  assert.equal(process.env.PGDATABASE,"proleticket","Live status test requires the local prototype database");
  const pool=new pg.Pool();
  try {
    const result=await pool.query<{user_id:string}>("SELECT user_id FROM wallet_links ORDER BY address LIMIT 1");
    assert(result.rows[0],"Register a local wallet before the live test");
    const status=await readRoleSyncStatus(pool,result.rows[0].user_id);
    assert(status);assert.equal(status.deploymentCount,4);assert(status.jobs.length>=4);assert.equal(status.jobs.length%4,0);
  } finally {await pool.end();}
});
