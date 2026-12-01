import type { Pool,PoolClient } from 'pg';
import { parseAbiItem,parseEventLogs,zeroHash } from 'viem';
import type { Hex,Address } from 'viem';
import { publicClient } from '../blockchain/client.js';
import { verifiedTicketRegistry } from '../blockchain/ticketDeploymentRegistry.js';
import type { VerifiedTicketRegistry } from '../blockchain/ticketDeploymentRegistry.js';
import { createTicketAdapter,ticketAbi } from '../blockchain/ticketAdapter.js';
import { readEventV2 } from '../blockchain/eventManagerV2.js';
import { EventError,same } from '../blockchain/eventTransactionsV2.js';
import { assertCurrent } from './ticketAvailability.js';
import { readSession } from '../auth/session.js';
import type { AuthenticatedUser } from '../auth/session.js';
import { originalHolder,assistanceEditable,supportMask,supportSelections,nextAssistanceRevision } from './myTicketPolicy.js';

const PAGE_SIZE=10;
const resaleEvent=parseAbiItem('event TicketResold(bytes32 indexed orderHash,uint256 indexed tokenId,address indexed seller,address buyer,uint256 priceMinor)');
interface Row {
 id:string;event_uuid:string;category_uuid:string;customer_wallet:Address;order_hash:Hex;event_id:string;category_id:string;seat_key:Hex;face_value_minor:string;ticket_deployment_uuid:string;manager_uuid:string;
 token_id:string;transaction_hash:Hex;receipt_block_number:string;receipt_block_hash:Hex;log_index:number;
 title:string;venue:string;category_name:string;resale_cap:string;benefits_mask:number;section_code:string|null;row_label:string|null;seat_label:string|null;wheelchair_accessible:boolean|null;companion_seat:boolean|null;seat_confirmed:boolean|null;registered_key:Hex|null;
 management_fee_minor:string;total_minor:string;
}
const select=`SELECT o.id,o.event_uuid,o.category_uuid,o.customer_wallet,o.order_hash,o.event_id::text,o.category_id::text,o.seat_key,o.face_value_minor::text,o.ticket_deployment_uuid,t.manager_deployment_uuid AS manager_uuid,
 i.token_id::text,i.transaction_hash,i.receipt_block_number::text,i.receipt_block_hash,i.log_index,
 e.title,e.venue,c.name AS category_name,c.max_resale_price_minor::text AS resale_cap,c.benefits_mask,
 s.section_code,s.row_label,s.seat_label,s.wheelchair_accessible,s.companion_seat,s.registration_confirmed AS seat_confirmed,s.seat_key AS registered_key,
 q.management_fee_minor::text,q.total_minor::text
 FROM primary_orders o JOIN primary_issuance_attempts i ON i.order_uuid=o.id AND i.status='CONFIRMED' AND i.ticket_deployment_uuid=o.ticket_deployment_uuid
 JOIN ticket_deployments t ON t.id=o.ticket_deployment_uuid JOIN events e ON e.id=o.event_uuid AND e.deployment_uuid=t.manager_deployment_uuid
 JOIN ticket_categories c ON c.id=o.category_uuid AND c.event_uuid=e.id
 JOIN primary_mock_payments p ON p.order_uuid=o.id JOIN primary_fee_quotes q ON q.id=p.quote_uuid
 LEFT JOIN event_seat_inventory s ON s.id=o.seat_uuid AND s.event_uuid=e.id AND s.category_uuid=c.id
 WHERE o.status='ISSUED' AND o.customer_user_id=$1 AND o.customer_wallet=$2 AND o.ticket_deployment_uuid=ANY($3::uuid[])`;
