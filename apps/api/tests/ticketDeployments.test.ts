import assert from 'node:assert/strict';
import {test} from 'node:test';
import {decodeFunctionData,zeroAddress,zeroHash,getAddress} from 'viem';
import type {Address,Hex} from 'viem';
import {parseTicketManifest,matchManager} from '../src/blockchain/ticketDeployments.js';
import {ticketIdentities,readRegisteredTickets} from '../src/blockchain/ticketDeploymentRegistry.js';
import type {VerifiedTicketManifest} from '../src/blockchain/ticketDeployments.js';
import type {VerifiedTicketRegistry} from '../src/blockchain/ticketDeploymentRegistry.js';
import type {VerifiedVersions,RegisteredDeployment} from '../src/blockchain/deploymentRegistry.js';
import {createTicketAdapter,ERC721Adapter,ERC1155Adapter,preparePrimaryMint,decodeState,requireId,UINT256_MAX,ticketAbi} from '../src/blockchain/ticketAdapter.js';
import type {Pool} from 'pg';
const a=(n:number)=>getAddress(`0x${n.toString(16).padStart(40,'0')}`) as Address;
const h=(n:number)=>`0x${n.toString(16).padStart(64,'0')}` as Hex;
const uuid=(n:number)=>`00000000-0000-4000-8000-${n.toString().padStart(12,'0')}`;
const admin=getAddress('0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266');
function fixture(){return {schemaVersion:1,kind:'TicketPasses',status:'READY',deploymentId:uuid(1),eventManagerDeploymentId:uuid(2),chainId:31337,network:'localhost',genesisBlockHash:h(1),administrator:admin,operationalRolesGranted:false,inFlight:null,deployments:['ERC721','ERC1155'].map((variant,i)=>({variant,contractName:i?'Ticket1155':'Ticket721',managerAddress:a(i+1),managerDeploymentTransactionHash:h(10+i),address:a(i+3),deploymentTransactionHash:h(20+i),deploymentBlockNumber:String(10+i),deploymentBlockHash:h(30+i),deploymentGasUsed:'123456',runtimeBytecodeHash:h(40+i),creationBytecodeHash:h(50+i)}))};}
function verified():VerifiedTicketManifest{
  const manifest=parseTicketManifest(fixture());
  const managers:RegisteredDeployment[]=manifest.deployments.map((d,i)=>({id:uuid(3+i),deployment_id:manifest.eventManagerDeploymentId,contract_version:2,variant:d.variant,chain_id:31337,contract_address:d.managerAddress,genesis_block_hash:manifest.genesisBlockHash,deployment_block_hash:h(60+i),deployment_block_number:String(2+i),deployment_tx_hash:d.managerDeploymentTransactionHash,runtime_bytecode_hash:h(70+i),administrator:admin}));
  // Minimal fixture: only fields used by the pure matching/adapter helpers.
  const versions={v2:{manifest:{deploymentId:manifest.eventManagerDeploymentId,genesisBlockHash:manifest.genesisBlockHash},blockNumber:20n,blockHash:h(80)}} as unknown as VerifiedVersions;
  return {manifest,managers,versions};
}
function registry():VerifiedTicketRegistry{const v=verified();return {...v,tickets:ticketIdentities(v).map((d,i)=>({...d,id:uuid(5+i)}))};}
test('complete manifest accepted',()=>assert.equal(parseTicketManifest(fixture()).deployments.length,2));
test('incomplete manifest and nonlocal chain rejected',()=>{for(const patch of [{status:'DEPLOYING'},{inFlight:{}},{chainId:421614},{operationalRolesGranted:true}])assert.throws(()=>parseTicketManifest({...fixture(),...patch}));});
test('duplicate variants, addresses, managers and transactions rejected',()=>{for(const k of ['variant','address','managerAddress','deploymentTransactionHash'] as const){const f=fixture();f.deployments[1]={...f.deployments[1],[k]:f.deployments[0][k]};assert.throws(()=>parseTicketManifest(f));}});
test('incorrect contract name and ticket/manager overlap rejected',()=>{const f=fixture();f.deployments[0].contractName='Ticket1155';assert.throws(()=>parseTicketManifest(f));const g=fixture();g.deployments[0].address=g.deployments[1].managerAddress;assert.throws(()=>parseTicketManifest(g));});
test('unexpected administrator and overflowing block rejected',()=>{assert.throws(()=>parseTicketManifest({...fixture(),administrator:a(99)}));const f=fixture();f.deployments[0].deploymentBlockNumber='9223372036854775808';assert.throws(()=>parseTicketManifest(f));});
test('manager identity must match generation, variant and deployment transaction',()=>{const v=verified();const d=v.manifest.deployments[0];assert.equal(matchManager(v.manifest,d,v.versions,v.managers).id,uuid(3));assert.throws(()=>matchManager({...v.manifest,eventManagerDeploymentId:uuid(99)},d,v.versions,v.managers));assert.throws(()=>matchManager(v.manifest,{...d,managerDeploymentTransactionHash:h(99)},v.versions,v.managers));});
test('ticket identities bind distinct manager UUIDs',()=>{const v=registry();assert.equal(v.tickets.length,2);assert.notEqual(v.tickets[0].manager_deployment_uuid,v.tickets[1].manager_deployment_uuid);assert.equal(v.tickets[0].manager_contract_version,2);});
test('registry rejects missing and conflicting rows',async()=>{const t=registry().tickets[0];for(const rows of [[],[{...t,runtime_bytecode_hash:h(99)}]]){const db={query:async()=>({rows})} as unknown as Pool;await assert.rejects(readRegisteredTickets(db,[t]));}});
test('registry accepts identical evidence',async()=>{const t=registry().tickets[0];const db={query:async()=>({rows:[t]})} as unknown as Pool;assert.equal((await readRegisteredTickets(db,[t]))[0].id,t.id);});
test('factory binds each standard to its manager and rejects missing manager',()=>{const v=registry();assert(createTicketAdapter(v,uuid(3)) instanceof ERC721Adapter);assert(createTicketAdapter(v,uuid(4)) instanceof ERC1155Adapter);assert.throws(()=>createTicketAdapter(v,uuid(99)));});
test('mint calldata identical across standards, destinations independent',()=>{const v=registry();const p={orderHash:h(100),recipient:a(9),eventId:1n,categoryId:2n,seatKey:zeroHash};const [x,y]=v.tickets.map(d=>preparePrimaryMint(d,p));assert.notEqual(x.to,y.to);assert.equal(x.data,y.data);assert.equal(x.value,0n);assert.deepEqual(decodeFunctionData({abi:ticketAbi,data:x.data}),{functionName:'fulfilPrimaryOrder',args:[p.orderHash,p.recipient,p.eventId,p.categoryId,p.seatKey]});});
test('mint rejects invalid ids, hashes and recipient',()=>{const d=registry().tickets[0];const p={orderHash:h(100),recipient:a(9),eventId:1n,categoryId:2n,seatKey:zeroHash};for(const patch of [{eventId:0n},{categoryId:UINT256_MAX+1n},{recipient:zeroAddress},{orderHash:zeroHash},{seatKey:'0x12' as Hex}])assert.throws(()=>preparePrimaryMint(d,{...p,...patch}));});
test('uint256 boundaries and state mapping',()=>{requireId(UINT256_MAX);assert.throws(()=>requireId(0n));assert.throws(()=>requireId(UINT256_MAX+1n));assert.deepEqual([0,1,2,3].map(decodeState),[null,'ISSUED','REDEEMED','EVENT_CANCELLED']);assert.throws(()=>decodeState(4));});
