import assert from 'node:assert/strict';
import { readFile,writeFile,rename,mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import hre from 'hardhat';
import { getAddress,keccak256,parseAbi,stringToHex,zeroHash } from 'viem';
import type { Address,Hex,Abi } from 'viem';
const ADMIN=getAddress('0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266');
const variants=['ERC721','ERC1155'] as const;
const managerPath=fileURLToPath(new URL('../../../deployments/local/event-managers-v2.json',import.meta.url));
const out=fileURLToPath(new URL('../../../deployments/local/ticket-passes.json',import.meta.url));
const same=(a:string|null|undefined,b:string)=>a?.toLowerCase()===b.toLowerCase();
const managerAbi=parseAbi(['function defaultAdmin() view returns (address)','function eventCount() view returns (uint256)','function MAX_SEAT_BATCH() view returns (uint256)','function ALL_BENEFITS() view returns (uint256)']);
const ticketAbi=parseAbi(['function eventManager() view returns (address)','function hasRole(bytes32,address) view returns (bool)','function nextTokenId() view returns (uint256)','function supportsInterface(bytes4) view returns (bool)']);
interface ManagerRecord {variant:typeof variants[number];address:Address;administrator:Address;deploymentTransactionHash:Hex;deploymentBlockNumber:string;deploymentBlockHash:Hex;runtimeBytecodeHash:Hex}
interface Manifest {schemaVersion:number;contractVersion:number;status:string;chainId:number;network:string;deploymentId:string;genesisBlockHash:Hex;deployments:ManagerRecord[]}
interface Entry {variant:typeof variants[number];contractName:string;managerAddress:Address;managerDeploymentTransactionHash:Hex;address:Address;deploymentTransactionHash:Hex;deploymentBlockNumber:string;deploymentBlockHash:Hex;deploymentGasUsed:string;runtimeBytecodeHash:Hex;creationBytecodeHash:Hex}
async function main(){
 const {networkName,viem}=await hre.network.create();assert.equal(networkName,'localhost','Use --network localhost');
 const client=await viem.getPublicClient();assert.equal(await client.getChainId(),31337);const [admin]=await viem.getWalletClients();assert(same(admin.account.address,ADMIN),'Unexpected local administrator');
 assert.equal(await client.getTransactionCount({address:ADMIN,blockTag:'pending'}),await client.getTransactionCount({address:ADMIN,blockTag:'latest'}),'Resolve pending admin transactions first');
 const m=JSON.parse(await readFile(managerPath,'utf8')) as Manifest;assert.equal(m.schemaVersion,2);assert.equal(m.contractVersion,2);assert.equal(m.status,'READY');assert.equal(m.network,'localhost');assert.equal(m.chainId,31337);assert.match(m.deploymentId,/^[0-9a-f-]{36}$/i);
 const genesis=await client.getBlock({blockNumber:0n});assert(genesis.hash&&same(genesis.hash,m.genesisBlockHash),'Genesis mismatch');assert.equal(m.deployments.length,2);
 const managers=new Map<typeof variants[number],ManagerRecord>();
 for(const variant of variants){const matches=m.deployments.filter(d=>d.variant===variant);assert.equal(matches.length,1);const d=matches[0];const address=getAddress(d.address);assert(same(d.administrator,ADMIN));
  const r=await client.getTransactionReceipt({hash:d.deploymentTransactionHash});assert.equal(r.status,'success');assert(same(r.contractAddress,address)&&same(r.from,ADMIN));assert.equal(r.blockNumber.toString(),d.deploymentBlockNumber);assert(same(r.blockHash,d.deploymentBlockHash));assert(same((await client.getBlock({blockNumber:r.blockNumber})).hash,r.blockHash));const code=await client.getCode({address});assert(code&&code!=='0x'&&same(keccak256(code),d.runtimeBytecodeHash));
  assert(same(await client.readContract({address,abi:managerAbi,functionName:'defaultAdmin'}),ADMIN));assert.equal(await client.readContract({address,abi:managerAbi,functionName:'MAX_SEAT_BATCH'}),100n);assert.equal(await client.readContract({address,abi:managerAbi,functionName:'ALL_BENEFITS'}),63n);managers.set(variant,d);
 }
 assert(!same(managers.get('ERC721')!.address,managers.get('ERC1155')!.address),'Manager addresses overlap');
 const manifest={schemaVersion:1,kind:'TicketPasses',status:'DEPLOYING' as 'DEPLOYING'|'READY',deploymentId:randomUUID(),eventManagerDeploymentId:m.deploymentId,chainId:31337,network:'localhost',genesisBlockHash:genesis.hash,administrator:ADMIN,operationalRolesGranted:false,deployments:[] as Entry[],inFlight:null as null|{variant:typeof variants[number];nonce:number;transactionHash:Hex|null}};
 const persist=async()=>{await writeFile(`${out}.tmp`,JSON.stringify(manifest,null,2)+'\n');await rename(`${out}.tmp`,out);};
 await mkdir(dirname(out),{recursive:true});await writeFile(out,JSON.stringify(manifest,null,2)+'\n',{flag:'wx'}); // refuse to deploy twice
 for(const variant of variants){const d=managers.get(variant)!;const managerAddress=getAddress(d.address);const contractName=variant==='ERC721'?'Ticket721':'Ticket1155';const artifact=await hre.artifacts.readArtifact(contractName);const bytecode=artifact.bytecode as Hex;assert.match(bytecode,/^0x[0-9a-f]+$/i);
  const nonce=await client.getTransactionCount({address:ADMIN,blockTag:'latest'});manifest.inFlight={variant,nonce,transactionHash:null};await persist();
  const tx=await admin.deployContract({abi:artifact.abi as Abi,bytecode,args:[ADMIN,managerAddress],nonce});manifest.inFlight.transactionHash=tx;await persist();
  const r=await client.waitForTransactionReceipt({hash:tx,confirmations:1,timeout:30_000});assert.equal(r.status,'success');assert(r.contractAddress&&same(r.from,ADMIN));const address=getAddress(r.contractAddress);assert(same((await client.getBlock({blockNumber:r.blockNumber})).hash,r.blockHash));const code=await client.getCode({address});assert(code&&code!=='0x');
  assert(same(await client.readContract({address,abi:ticketAbi,functionName:'eventManager'}),managerAddress));assert.equal(await client.readContract({address,abi:ticketAbi,functionName:'hasRole',args:[zeroHash,ADMIN]}),true);assert.equal(await client.readContract({address,abi:ticketAbi,functionName:'nextTokenId'}),1n);assert.equal(await client.readContract({address,abi:ticketAbi,functionName:'supportsInterface',args:[variant==='ERC721'?'0x80ac58cd':'0xd9b67a26']}),true);
  for(const name of ['MINTER_ROLE','MARKETPLACE_ROLE','ADMISSION_ROLE'])assert.equal(await client.readContract({address,abi:ticketAbi,functionName:'hasRole',args:[keccak256(stringToHex(name)),ADMIN]}),false);
  manifest.deployments.push({variant,contractName,managerAddress,managerDeploymentTransactionHash:d.deploymentTransactionHash,address,deploymentTransactionHash:tx,deploymentBlockNumber:r.blockNumber.toString(),deploymentBlockHash:r.blockHash,deploymentGasUsed:r.gasUsed.toString(),runtimeBytecodeHash:keccak256(code),creationBytecodeHash:keccak256(bytecode)});manifest.inFlight=null;await persist();console.log(`${contractName}: ${address} -> ${managerAddress}`);
 }
 assert(!same(manifest.deployments[0].address,manifest.deployments[1].address));manifest.status='READY';await persist();console.log(`Ticket deployment manifest: ${out}`);
}
main().catch(e=>{console.error(e);process.exitCode=1;});
