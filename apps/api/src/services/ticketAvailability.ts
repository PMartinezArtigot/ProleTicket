import type { PoolClient } from 'pg';
import { zeroHash } from 'viem';
import type { Hex } from 'viem';
import { publicClient } from '../blockchain/client.js';
import { assertVersionSnapshots } from '../blockchain/deploymentRegistry.js';
import type { VerifiedTicketRegistry } from '../blockchain/ticketDeploymentRegistry.js';
import { createTicketAdapter } from '../blockchain/ticketAdapter.js';
import { EventError, eventPolicy, categoryPolicy, canonical, verifyV2Transaction, same, seatKey } from '../blockchain/eventTransactionsV2.js';
import type { EventV2, CategoryRow, VerifiedRegistry } from '../blockchain/eventTransactionsV2.js';
import { readSeatV2 } from '../blockchain/eventManagerV2.js';
export const HOLD_SECONDS=300;
export const MAX_ACTIVE_PER_EVENT=4n;
export interface Selection {eventId:string;categoryId:string;seatId?:string}
interface Seat {id:string;seat_key:Hex;section_code:string;row_label:string;seat_label:string;registration_confirmed:boolean;registration_block_number:string;registration_block_hash:Hex}
export function remaining(capacity:bigint,issued:bigint,reserved:bigint):bigint {
 if(capacity<0n||issued<0n||reserved<0n||issued>capacity) throw new Error('Invalid inventory counts');
 const n=capacity-issued-reserved; return n>0n?n:0n;
}
export function minimum(a:bigint,b:bigint){return a<b?a:b;}
export async function assertCurrent(v:VerifiedTicketRegistry){
 await assertVersionSnapshots(v.versions);
 const head=await publicClient.getBlock({blockTag:'latest'});
 if(head.number!==v.versions.v2.blockNumber||!same(head.hash,v.versions.v2.blockHash)) throw new EventError(503,'Blockchain advanced during inventory verification; retry');
 return head.timestamp;
}
export async function lockEvent(db:PoolClient,id:string){
 const e=(await db.query<EventV2>('SELECT * FROM events WHERE id=$1 AND contract_version=2 FOR UPDATE',[id])).rows[0];
 if(!e)throw new EventError(404,'Event not found'); return e;
}
export async function verifySelection(db:PoolClient,v:VerifiedTicketRegistry,e:EventV2,s:Selection,excludeOrderId?:string){
 const registry:VerifiedRegistry={...v.versions,rows:v.managers};
 const time=await assertCurrent(v);
 if(!e.event_id||!e.publication_tx_hash||!v.managers.some(d=>d.id===e.deployment_uuid&&d.contract_version===2)) throw new EventError(404,'Current published event not found');
 const p=await eventPolicy(e,registry);
 if(!p||p.status!=='PUBLISHED'||p.missingSeatCount!=='0'||!p.eligibility.primarySaleOpen||time>=BigInt(e.config.saleEndsAt)) throw new EventError(409,'Primary sale is not open');
 const proof=await verifyV2Transaction({kind:'PUBLISH',event:e},e.publication_tx_hash,registry);
 if(proof.status!=='CONFIRMED'||proof.onchainId!==e.event_id||proof.blockNumber!==e.publication_block_number||!same(proof.blockHash,e.publication_block_hash)) throw new EventError(503,'Publication verification failed');
 const c=(await db.query<CategoryRow>('SELECT * FROM ticket_categories WHERE id=$1 AND event_uuid=$2',[s.categoryId,e.id])).rows[0];
 if(!c||!c.category_id||!c.creation_tx_hash)throw new EventError(404,'Category not found');
 const cp=await categoryPolicy(e,c,registry);
 if(!cp.inventoryComplete)throw new EventError(503,'Category inventory incomplete');
 if(!c.assigned_seating&&s.seatId)throw new EventError(400,'General admission does not accept a seat');
 const adapter=createTicketAdapter(v,e.deployment_uuid);
 const counts=await adapter.getIssuedCounts(BigInt(e.event_id),BigInt(c.category_id));
 let seat:Seat|null=null; let minted=false;
 if(s.seatId){
   seat=(await db.query<Seat>('SELECT * FROM event_seat_inventory WHERE id=$1 AND event_uuid=$2 AND category_uuid=$3 AND registration_confirmed',[s.seatId,e.id,c.id])).rows[0]??null;
   if(!seat)throw new EventError(404,'Registered seat not found');
   await canonical(registry,seat.registration_block_number,seat.registration_block_hash);
   if(!same(seatKey(seat.section_code,seat.row_label,seat.seat_label),seat.seat_key))throw new EventError(503,'Seat identity mismatch');
   const check=await readSeatV2(registry.v2,e.variant,BigInt(e.event_id),BigInt(c.category_id),seat.seat_key);
   if(!check?.validInventoryMember||check.registeredCategoryId!==c.category_id)throw new EventError(503,'Seat membership mismatch');
   minted=(await adapter.getSeatTicket(BigInt(e.event_id),seat.seat_key))!==null;
 }
 const {rows:[clock]}=await db.query<{now:Date}>('SELECT clock_timestamp() AS now');
 const now=clock.now;
 if(now.getTime()>=Number(e.config.saleEndsAt)*1000)throw new EventError(409,'Primary sale is not open');
 const {rows:[holds]}=await db.query<{event:string;category:string;seat:string}>(`SELECT count(*) AS event,count(*) FILTER(WHERE category_uuid=$2) AS category,count(*) FILTER(WHERE seat_uuid=$3::uuid) AS seat FROM primary_orders WHERE event_uuid=$1 AND (status='PAYMENT_AUTHORIZED' OR (status='RESERVED' AND expires_at>$4)) AND ($5::uuid IS NULL OR id<>$5)`,[e.id,c.id,s.seatId??null,now,excludeOrderId??null]);
 const eventRemaining=remaining(BigInt(e.config.maxSupply),counts.event,BigInt(holds.event));
 const categoryRemaining=remaining(BigInt(c.max_supply),counts.category,BigInt(holds.category));
 const available=minimum(eventRemaining,categoryRemaining);
 await assertCurrent(v);
 return {e,c,seat,adapter,now,eventRemaining,categoryRemaining,available,seatAvailable:seat?!minted&&BigInt(holds.seat)===0n&&available>0n:null,seatKey:seat?.seat_key??zeroHash};
}
