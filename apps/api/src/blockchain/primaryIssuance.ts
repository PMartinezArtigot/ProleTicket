import { getOperationalGasPrice, estimateOperationalGas, validEffectiveGasPrice } from "./gasPricing.js";
import { sendSignedTransaction, waitForOperationalReceipt } from "./broadcast.js";
import { CHAIN_ID, network, isWorkerEnvironment, requireBroadcast, signerAccount, safeNetworkError } from "./network.js";
import type { Pool, PoolClient } from 'pg';
import { encodeFunctionData, decodeEventLog, getAddress, keccak256, parseAbi, parseTransaction, recoverTransactionAddress, toHex, TransactionReceiptNotFoundError } from 'viem';
import type { Address, Hex, TransactionSerialized } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { publicClient, assertMiningMode } from './client.js';
import { assertAdministratorReady, LOCAL_ADMIN, submitAdministratorCall } from './signer.js';
import { ensure, same } from './deploymentsV2.js';
import { assertVersionSnapshots } from './deploymentRegistry.js';
import { verifiedTicketRegistry } from './ticketDeploymentRegistry.js';
import type { VerifiedTicketRegistry } from './ticketDeploymentRegistry.js';
import { createTicketAdapter, ticketAbi } from './ticketAdapter.js';
import { assertCurrent, lockEvent, verifySelection } from '../services/ticketAvailability.js';
import { bufferedGas, recoveryAction, matchesIssuance } from './issuancePolicy.js';

