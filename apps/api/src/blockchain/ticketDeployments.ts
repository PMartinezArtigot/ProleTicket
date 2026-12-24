import { network } from "./network.js";
import { CHAIN_ID } from "./network.js";
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { assertConstructorAdminGrant, assertTicketCreationArtifact, assertTicketCounterEvidence } from './deploymentEvidence.js';
import { z } from 'zod';
import { getAddress, keccak256, encodeAbiParameters, parseAbi, zeroHash, zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { publicClient } from './client.js';
import { ensure, same } from './deploymentsV2.js';
import { assertVersionSnapshots } from './deploymentRegistry.js';
import type { VerifiedVersions, RegisteredDeployment } from './deploymentRegistry.js';

const addr = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform(x => getAddress(x.toLowerCase()));
const hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform(x => x.toLowerCase() as Hex);
const decimal = z.string().regex(/^[1-9][0-9]{0,18}$/);
const uuid = z.string().uuid().transform(x => x.toLowerCase());
const entry = z.object({variant:z.enum(['ERC721','ERC1155']),contractName:z.enum(['Ticket721','Ticket1155']),managerAddress:addr,managerDeploymentTransactionHash:hash,address:addr,deploymentTransactionHash:hash,deploymentBlockNumber:decimal,deploymentBlockHash:hash,deploymentGasUsed:decimal,runtimeBytecodeHash:hash,creationBytecodeHash:hash});
const schema = z.object({schemaVersion:z.literal(1),kind:z.literal('TicketPasses'),status:z.literal('READY'),deploymentId:uuid,eventManagerDeploymentId:uuid,chainId:z.literal(CHAIN_ID),network:z.literal(network.manifestNetwork),genesisBlockHash:hash,administrator:addr,operationalRolesGranted:z.literal(false),deployments:z.array(entry).length(2),inFlight:z.null()});
export type TicketManifest = z.infer<typeof schema>;
export type TicketEntry = TicketManifest['deployments'][number];
export type TicketVariant = TicketEntry['variant'];
const localAdmin = network.accounts.admin;
export const interfaceId = (variant:TicketVariant):Hex => variant === 'ERC721' ? '0x80ac58cd' : '0xd9b67a26';
const verificationAbi = parseAbi([
  'function eventManager() view returns (address)',
  'function supportsInterface(bytes4) view returns (bool)',
  'function hasRole(bytes32,address) view returns (bool)',
  'function nextTokenId() view returns (uint256)',
  'function ticketState(uint256) view returns (uint8)',
]);
export function parseTicketManifest(raw:unknown):TicketManifest {
  const m = schema.parse(raw);
  ensure(same(m.administrator,localAdmin),'Unexpected ticket administrator');
  for(const field of ['variant','address','managerAddress','deploymentTransactionHash'] as const) {
    ensure(new Set(m.deployments.map(d => d[field].toLowerCase())).size===2,`Duplicate ticket ${field}`);
  }
  for(const d of m.deployments) {
    ensure(d.contractName===(d.variant==='ERC721'?'Ticket721':'Ticket1155'),'Variant/contract mismatch');
    ensure(!same(d.address,zeroAddress)&&!same(d.managerAddress,zeroAddress)&&!m.deployments.some(t=>same(t.managerAddress,d.address)),'Ticket/manager address overlap');
    ensure(BigInt(d.deploymentBlockNumber)<=9223372036854775807n,'Deployment block number exceeds database range');
  }
  return m;
}
export function matchManager(m:TicketManifest,d:TicketEntry,versions:VerifiedVersions,rows:RegisteredDeployment[]):RegisteredDeployment {
  ensure(same(m.eventManagerDeploymentId,versions.v2.manifest.deploymentId)&&same(m.genesisBlockHash,versions.v2.manifest.genesisBlockHash),'Ticket manifest belongs to a different manager generation');
  const manager=rows.find(r=>r.contract_version===2&&r.variant===d.variant&&same(r.deployment_id,m.eventManagerDeploymentId));
  ensure(manager&&manager.chain_id===m.chainId&&same(manager.genesis_block_hash,m.genesisBlockHash)&&same(manager.contract_address,d.managerAddress)&&same(manager.deployment_tx_hash,d.managerDeploymentTransactionHash)&&same(manager.administrator,m.administrator),'Wrong ticket manager');
  ensure(!rows.some(r=>same(r.contract_address,d.address)), 'Ticket overlaps a manager address');
  ensure(BigInt(d.deploymentBlockNumber)>BigInt(manager.deployment_block_number),'Ticket predates its manager');
  return manager;
}
export interface VerifiedTicketManifest { manifest:TicketManifest; versions:VerifiedVersions; managers:RegisteredDeployment[] }
export async function verifyTicketDeployments(versions:VerifiedVersions,rows:RegisteredDeployment[]):Promise<VerifiedTicketManifest> {
  const path=process.env.TICKET_PASSES_MANIFEST_PATH || new URL(`../../../../deployments/${network.mode}/ticket-passes.json`,import.meta.url);
  const manifest=parseTicketManifest(JSON.parse(await readFile(path,'utf8')));
  const blockNumber=versions.v2.blockNumber;
  for(const d of manifest.deployments) {
    matchManager(manifest,d,versions,rows);
    const [r,t,code]=await Promise.all([
      publicClient.getTransactionReceipt({hash:d.deploymentTransactionHash}),
      publicClient.getTransaction({hash:d.deploymentTransactionHash}),
      publicClient.getCode({address:d.address,blockNumber}),
    ]);
    ensure(r.status==='success'&&r.to===null&&t.to===null&&same(r.contractAddress,d.address)&&same(r.from,manifest.administrator)&&same(t.from,manifest.administrator),'Ticket creation identity mismatch');
    ensure(r.blockNumber===BigInt(d.deploymentBlockNumber)&&r.blockNumber<=blockNumber&&t.blockNumber===r.blockNumber&&same(r.blockHash,d.deploymentBlockHash)&&same(t.blockHash,r.blockHash)&&r.gasUsed===BigInt(d.deploymentGasUsed),'Ticket deployment receipt mismatch');
    ensure(same((await publicClient.getBlock({blockNumber:r.blockNumber})).hash,r.blockHash),'Noncanonical ticket deployment');
    const args=encodeAbiParameters([{type:'address'},{type:'address'}],[manifest.administrator,d.managerAddress]).slice(2);
    ensure(t.value===0n&&t.input.length>130&&t.input.slice(-128).toLowerCase()===args.toLowerCase()&&same(keccak256(t.input.slice(0,-128) as Hex),d.creationBytecodeHash),'Ticket creation bytecode or constructor mismatch');
    ensure(code&&code!=='0x'&&same(keccak256(code),d.runtimeBytecodeHash),'Ticket runtime bytecode mismatch');
    const o={address:d.address,abi:verificationAbi,blockNumber} as const;
    const [manager,correct,other]=await Promise.all([
      publicClient.readContract({...o,functionName:'eventManager'}),
      publicClient.readContract({...o,functionName:'supportsInterface',args:[interfaceId(d.variant)]}),
      publicClient.readContract({...o,functionName:'supportsInterface',args:[interfaceId(d.variant==='ERC721'?'ERC1155':'ERC721')]}),
    ]);
    ensure(same(manager,d.managerAddress)&&correct&&!other,'Ticket interface mismatch');
    if(network.testnet) {
      assertConstructorAdminGrant(r,d.address,manifest.administrator);
      const artifacts=fileURLToPath(new URL(`../../../../packages/contracts/${network.artifactDir}/`,import.meta.url));
      await assertTicketCreationArtifact(artifacts,d.contractName,d.creationBytecodeHash);
      const [nextId,firstState]=await Promise.all([
        publicClient.readContract({...o,functionName:'nextTokenId'}),
        publicClient.readContract({...o,functionName:'ticketState',args:[1n]}),
      ]);
      assertTicketCounterEvidence(nextId,firstState);
    } else {
      const [admin,initialId]=await Promise.all([
        publicClient.readContract({...o,blockNumber:r.blockNumber,functionName:'hasRole',args:[zeroHash,manifest.administrator]}),
        publicClient.readContract({...o,blockNumber:r.blockNumber,functionName:'nextTokenId'}),
      ]);
      ensure(admin&&initialId===1n,'Ticket initial state mismatch');
    }
  }
  await assertVersionSnapshots(versions);
  return {manifest,versions,managers:rows};
}
