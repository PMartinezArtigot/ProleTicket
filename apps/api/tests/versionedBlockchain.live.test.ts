import "dotenv/config";
import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { verifiedRegistry } from "../src/blockchain/deploymentRegistry.js";
import { publicClient } from "../src/blockchain/client.js";
import { roleReadAbi } from "../src/blockchain/deploymentsV2.js";
import { readEventV2, readCategoryV2, readSeatV2 } from "../src/blockchain/eventManagerV2.js";
import { getAddress, zeroHash } from "viem";

test("live registry and both v2 read services (no writes)", {skip:process.env.RUN_VERSIONED_LIVE_TESTS!=="true"}, async()=>{
  const pool=new pg.Pool();
  try {
    const v=await verifiedRegistry(pool);
    assert.equal(v.rows.length,4);
    assert.equal(new Set(v.rows.map(d=>d.contract_address)).size,4);
    for(const d of v.v2.manifest.deployments){
      const count=await publicClient.readContract({address:getAddress(d.address),abi:roleReadAbi,functionName:"eventCount",blockNumber:v.v2.blockNumber});
      assert.equal(await readEventV2(v.v2,d.variant,count+1n),null);
      assert.equal(await readCategoryV2(v.v2,d.variant,count+1n,1n),null);
      assert.equal(await readSeatV2(v.v2,d.variant,count+1n,1n,zeroHash),null);
      if(count>0n){const event=await readEventV2(v.v2,d.variant,1n);assert(event);assert.equal(event.contractVersion,2);if(BigInt(event.categoryCount)>0n){const category=await readCategoryV2(v.v2,d.variant,1n,1n);assert(category);const seat=await readSeatV2(v.v2,d.variant,1n,1n,zeroHash);assert(seat);assert.equal(seat.validInventoryMember,!category.assignedSeating);}}
    }
  } finally {await pool.end();}
});