async function recheck(db:Pool|PoolClient,a:AuthenticatedUser,token:unknown){
 const current=await readSession(db,token);
 if(!current||current.userId!==a.userId||!same(current.address,a.address)||current.chainId!==31337||!current.roles.includes('CUSTOMER'))throw new EventError(401,'Session changed or expired');
}
function proof(ok:unknown):asserts ok {if(!ok)throw new EventError(503,'Ticket evidence could not be verified');}
async function verify(v:VerifiedTicketRegistry,r:Row,actor:AuthenticatedUser){
 const adapter=createTicketAdapter(v,r.manager_uuid);proof(adapter.deployment.id===r.ticket_deployment_uuid);
 const id=BigInt(r.token_id);const ticket=await adapter.getTicket(id);proof(ticket);
 // No assistance read before native ownership and initial ownership generation checks.
 if(!same(ticket.holder,actor.address))return null;
 const block=BigInt(r.receipt_block_number);proof(block>=BigInt(adapter.deployment.deployment_block_number)&&block<=adapter.blockNumber);
 const receipt=await publicClient.getTransactionReceipt({hash:r.transaction_hash});
 const canonical=await publicClient.getBlock({blockNumber:block});
 proof(receipt.status==='success'&&same(receipt.transactionHash,r.transaction_hash)&&same(receipt.to,adapter.deployment.contract_address)&&receipt.blockNumber===block&&same(receipt.blockHash,r.receipt_block_hash)&&same(canonical.hash,r.receipt_block_hash));
 const logs=parseEventLogs({abi:ticketAbi,eventName:'TicketIssued',logs:receipt.logs.filter(l=>same(l.address,adapter.deployment.contract_address)),strict:true});
 proof(logs.length===1);const log=logs[0];
 proof(log.logIndex===r.log_index&&same(log.args.orderHash,r.order_hash)&&log.args.tokenId===id&&log.args.eventId===BigInt(r.event_id)&&log.args.categoryId===BigInt(r.category_id)&&same(log.args.recipient,actor.address)&&same(log.args.seatKey,r.seat_key));
 const resales=await publicClient.getLogs({address:adapter.deployment.contract_address,event:resaleEvent,args:{tokenId:id},fromBlock:block,toBlock:adapter.blockNumber,strict:true});
 if(!originalHolder(ticket.holder,actor.address,resales.length))return null;
 proof(await adapter.getOrderToken(r.order_hash)===id);
 proof(ticket.eventId===BigInt(r.event_id)&&ticket.categoryId===BigInt(r.category_id)&&same(ticket.seatKey,r.seat_key)&&ticket.faceValueMinor===BigInt(r.face_value_minor)&&ticket.maxResalePriceMinor===BigInt(r.resale_cap)&&ticket.benefitsMask===BigInt(r.benefits_mask));
 const assigned=!same(ticket.seatKey,zeroHash);proof(!assigned||(r.seat_confirmed&&same(r.registered_key,ticket.seatKey)&&r.section_code&&r.row_label&&r.seat_label));
 const event=await readEventV2(v.versions.v2,adapter.deployment.variant,ticket.eventId);proof(event&&event.status!=='DRAFT');
 return {ticket,event,adapter,seat:assigned?{section:r.section_code!,row:r.row_label!,label:r.seat_label!,accessible:!!r.wheelchair_accessible,companion:!!r.companion_seat}:null};
}
async function preference(db:Pool|PoolClient,id:string){return (await db.query<{assistance_mask:number;revision:number}>('SELECT assistance_mask,revision FROM primary_ticket_assistance WHERE order_uuid=$1',[id])).rows[0]??{assistance_mask:0,revision:0};}
async function wall(db:Pool|PoolClient){return BigInt((await db.query<{seconds:string}>('SELECT floor(extract(epoch FROM clock_timestamp()))::bigint::text AS seconds')).rows[0].seconds);}
export async function listMyTickets(pool:Pool,a:AuthenticatedUser,token:unknown,after?:string){
 await recheck(pool,a,token);const v=await verifiedTicketRegistry(pool);const time=await assertCurrent(v);
 const rows=(await pool.query<Row>(`${select} AND ($4::uuid IS NULL OR o.id>$4::uuid) ORDER BY o.id LIMIT ${PAGE_SIZE+1}`,[a.userId,a.address.toLowerCase(),v.tickets.map(t=>t.id),after??null])).rows;
 const page=rows.slice(0,PAGE_SIZE);const tickets=[];
 for(const row of page){const p=await verify(v,row,a);if(!p)continue;
  const canEdit=assistanceEditable(p.event.status,BigInt(p.event.config.admissionEndsAt),time,await wall(pool));
  const pref=canEdit?await preference(pool,row.id):null;
  tickets.push({orderId:row.id,eventId:row.event_uuid,title:row.title,venue:row.venue,category:row.category_name,variant:p.adapter.deployment.variant,contractAddress:p.adapter.deployment.contract_address,tokenId:row.token_id,transactionHash:row.transaction_hash,
   state:p.ticket.state,eventStatus:p.event.status,redeemed:p.ticket.redeemed,admissionStartsAt:p.event.config.admissionStartsAt,admissionEndsAt:p.event.config.admissionEndsAt,seat:p.seat,
   faceValueMinor:row.face_value_minor,maxResalePriceMinor:row.resale_cap,managementFeeMinor:row.management_fee_minor,totalMinor:row.total_minor,benefitsMask:Number(p.ticket.benefitsMask),consumedBenefitsMask:Number(p.ticket.consumedBenefitsMask),
   assistance:pref?{selections:supportSelections(pref.assistance_mask),revision:pref.revision}:null,canEditAssistance:canEdit});
 }
 await assertCurrent(v);await recheck(pool,a,token);
 return {tickets,nextCursor:rows.length>PAGE_SIZE?page[page.length-1].id:null,verifiedBlock:v.versions.v2.blockNumber.toString(),verifiedBlockHash:v.versions.v2.blockHash};
}
export async function updateAssistance(pool:Pool,a:AuthenticatedUser,token:unknown,id:string,selections:number[],expectedRevision:number){
 const mask=supportMask(selections);await recheck(pool,a,token);const v=await verifiedTicketRegistry(pool);
 const db=await pool.connect();try{await db.query('BEGIN');await db.query("SET LOCAL lock_timeout='5s'");
  const locked=await db.query("SELECT id FROM primary_orders WHERE id=$1 AND customer_user_id=$2 AND customer_wallet=$3 AND status='ISSUED' FOR UPDATE",[id,a.userId,a.address.toLowerCase()]);
  if(!locked.rowCount)throw new EventError(404,'Ticket not found');
  const row=(await db.query<Row>(`${select} AND o.id=$4`,[a.userId,a.address.toLowerCase(),v.tickets.map(t=>t.id),id])).rows[0];if(!row)throw new EventError(404,'Current ticket not found');
  const p=await verify(v,row,a);if(!p)throw new EventError(404,'Current ticket not found');
  const time=await assertCurrent(v);if(!assistanceEditable(p.event.status,BigInt(p.event.config.admissionEndsAt),time,await wall(db)))throw new EventError(409,'Assistance editing is closed for this event');
  const old=await preference(db,id);let revision:number;try{revision=nextAssistanceRevision(old.revision,expectedRevision,mask);}catch{throw new EventError(409,'Assistance changed; reload your ticket');}
  if(old.revision===0&&revision===1)await db.query('INSERT INTO primary_ticket_assistance(order_uuid,assistance_mask) VALUES($1,$2)',[id,mask]);
  else if(old.revision!==0)await db.query('UPDATE primary_ticket_assistance SET assistance_mask=$2,revision=$3 WHERE order_uuid=$1',[id,mask,revision]);
  await assertCurrent(v);await recheck(db,a,token);if(!assistanceEditable(p.event.status,BigInt(p.event.config.admissionEndsAt),time,await wall(db)))throw new EventError(409,'Assistance editing is closed for this event');
  await db.query('COMMIT');return {revision};
 }catch(e){await db.query('ROLLBACK');throw e;}finally{db.release();}
}
