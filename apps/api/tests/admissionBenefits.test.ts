import { test } from "node:test";
import assert from "node:assert/strict";
import { assertOperation, createChallengeSchema, digestOf } from "../src/blockchain/admissionCredentialPolicy.js";
import { readVerifiedEntryAssistance } from "../src/services/myTickets.js";
import type { PoolClient } from "pg";
import type { Address, Hex } from "viem";
const id = "10000000-0000-4000-8000-000000000001";
const owner = {userId:id,address:"0x0000000000000000000000000000000000000001" as Address};
test("allow only entry and six known singleton benefits", () => {
  for (const bit of [0,1,2,4,8,16,32])
    assert.equal(createChallengeSchema.safeParse({eventUuid:id,benefitBit:bit}).success,true);
  for (const bit of [-1,3,7,64,128,0.5,"1",null,true])
    assert.equal(createChallengeSchema.safeParse({eventUuid:id,benefitBit:bit}).success,false);
  assert.equal(createChallengeSchema.safeParse({eventUuid:id,benefitBit:1,assistanceSelections:[2]}).success,false);
});
test("entry and VIP consumption require disjoint lifecycle state and exact entitlement", () => {
  assert.doesNotThrow(() => assertOperation(0n,"ISSUED",0n,0n));
  assert.doesNotThrow(() => assertOperation(4n,"REDEEMED",5n,1n));
  for (const [bit,state,mask,used] of [
    [0n,"REDEEMED",1n,0n], [1n,"ISSUED",1n,0n], [1n,"EVENT_CANCELLED",1n,0n],
    [1n,"REDEEMED",2n,0n], [1n,"REDEEMED",1n,1n], [3n,"REDEEMED",3n,0n],
    [64n,"REDEEMED",64n,0n], [-1n,"REDEEMED",127n,0n],
  ] as const) assert.throws(() => assertOperation(bit,state,mask,used));
});
test("operation binds the digest to the actual benefit bit", () => {
  const hex = ("0x"+"ab".repeat(32)) as Hex;
  const a = (n: number) => ("0x"+n.toString(16).padStart(40,"0")) as Address;
  const binding = {controller:a(2),ticket:a(3),deploymentKey:hex};
  const credential={eventId:1n,tokenId:1n,holder:a(4),scanner:a(5),challenge:hex,
    benefitBit:0n,issuedAt:100n,deadline:190n};
  const all=[0n,1n,2n,4n,8n,16n,32n].map(bit=>digestOf(binding,{...credential,benefitBit:bit}));
  assert.equal(new Set(all).size,all.length);
});
test("private assistance looks up only the verified ownership generation, with no inherited primary requests", async () => {
  const queries: Array<{sql:string; params:unknown[]}>=[];
  const reserve="10000000-0000-4000-8000-000000000002";
  const db={async query(sql:string,params:unknown[]){
    queries.push({sql,params});
    return {rows:sql.includes("current_ticket_ownership") ? [{generation:"2",reservation_uuid:reserve}]
      : [{assistance_mask:5,revision:2}]};
  }} as unknown as PoolClient;
  assert.deepEqual(await readVerifiedEntryAssistance(db,id,owner,"2"),[1,4]);
  assert.ok(queries.every(q=>!q.sql.includes("primary_ticket_assistance")));
  assert.deepEqual(queries.at(-1)?.params,[reserve]);
  assert.equal(queries[0].params[1],owner.userId);
  queries.length=0;
  await assert.rejects(readVerifiedEntryAssistance(db,id,owner,"0"));
  assert.equal(queries.length,1,"stale generation must fail before reading support");
});
test("private assistance absent means no request rather than historical fallback", async () => {
  const db={async query(sql:string){
    return {rows:sql.includes("current_ticket_ownership") ? [{generation:"0",reservation_uuid:null}] : []};
  }} as unknown as PoolClient;
  assert.deepEqual(await readVerifiedEntryAssistance(db,id,owner,"0"),[]);
});
