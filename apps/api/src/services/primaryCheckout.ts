import type { Pool,PoolClient } from 'pg';
import type { Address,Hex } from 'viem';
import { getAddress,keccak256,toHex,parseAbi } from 'viem';
import { publicClient } from '../blockchain/client.js';
import { verifiedTicketRegistry } from '../blockchain/ticketDeploymentRegistry.js';
import type { VerifiedTicketRegistry } from '../blockchain/ticketDeploymentRegistry.js';
import { EventError,same } from '../blockchain/eventTransactionsV2.js';
import { readSession } from '../auth/session.js';
import type { AuthenticatedUser } from '../auth/session.js';
import { assertCurrent,lockEvent,verifySelection } from './ticketAvailability.js';
import { calculateFee,feeConfig,quoteExpiry,assistanceMask } from './managementFees.js';
interface Order {id:string;customer_wallet:Address;order_hash:Hex;event_uuid:string;category_uuid:string;seat_uuid:string|null;ticket_deployment_uuid:string;event_id:string;category_id:string;seat_key:Hex;face_value_minor:string;status:string;expires_at:Date;effective_status:string}
interface Quote {id:string;order_uuid:string;face_value_minor:string;gas_units:string;gas_price_wei:string;eth_eur_minor:string;buffer_bps:number;admin_minor:string;gas_fee_minor:string;management_fee_minor:string;total_minor:string;estimation_mode:'BUDGET'|'LIVE';block_number:string;block_hash:Hex;created_at:Date;expires_at:Date}
const roleAbi=parseAbi(['function hasRole(bytes32,address) view returns (bool)']);
const projection="*, CASE WHEN status='RESERVED' AND expires_at<=clock_timestamp() THEN 'EXPIRED' ELSE status END AS effective_status";
export function assertMockEnabled(){if(process.env.NODE_ENV!=='development'||process.env.MOCK_PAYMENTS_ONLY!=='true'||(process.env.LOCAL_RPC_URL??'http://127.0.0.1:8545')!=='http://127.0.0.1:8545')throw new EventError(503,'Mock checkout requires local development and MOCK_PAYMENTS_ONLY=true');}
async function owned(db:Pool|PoolClient,a:AuthenticatedUser,id:string,lock=false){const o=(await db.query<Order>(`SELECT ${projection} FROM primary_orders WHERE id=$1 AND customer_user_id=$2 AND customer_wallet=$3${lock?' FOR UPDATE':''}`,[id,a.userId,a.address.toLowerCase()])).rows[0];if(!o)throw new EventError(404,'Order not found');return o;}
async function recheck(db:Pool|PoolClient,a:AuthenticatedUser,token:unknown){const u=await readSession(db,token);if(!u||u.userId!==a.userId||!same(u.address,a.address)||u.chainId!==31337)throw new EventError(401,'Session changed or expired');if(!u.roles.includes('CUSTOMER'))throw new EventError(403,'Customer role required');}
async function tx<T>(pool:Pool,fn:(db:PoolClient)=>Promise<T>){const db=await pool.connect();try{await db.query('BEGIN');await db.query("SET LOCAL lock_timeout='5s'");const out=await fn(db);await db.query('COMMIT');return out;}catch(e){await db.query('ROLLBACK');throw e;}finally{db.release();}}
function quoteView(q:Quote){return {id:q.id,faceValueMinor:q.face_value_minor,gasUnits:q.gas_units,gasPriceWei:q.gas_price_wei,simulatedEthEurMinor:q.eth_eur_minor,bufferBps:q.buffer_bps,gasFeeMinor:q.gas_fee_minor,adminFeeMinor:q.admin_minor,managementFeeMinor:q.management_fee_minor,totalMinor:q.total_minor,estimationMode:q.estimation_mode,expiresAt:q.expires_at,currency:'EUR'};}
async function payment(db:Pool|PoolClient,id:string){return (await db.query<Quote & {authorized_at:Date;assistance_requested:boolean}>(`SELECT q.*, p.authorized_at, EXISTS(SELECT 1 FROM primary_pending_assistance a WHERE a.order_uuid=p.order_uuid) AS assistance_requested FROM primary_mock_payments p JOIN primary_fee_quotes q ON q.id=p.quote_uuid WHERE p.order_uuid=$1`,[id])).rows[0];}
async function paymentView(db:Pool|PoolClient,o:Order){const p=await payment(db,o.id);if(!p)throw new EventError(503,'Authorization evidence unavailable');return {id:o.id,status:'PAYMENT_AUTHORIZED' as const,quote:quoteView(p),authorizedAt:p.authorized_at,assistanceRequested:p.assistance_requested,ticketIssued:false};}
export async function checkoutStatus(pool:Pool,a:AuthenticatedUser,id:string){const o=await owned(pool,a,id);const details=(await pool.query<{event_title:string;venue:string;category_name:string;seat_label:string|null}>(`SELECT e.title AS event_title,e.venue,c.name AS category_name,CASE WHEN s.id IS NULL THEN NULL ELSE s.section_code || ' / ' || s.row_label || ' / ' || s.seat_label END AS seat_label FROM primary_orders p JOIN events e ON e.id=p.event_uuid JOIN ticket_categories c ON c.id=p.category_uuid LEFT JOIN event_seat_inventory s ON s.id=p.seat_uuid WHERE p.id=$1`,[id])).rows[0];return {eventTitle:details?.event_title,venue:details?.venue,categoryName:details?.category_name,seatLabel:details?.seat_label,id:o.id,eventId:o.event_uuid,categoryId:o.category_uuid,seatId:o.seat_uuid,status:o.effective_status,faceValueMinor:o.face_value_minor,expiresAt:o.expires_at,payment:o.status==='PAYMENT_AUTHORIZED'?await paymentView(pool,o):null};}
async function validateHold(db:PoolClient,v:VerifiedTicketRegistry,o:Order){
 if(o.effective_status!=='RESERVED')throw new EventError(409,'Reservation no longer active');
 const e=await lockEvent(db,o.event_uuid);
 const r=await verifySelection(db,v,e,{eventId:o.event_uuid,categoryId:o.category_uuid,...(o.seat_uuid?{seatId:o.seat_uuid}:{})},o.id);
 if(r.adapter.deployment.id!==o.ticket_deployment_uuid||e.event_id!==o.event_id||r.c.category_id!==o.category_id||r.c.face_value_minor!==o.face_value_minor||!same(r.seatKey,o.seat_key)||r.available===0n||r.seatAvailable===false)throw new EventError(409,'Reserved inventory is no longer eligible');
 if(await r.adapter.getOrderToken(o.order_hash)!==null)throw new EventError(409,'Order already fulfilled on-chain; reconciliation required');
 return r.adapter;
}
export async function createQuote(pool:Pool,a:AuthenticatedUser,token:unknown,id:string){
 assertMockEnabled();await recheck(pool,a,token);const initial=await owned(pool,a,id);const v=await verifiedTicketRegistry(pool);
 return tx(pool,async db=>{await lockEvent(db,initial.event_uuid);const o=await owned(db,a,id,true);await recheck(db,a,token);const adapter=await validateHold(db,v,o);
 const cfg=feeConfig();let gas=cfg.budgetGas;let mode:'BUDGET'|'LIVE'='BUDGET';
 if(process.env.PRIMARY_QUOTE_MINTER){const account=getAddress(process.env.PRIMARY_QUOTE_MINTER);const call=adapter.preparePrimaryMint({orderHash:o.order_hash,recipient:o.customer_wallet,eventId:BigInt(o.event_id),categoryId:BigInt(o.category_id),seatKey:o.seat_key});
 const authorized=await publicClient.readContract({address:call.to,abi:roleAbi,functionName:'hasRole',args:[keccak256(toHex('MINTER_ROLE')),account],blockNumber:adapter.blockNumber});if(!authorized)throw new EventError(503,'Configured quote minter has no MINTER_ROLE');
 gas=await publicClient.estimateGas({account,to:call.to,data:call.data,value:0n});mode='LIVE';}
 const price=await publicClient.getGasPrice();const fee=calculateFee({face:BigInt(o.face_value_minor),gas,price,ethEurMinor:cfg.ethEurMinor,bufferBps:cfg.bufferBps,adminMinor:cfg.adminMinor});
 await assertCurrent(v);await recheck(db,a,token);const now=(await db.query<{now:Date}>('SELECT clock_timestamp() AS now')).rows[0].now;const expiry=quoteExpiry(now,o.expires_at);if(expiry<=now)throw new EventError(409,'Reservation expired');
 const q=(await db.query<Quote>(`INSERT INTO primary_fee_quotes(order_uuid,face_value_minor,gas_units,gas_price_wei,eth_eur_minor,buffer_bps,admin_minor,gas_fee_minor,estimation_mode,block_number,block_hash,created_at,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,[id,o.face_value_minor,gas.toString(),price.toString(),cfg.ethEurMinor.toString(),cfg.bufferBps.toString(),cfg.adminMinor.toString(),fee.gasFee.toString(),mode,adapter.blockNumber.toString(),adapter.blockHash,now,expiry])).rows[0];return quoteView(q);});
}
export async function authorizeMock(pool:Pool,a:AuthenticatedUser,token:unknown,id:string,quoteId:string,scenario:'APPROVE'|'DECLINE',assistance:number[]){
 assertMockEnabled();await recheck(pool,a,token);const initial=await owned(pool,a,id);const mask=assistanceMask(assistance);
 // The order UUID is the authorization idempotency key. A repeat cannot change the accepted quote or assistance.
 async function replay(db:Pool|PoolClient,o:Order){const p=await payment(db,id);if(!p)throw new EventError(503,'Authorization evidence unavailable');if(p.id!==quoteId||scenario!=='APPROVE')throw new EventError(409,'Order already authorized; retrieve its current status');const stored=(await db.query<{assistance_mask:number}>('SELECT assistance_mask FROM primary_pending_assistance WHERE order_uuid=$1',[id])).rows[0]?.assistance_mask??0;if(stored!==mask)throw new EventError(409,'Order already authorized; assistance cannot be changed here');return paymentView(db,o);}
 if(initial.status==='PAYMENT_AUTHORIZED')return replay(pool,initial);
 const v=await verifiedTicketRegistry(pool);
 return tx(pool,async db=>{await lockEvent(db,initial.event_uuid);const o=await owned(db,a,id,true);await recheck(db,a,token);if(o.status==='PAYMENT_AUTHORIZED')return replay(db,o);
 await validateHold(db,v,o);
 const q=(await db.query<Quote>('SELECT * FROM primary_fee_quotes WHERE id=$1 AND order_uuid=$2 AND expires_at>clock_timestamp()',[quoteId,id])).rows[0];if(!q)throw new EventError(409,'Fee quote expired or invalid; obtain a new quote');
 const quotedBlock=await publicClient.getBlock({blockNumber:BigInt(q.block_number)});if(!same(quotedBlock.hash,q.block_hash))throw new EventError(409,'Quote blockchain evidence changed; obtain a new quote');
 // The quote was immutable when presented. A later gas-price change is a platform cost, not a buyer surcharge.
 await assertCurrent(v);await recheck(db,a,token);const now=(await db.query<{now:Date}>('SELECT clock_timestamp() AS now')).rows[0].now;if(now>=q.expires_at||now>=o.expires_at)throw new EventError(409,'Quote or reservation expired');
 if(scenario==='DECLINE')return {id,status:'DECLINED' as const,ticketIssued:false};
 await db.query('INSERT INTO primary_mock_payments(order_uuid,quote_uuid,authorized_at) VALUES($1,$2,$3)',[id,quoteId,now]);
 if(mask)await db.query('INSERT INTO primary_pending_assistance(order_uuid,assistance_mask) VALUES($1,$2)',[id,mask]);
 await db.query("UPDATE primary_orders SET status='PAYMENT_AUTHORIZED' WHERE id=$1",[id]);return paymentView(db,o);});
}
