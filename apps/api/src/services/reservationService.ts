import { CHAIN_ID } from "../blockchain/network.js";
import { randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { readSession } from '../auth/session.js';
import type { AuthenticatedUser } from '../auth/session.js';
import { verifiedTicketRegistry } from '../blockchain/ticketDeploymentRegistry.js';
import { EventError, same } from '../blockchain/eventTransactionsV2.js';
import { assertCurrent, HOLD_SECONDS, MAX_ACTIVE_PER_EVENT, lockEvent, verifySelection } from './ticketAvailability.js';
import type { Selection } from './ticketAvailability.js';
export interface CreateReservation extends Selection {requestKey:string}
interface OrderRow {id:string;customer_user_id:string;customer_wallet:string;request_key:string;order_hash:string;event_uuid:string;category_uuid:string;seat_uuid:string|null;ticket_deployment_uuid:string;face_value_minor:string;status:'RESERVED'|'CANCELLED'|'EXPIRED'|'PAYMENT_AUTHORIZED'|'ISSUED'|'ISSUANCE_FAILED';effective_status:'RESERVED'|'CANCELLED'|'EXPIRED'|'PAYMENT_AUTHORIZED'|'ISSUED'|'ISSUANCE_FAILED';created_at:Date;expires_at:Date;closed_at:Date|null}
const projection="*, CASE WHEN status='RESERVED' AND expires_at<=clock_timestamp() THEN 'EXPIRED' ELSE status END AS effective_status";
export function sameSelection(o:Pick<OrderRow,'customer_wallet'|'event_uuid'|'category_uuid'|'seat_uuid'>,a:Pick<AuthenticatedUser,'address'>,s:Selection){return same(o.customer_wallet,a.address)&&o.event_uuid===s.eventId&&o.category_uuid===s.categoryId&&o.seat_uuid===(s.seatId??null);}
export function expiration(now:Date,saleEndsAt:string){return new Date(Math.min(now.getTime()+HOLD_SECONDS*1000,Number(saleEndsAt)*1000));}
function response(o:OrderRow){return {id:o.id,eventId:o.event_uuid,categoryId:o.category_uuid,seatId:o.seat_uuid,status:o.effective_status,faceValueMinor:o.face_value_minor,currency:'EUR',createdAt:o.created_at,expiresAt:o.expires_at,paymentEnabled:false as const};}
async function recheck(db:Pool|PoolClient,a:AuthenticatedUser,token:unknown){
 const current=await readSession(db,token);
 if(!current||current.userId!==a.userId||!same(current.address,a.address)||current.chainId!==CHAIN_ID)throw new EventError(401,'Session changed or expired');
 if(!current.roles.includes('CUSTOMER'))throw new EventError(403,'Customer role required');
}
async function tx<T>(pool:Pool,fn:(db:PoolClient)=>Promise<T>){const db=await pool.connect();try{await db.query('BEGIN ISOLATION LEVEL READ COMMITTED');await db.query("SET LOCAL lock_timeout='5s'");const out=await fn(db);await db.query('COMMIT');return out;}catch(e){await db.query('ROLLBACK');throw e;}finally{db.release();}}
async function findKey(db:Pool|PoolClient,a:AuthenticatedUser,key:string){return (await db.query<OrderRow>(`SELECT ${projection} FROM primary_orders WHERE customer_user_id=$1 AND request_key=$2`,[a.userId,key])).rows[0];}
function replay(o:OrderRow,a:AuthenticatedUser,s:Selection){if(!sameSelection(o,a,s))throw new EventError(409,'Idempotency key already used for a different selection or wallet');return {created:false,order:response(o)};}
export async function availability(pool:Pool,s:Selection){
 const v=await verifiedTicketRegistry(pool);
 return tx(pool,async db=>{const e=await lockEvent(db,s.eventId);const r=await verifySelection(db,v,e,s);return {eventId:e.id,categoryId:r.c.id,assignedSeating:r.c.assigned_seating,remaining:r.available.toString(),eventRemaining:r.eventRemaining.toString(),categoryRemaining:r.categoryRemaining.toString(),seatId:r.seat?.id??null,seatAvailable:r.seatAvailable,faceValueMinor:r.c.face_value_minor,currency:'EUR',verifiedBlock:r.adapter.blockNumber.toString(),asOf:r.now,paymentEnabled:false};});
}
export async function reserve(pool:Pool,a:AuthenticatedUser,token:unknown,s:CreateReservation){
 await recheck(pool,a,token);
 const previous=await findKey(pool,a,s.requestKey);if(previous)return replay(previous,a,s);
 const v=await verifiedTicketRegistry(pool); // no extra pool connection while holding event lock
 return tx(pool,async db=>{
   const e=await lockEvent(db,s.eventId);
   await recheck(db,a,token);
   const existing=await findKey(db,a,s.requestKey);if(existing)return replay(existing,a,s);
   const r=await verifySelection(db,v,e,s);
   if(r.c.assigned_seating&&!r.seat)throw new EventError(400,'Select an individual seat for this category');
   if(r.available===0n||r.seatAvailable===false)throw new EventError(409,'Ticket or seat is no longer available');
   // The partial unique index cannot use a volatile clock predicate. Materialize expired holds before inserting.
   await db.query("UPDATE primary_orders SET status='EXPIRED',closed_at=$2 WHERE event_uuid=$1 AND status='RESERVED' AND expires_at<=$2",[e.id,r.now]);
   const {rows:[n]}=await db.query<{n:string}>("SELECT count(*) AS n FROM primary_orders WHERE event_uuid=$1 AND customer_user_id=$2 AND (status='PAYMENT_AUTHORIZED' OR (status='RESERVED' AND expires_at>$3))",[e.id,a.userId,r.now]);
   if(BigInt(n.n)>=MAX_ACTIVE_PER_EVENT)throw new EventError(409,'Maximum four active reservations per customer and event');
   const expires=expiration(r.now,e.config.saleEndsAt);
   if(expires.getTime()<=r.now.getTime())throw new EventError(409,'Primary sale is closed');
   await recheck(db,a,token);
   await assertCurrent(v);
   const inserted=await db.query<OrderRow>(`INSERT INTO primary_orders(customer_user_id,customer_wallet,request_key,order_hash,event_uuid,category_uuid,seat_uuid,ticket_deployment_uuid,event_id,category_id,seat_key,face_value_minor,verified_block_number,verified_block_hash,created_at,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) ON CONFLICT(customer_user_id,request_key) DO NOTHING RETURNING ${projection}`,[a.userId,a.address.toLowerCase(),s.requestKey,'0x'+randomBytes(32).toString('hex'),e.id,r.c.id,r.seat?.id??null,r.adapter.deployment.id,e.event_id,r.c.category_id,r.seatKey,r.c.face_value_minor,r.adapter.blockNumber.toString(),r.adapter.blockHash,r.now,expires]);
   if(!inserted.rows[0]){const other=await findKey(db,a,s.requestKey);if(!other)throw new EventError(503,'Reservation retry required');return replay(other,a,s);}
   await assertCurrent(v);
   return {created:true,order:response(inserted.rows[0])};
 });
}
export async function myOrders(pool:Pool,a:AuthenticatedUser,offset:number){
 const result=await pool.query<OrderRow>(`SELECT ${projection} FROM primary_orders WHERE customer_user_id=$1 AND customer_wallet=$2 ORDER BY created_at DESC,id DESC LIMIT 21 OFFSET $3`,[a.userId,a.address.toLowerCase(),offset]);
 return {orders:result.rows.slice(0,20).map(response),nextOffset:result.rows.length>20?offset+20:null};
}
export async function cancelReservation(pool:Pool,a:AuthenticatedUser,token:unknown,id:string){
 return tx(pool,async db=>{
   const params=[id,a.userId,a.address.toLowerCase()];
   const owned=(await db.query<OrderRow>(`SELECT ${projection} FROM primary_orders WHERE id=$1 AND customer_user_id=$2 AND customer_wallet=$3`,params)).rows[0];
   if(!owned)throw new EventError(404,'Order not found');
   await lockEvent(db,owned.event_uuid); // no RPC required to release a hold on a historical chain
   await recheck(db,a,token);
   const updated=(await db.query<OrderRow>(`WITH t AS (SELECT clock_timestamp() AS n) UPDATE primary_orders SET status=CASE WHEN expires_at<=t.n THEN 'EXPIRED' ELSE 'CANCELLED' END,closed_at=t.n FROM t WHERE id=$1 AND customer_user_id=$2 AND customer_wallet=$3 AND status='RESERVED' RETURNING primary_orders.*,status AS effective_status`,params)).rows[0];
   if(updated)return response(updated);
   const row=(await db.query<OrderRow>(`SELECT ${projection} FROM primary_orders WHERE id=$1 AND customer_user_id=$2 AND customer_wallet=$3`,params)).rows[0];
   if(!row)throw new EventError(404,'Order not found');if(['PAYMENT_AUTHORIZED','ISSUED','ISSUANCE_FAILED'].includes(row.status))throw new EventError(409,'Authorized order must be reconciled before cancellation');return response(row);
 });
}