// Public Hardhat account #5, dedicated to this local worker. Never use on a public network.
export const LOCAL_MINTER = network.accounts.minter;
const MINTER_ROLE = keccak256(toHex('MINTER_ROLE'));
const roleAbi = parseAbi(['function hasRole(bytes32,address) view returns (bool)','function grantRole(bytes32,address)']);
type Account = ReturnType<typeof privateKeyToAccount>;
interface Order {id:string;customer_user_id:string;customer_wallet:Address;order_hash:Hex;event_uuid:string;category_uuid:string;seat_uuid:string|null;ticket_deployment_uuid:string;event_id:string;category_id:string;seat_key:Hex;face_value_minor:string;status:string}
interface Attempt {order_uuid:string;ticket_deployment_uuid:string;deployment_id:string;signer:Address;nonce:string;transaction_hash:Hex;signed_transaction:TransactionSerialized;gas_limit:string;gas_price_wei:string;status:string}
export function assertIssuanceEnabled(){requireBroadcast();ensure(isWorkerEnvironment()&&process.env.MOCK_PAYMENTS_ONLY==='true'&&process.env.PRIMARY_ISSUANCE_ENABLED==='true','Primary issuance requires explicit selected-network opt-in');}
export function localMinter():Account{
 assertIssuanceEnabled();return signerAccount('minter',process.env.PRIMARY_RELAYER_PRIVATE_KEY,'PRIMARY_RELAYER_PRIVATE_KEY');
}
async function tx<T>(db:PoolClient,fn:()=>Promise<T>):Promise<T>{await db.query('BEGIN');try{await db.query("SET LOCAL lock_timeout='5s'");const out=await fn();await db.query('COMMIT');return out;}catch(e){await db.query('ROLLBACK');throw e;}}
async function getOrder(db:PoolClient,id:string,lock=false){const o=(await db.query<Order>(`SELECT * FROM primary_orders WHERE id=$1${lock?' FOR UPDATE':''}`,[id])).rows[0];ensure(o&&o.status==='PAYMENT_AUTHORIZED','Authorized order unavailable');return o;}
async function assertActiveCustomer(db:PoolClient,o:Order){const r=await db.query(`SELECT 1 FROM users u JOIN wallet_links w ON w.user_id=u.id JOIN user_roles r ON r.user_id=u.id WHERE u.id=$1 AND u.status='ACTIVE' AND w.address=$2 AND r.role_name='CUSTOMER'`,[o.customer_user_id,o.customer_wallet]);ensure(r.rows.length===1,'Customer no longer eligible; manual review required');}
async function assertAuthorization(db:PoolClient,v:VerifiedTicketRegistry,o:Order){
 const q=(await db.query<{block_number:string;block_hash:Hex;face_value_minor:string}>(`SELECT q.block_number,q.block_hash,q.face_value_minor FROM primary_mock_payments p JOIN primary_fee_quotes q ON q.id=p.quote_uuid AND q.order_uuid=p.order_uuid WHERE p.order_uuid=$1`,[o.id])).rows[0];
 ensure(q&&q.face_value_minor===o.face_value_minor&&BigInt(q.block_number)<=v.versions.v2.blockNumber,'Missing or inconsistent authorization');
 ensure(same((await publicClient.getBlock({blockNumber:BigInt(q.block_number)})).hash,q.block_hash),'Accepted quotation no longer canonical; manual review required');
}
async function hasMinter(address:Address){return publicClient.readContract({address,abi:roleAbi,functionName:'hasRole',args:[MINTER_ROLE,LOCAL_MINTER]});}
export const assertLocalNetwork=assertMiningMode;
export async function grantLocalMinter(pool:Pool,db:PoolClient){
 assertIssuanceEnabled();localMinter();await assertLocalNetwork();
 // Share the administrator worker lock; never compete with its nonce.
 const lock=await db.query<{locked:boolean}>('SELECT pg_try_advisory_lock(604218,2) AS locked');ensure(lock.rows[0].locked,'Stop the role synchronization worker before granting');
 try{await assertAdministratorReady();const v=await verifiedTicketRegistry(pool);
 for(const t of v.tickets){await assertVersionSnapshots(v.versions);if(await hasMinter(t.contract_address))continue;await assertAdministratorReady();await publicClient.simulateContract({account:LOCAL_ADMIN,address:t.contract_address,abi:roleAbi,functionName:'grantRole',args:[MINTER_ROLE,LOCAL_MINTER]});const hash=await submitAdministratorCall(t.contract_address,encodeFunctionData({abi:roleAbi,functionName:'grantRole',args:[MINTER_ROLE,LOCAL_MINTER]}));const receipt=await waitForOperationalReceipt({hash,timeout:network.testnet?60000:15000});ensure(receipt.status==='success'&&await hasMinter(t.contract_address),'Minter grant not confirmed');console.log(`Granted MINTER_ROLE on ${t.variant}`);}
 await verifiedTicketRegistry(pool);
 }finally{await db.query('SELECT pg_advisory_unlock(604218,2)');}
}
function adapterFor(v:VerifiedTicketRegistry,o:Order){const t=v.tickets.find(t=>t.id===o.ticket_deployment_uuid);ensure(t,'Order belongs to a stale ticket deployment');return createTicketAdapter(v,t.manager_deployment_uuid);}
function mintCall(v:VerifiedTicketRegistry,o:Order){const adapter=adapterFor(v,o);return {adapter,call:adapter.preparePrimaryMint({orderHash:o.order_hash,recipient:o.customer_wallet,eventId:BigInt(o.event_id),categoryId:BigInt(o.category_id),seatKey:o.seat_key})};}
async function prepare(db:PoolClient,v:VerifiedTicketRegistry,account:Account,id:string){
 const initial=await getOrder(db,id);
 return tx(db,async()=>{
  const e=await lockEvent(db,initial.event_uuid);const o=await getOrder(db,id,true);await assertActiveCustomer(db,o);await assertAuthorization(db,v,o);
  ensure(!(await db.query('SELECT 1 FROM primary_issuance_attempts WHERE order_uuid=$1',[id])).rows.length,'Attempt already exists');
  const r=await verifySelection(db,v,e,{eventId:o.event_uuid,categoryId:o.category_uuid,...(o.seat_uuid?{seatId:o.seat_uuid}:{})},o.id);
  ensure(r.adapter.deployment.id===o.ticket_deployment_uuid&&e.event_id===o.event_id&&r.c.category_id===o.category_id&&r.c.face_value_minor===o.face_value_minor&&same(r.seatKey,o.seat_key)&&r.available>0n&&r.seatAvailable!==false,'Order inventory no longer eligible; manual review required');
  ensure(await r.adapter.getOrderToken(o.order_hash)===null,'Order already minted without a recorded attempt; manual review required');
  const {call}=mintCall(v,o);ensure(await hasMinter(call.to),'Relayer lacks MINTER_ROLE');
  const [nonce,pending,estimate,gasPrice,balance]=await Promise.all([
   publicClient.getTransactionCount({address:account.address,blockTag:'latest'}),publicClient.getTransactionCount({address:account.address,blockTag:'pending'}),estimateOperationalGas({account:account.address,to:call.to,data:call.data,value:0n}),getOperationalGasPrice(),publicClient.getBalance({address:account.address})]);
  ensure(nonce===pending,'Unresolved relayer nonce');const gas=bufferedGas(estimate);ensure(gasPrice>0n&&balance>=gas*gasPrice&&(!network.testnet||gas*gasPrice<=20_000_000_000_000_000n),'Insufficient local test ETH');
  await assertCurrent(v);await assertActiveCustomer(db,o);
  const raw=await account.signTransaction({type:'legacy',chainId:CHAIN_ID,nonce,to:call.to,data:call.data,value:0n,gas,gasPrice});const hash=keccak256(raw);
  await db.query(`INSERT INTO primary_issuance_attempts(order_uuid,ticket_deployment_uuid,deployment_id,signer,nonce,transaction_hash,signed_transaction,gas_limit,gas_price_wei) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[o.id,o.ticket_deployment_uuid,r.adapter.deployment.deployment_id,account.address.toLowerCase(),nonce,hash,raw,gas.toString(),gasPrice.toString()]);
  // Commit before any RPC broadcast. A lost commit response must never cause a send.
 });
}
async function recover(db:PoolClient,v:VerifiedTicketRegistry,account:Account,a:Attempt){
 const o=await getOrder(db,a.order_uuid);const {adapter,call}=mintCall(v,o);
 ensure(a.ticket_deployment_uuid===adapter.deployment.id&&a.deployment_id===adapter.deployment.deployment_id&&same(a.signer,account.address)&&same(keccak256(a.signed_transaction),a.transaction_hash),'Persisted attempt identity mismatch');
 const receipt=await publicClient.getTransactionReceipt({hash:a.transaction_hash}).catch((e:unknown)=>{if(e instanceof TransactionReceiptNotFoundError)return null;throw e;});
 if(!receipt){
  const parsed=parseTransaction(a.signed_transaction);
  ensure(parsed.type==='legacy'&&parsed.chainId===CHAIN_ID&&parsed.nonce===Number(a.nonce)&&same(parsed.to,call.to)&&same(parsed.data,call.data)&&(parsed.value??0n)===0n&&parsed.gas===BigInt(a.gas_limit)&&parsed.gasPrice===BigInt(a.gas_price_wei)&&same(await recoverTransactionAddress({serializedTransaction:a.signed_transaction}),a.signer),'Signed transaction does not match order');
  await assertVersionSnapshots(v.versions);
  const [latest,pending]=await Promise.all([publicClient.getTransactionCount({address:account.address,blockTag:'latest'}),publicClient.getTransactionCount({address:account.address,blockTag:'pending'})]);
  if(recoveryAction(false,latest,pending,Number(a.nonce))!=='REBROADCAST'){console.log(`Order ${o.id}: awaiting receipt or nonce investigation`);return;}
  ensure(await adapter.getOrderToken(o.order_hash)===null,'Order fulfilled while signed attempt unresolved');
  // Never create a replacement transaction. Resend only the same durable bytes.
  // No automatic broadcast after suspension/revocation; the signed order stays protected.
  await assertActiveCustomer(db,o);await assertAuthorization(db,v,o);ensure(await hasMinter(call.to),'Minter authorization removed');
  await assertCurrent(v);
  const hash=await sendSignedTransaction({serializedTransaction:a.signed_transaction});ensure(same(hash,a.transaction_hash),'Unexpected broadcast hash');console.log(`Order ${o.id}: broadcast ${hash}`);return;
 }
 if(receipt.blockNumber>adapter.blockNumber)return; // next fresh registry snapshot will include the receipt
 const chainTx=await publicClient.getTransaction({hash:a.transaction_hash});
 ensure(same(receipt.transactionHash,a.transaction_hash)&&same(receipt.from,a.signer)&&same(receipt.to,call.to)&&same(chainTx.from,a.signer)&&same(chainTx.to,call.to)&&same(chainTx.input,call.data)&&chainTx.value===0n&&chainTx.nonce===Number(a.nonce)&&chainTx.blockNumber===receipt.blockNumber&&same(chainTx.blockHash,receipt.blockHash)&&chainTx.gas===BigInt(a.gas_limit)&&chainTx.gasPrice===BigInt(a.gas_price_wei),'Receipt transaction identity mismatch');
 if(network.testnet)ensure(receipt.gasUsed>0n&&receipt.gasUsed<=chainTx.gas&&validEffectiveGasPrice(true,BigInt(a.gas_price_wei),receipt.effectiveGasPrice),'Receipt gas exceeds signed budget');
 ensure(same((await publicClient.getBlock({blockNumber:receipt.blockNumber})).hash,receipt.blockHash),'Receipt no longer canonical');
 let tokenId:bigint|null=null;let logIndex:number|null=null;
 const mapped=await adapter.getOrderToken(o.order_hash);
 if(receipt.status==='success'){
  const matches=receipt.logs.flatMap(log=>{if(!same(log.address,call.to))return [];try{const decoded=decodeEventLog({abi:ticketAbi,eventName:'TicketIssued',data:log.data,topics:log.topics,strict:true});return [{args:decoded.args,index:log.logIndex}];}catch{return [];}});
  ensure(matches.length===1,'Expected one TicketIssued event');const l=matches[0];
  ensure(matchesIssuance({orderHash:o.order_hash,recipient:o.customer_wallet,eventId:BigInt(o.event_id),categoryId:BigInt(o.category_id),seatKey:o.seat_key},l.args,mapped)&&typeof l.index==='number','Issuance log mismatch');
  tokenId=l.args.tokenId;logIndex=l.index;const ticket=await adapter.getTicket(tokenId);ensure(ticket&&same(ticket.holder,o.customer_wallet)&&ticket.eventId===BigInt(o.event_id)&&ticket.categoryId===BigInt(o.category_id)&&same(ticket.seatKey,o.seat_key)&&ticket.faceValueMinor===BigInt(o.face_value_minor),'Issued ticket ownership or policy mismatch');
  if(o.seat_uuid)ensure(await adapter.getSeatTicket(BigInt(o.event_id),o.seat_key)===tokenId,'Issued seat mapping mismatch');
 }else{ensure(receipt.status==='reverted'&&mapped===null,'Cannot reverse an on-chain fulfilled order');}
 const confirmed=receipt.status==='success';
 await tx(db,async()=>{
  await lockEvent(db,o.event_uuid);await getOrder(db,o.id,true);
  await assertVersionSnapshots(v.versions);ensure(same((await publicClient.getBlock({blockNumber:receipt.blockNumber})).hash,receipt.blockHash),'Receipt canonicality changed');
  const updated=await db.query(`UPDATE primary_issuance_attempts SET status=$2,receipt_block_number=$3,receipt_block_hash=$4,gas_used=$5,effective_gas_price=$6,token_id=$7,log_index=$8,finished_at=clock_timestamp() WHERE order_uuid=$1 AND status='SIGNED'`,[o.id,confirmed?'CONFIRMED':'REVERTED',receipt.blockNumber.toString(),receipt.blockHash,receipt.gasUsed.toString(),receipt.effectiveGasPrice.toString(),tokenId?.toString()??null,logIndex]);ensure(updated.rowCount===1,'Attempt changed');
  if(confirmed)await db.query('INSERT INTO primary_ticket_assistance(order_uuid,assistance_mask) SELECT order_uuid,assistance_mask FROM primary_pending_assistance WHERE order_uuid=$1',[o.id]);
  else await db.query("INSERT INTO primary_payment_reversals(order_uuid,reason) VALUES($1,'VERIFIED_REVERT')",[o.id]);
  await db.query('DELETE FROM primary_pending_assistance WHERE order_uuid=$1',[o.id]);
  await db.query('UPDATE primary_orders SET status=$2,closed_at=clock_timestamp() WHERE id=$1',[o.id,confirmed?'ISSUED':'ISSUANCE_FAILED']);
 });
 console.log(`Order ${o.id}: ${confirmed?`ISSUED token ${tokenId}`:'ISSUANCE_FAILED; mock authorization reversed'}`);
}
export async function issuanceCycle(pool:Pool,db:PoolClient,account:Account){
 assertIssuanceEnabled();await assertLocalNetwork();const v=await verifiedTicketRegistry(pool);const ids=v.tickets.map(t=>t.id);
 const attempts=await db.query<Attempt>("SELECT * FROM primary_issuance_attempts WHERE ticket_deployment_uuid=ANY($1::uuid[]) AND status='SIGNED' ORDER BY created_at",[ids]);
 ensure(attempts.rows.length<=1,'Multiple unresolved attempts');if(attempts.rows[0]){await recover(db,v,account,attempts.rows[0]);return;}
 const orders=await db.query<{id:string}>(`SELECT o.id FROM primary_orders o JOIN primary_mock_payments p ON p.order_uuid=o.id WHERE o.status='PAYMENT_AUTHORIZED' AND o.ticket_deployment_uuid=ANY($1::uuid[]) AND NOT EXISTS(SELECT 1 FROM primary_issuance_attempts i WHERE i.order_uuid=o.id) ORDER BY p.authorized_at,o.id LIMIT 20`,[ids]);
 for(const {id} of orders.rows){try{await prepare(db,v,account,id);console.log(`Order ${id}: signed attempt committed`);return;}catch(error){console.error(`Order ${id}: preflight deferred; review eligibility, sale window, registry and nonce`);if(network.testnet&&/rate limit|timed out/.test(safeNetworkError(error)))throw error;const unresolved=await db.query("SELECT 1 FROM primary_issuance_attempts WHERE deployment_id=$1 AND status='SIGNED'",[v.manifest.deploymentId]);if(unresolved.rows.length)return;}}
}
