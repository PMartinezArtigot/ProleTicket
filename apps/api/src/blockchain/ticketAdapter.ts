import { CHAIN_ID } from "./network.js";
import type { SupportedChainId } from "./network.js";
import { encodeFunctionData, parseAbi, getAddress, zeroAddress, zeroHash } from 'viem';
import type { Address, Hex } from 'viem';
import { publicClient } from './client.js';
import { ensure, same, assertSnapshotV2 } from './deploymentsV2.js';
import type { VerifiedV2 } from './deploymentsV2.js';
import type { RegisteredTicketDeployment, VerifiedTicketRegistry } from './ticketDeploymentRegistry.js';

export const ticketAbi = parseAbi([
  'function nextTokenId() view returns (uint256)',
  'function ticketState(uint256) view returns (uint8)',
  'function holderOfTicket(uint256) view returns (address)',
  'function ticketInfo(uint256) view returns ((uint256 eventId,uint256 categoryId,bytes32 seatKey,uint256 faceValueMinor,uint256 maxResalePriceMinor,uint256 benefitsMask,uint256 consumedBenefitsMask,bool redeemed))',
  'function isFulfilledOrder(bytes32) view returns (bool)',
  'function fulfilledOrderToken(bytes32) view returns (uint256)',
  'function issuedForEvent(uint256) view returns (uint256)',
  'function issuedForCategory(uint256,uint256) view returns (uint256)',
  'function seatTicket(uint256,bytes32) view returns (uint256)',
  'function fulfilPrimaryOrder(bytes32 orderHash,address recipient,uint256 eventId,uint256 categoryId,bytes32 seatKey) returns (uint256)',
  'event TicketIssued(bytes32 indexed orderHash,uint256 indexed tokenId,uint256 indexed eventId,uint256 categoryId,address recipient,bytes32 seatKey)',
  'event TicketResold(bytes32 indexed orderHash,uint256 indexed tokenId,address indexed seller,address buyer,uint256 priceMinor)',
]);
const native721=parseAbi(['function ownerOf(uint256) view returns (address)']);
const native1155=parseAbi(['function balanceOf(address,uint256) view returns (uint256)']);
export const UINT256_MAX=(1n<<256n)-1n;
export function requireId(id:bigint):void {ensure(typeof id==='bigint'&&id>0n&&id<=UINT256_MAX,'Invalid positive uint256 identifier');}
export function requireHash(h:Hex,allowZero=false):void {ensure(typeof h==='string'&&/^0x[0-9a-fA-F]{64}$/.test(h)&&(allowZero||!same(h,zeroHash)),'Invalid bytes32');}
export type TicketState='ISSUED'|'REDEEMED'|'EVENT_CANCELLED';
export function decodeState(state:number):TicketState|null {
  switch(state){case 0:return null;case 1:return 'ISSUED';case 2:return 'REDEEMED';case 3:return 'EVENT_CANCELLED';default:throw new Error('Unknown ticket state');}
}
export interface PrimaryMint {orderHash:Hex;recipient:Address;eventId:bigint;categoryId:bigint;seatKey:Hex}
export interface MintCall {to:Address;data:Hex;value:0n;chainId:SupportedChainId;ticketDeploymentUuid:string}
export function preparePrimaryMint(d:RegisteredTicketDeployment,p:PrimaryMint):MintCall {
  requireId(p.eventId);requireId(p.categoryId);requireHash(p.orderHash);requireHash(p.seatKey,true);
  const recipient=getAddress(p.recipient);ensure(!same(recipient,zeroAddress),'Invalid recipient');
  return {to:d.contract_address,data:encodeFunctionData({abi:ticketAbi,functionName:'fulfilPrimaryOrder',args:[p.orderHash,recipient,p.eventId,p.categoryId,p.seatKey]}),value:0n,chainId:d.chain_id,ticketDeploymentUuid:d.id};
}
export interface TicketRecord {
  tokenId:bigint;holder:Address;state:TicketState;eventId:bigint;categoryId:bigint;seatKey:Hex;
  faceValueMinor:bigint;maxResalePriceMinor:bigint;benefitsMask:bigint;consumedBenefitsMask:bigint;redeemed:boolean;
}
export interface TicketPort {
  readonly deployment:RegisteredTicketDeployment;
  readonly blockNumber:bigint;
  readonly blockHash:Hex;
  nextTokenId():Promise<bigint>;
  getTicket(tokenId:bigint):Promise<TicketRecord|null>;
  getOrderToken(orderHash:Hex):Promise<bigint|null>;
  getIssuedCounts(eventId:bigint,categoryId:bigint):Promise<{event:bigint;category:bigint}>;
  getSeatTicket(eventId:bigint,seatKey:Hex):Promise<bigint|null>;
  preparePrimaryMint(p:PrimaryMint):MintCall;
}
abstract class BaseTicketAdapter implements TicketPort {
  constructor(public readonly deployment:RegisteredTicketDeployment,private readonly snapshot:VerifiedV2){}
  get blockNumber(){return this.snapshot.blockNumber;}
  get blockHash(){return this.snapshot.blockHash;}
  protected get nativeOptions(){return {address:this.deployment.contract_address,blockNumber:this.blockNumber} as const;}
  private get options(){return {...this.nativeOptions,abi:ticketAbi} as const;}
  protected abstract checkNativeOwner(id:bigint,holder:Address):Promise<void>;
  private async finish<T>(value:T):Promise<T>{await assertSnapshotV2(this.snapshot);return value;}
  async nextTokenId(){const id=await publicClient.readContract({...this.options,functionName:'nextTokenId'});requireId(id);return this.finish(id);}
  async getTicket(id:bigint):Promise<TicketRecord|null>{
    requireId(id);
    const state=decodeState(await publicClient.readContract({...this.options,functionName:'ticketState',args:[id]}));
    if(state===null)return this.finish(null);
    const [info,holder]=await Promise.all([
      publicClient.readContract({...this.options,functionName:'ticketInfo',args:[id]}),
      publicClient.readContract({...this.options,functionName:'holderOfTicket',args:[id]}),
    ]);
    requireId(info.eventId);requireId(info.categoryId);ensure(!same(holder,zeroAddress),'Zero ticket holder');
    ensure(info.redeemed===(state==='REDEEMED')&&info.maxResalePriceMinor<=info.faceValueMinor&&info.benefitsMask<=63n&&(info.consumedBenefitsMask & info.benefitsMask)===info.consumedBenefitsMask,'Ticket policy mismatch');
    await this.checkNativeOwner(id,holder);
    return this.finish({...info,tokenId:id,holder,state});
  }
  async getOrderToken(orderHash:Hex){
    requireHash(orderHash);
    const [fulfilled,id]=await Promise.all([
      publicClient.readContract({...this.options,functionName:'isFulfilledOrder',args:[orderHash]}),
      publicClient.readContract({...this.options,functionName:'fulfilledOrderToken',args:[orderHash]}),
    ]);
    ensure(fulfilled===(id!==0n),'Order fulfilment mapping mismatch');
    return this.finish(id===0n?null:id);
  }
  async getIssuedCounts(eventId:bigint,categoryId:bigint){
    requireId(eventId);requireId(categoryId);
    const [event,category]=await Promise.all([
      publicClient.readContract({...this.options,functionName:'issuedForEvent',args:[eventId]}),
      publicClient.readContract({...this.options,functionName:'issuedForCategory',args:[eventId,categoryId]}),
    ]);
    ensure(category<=event,'Issuance counters mismatch');return this.finish({event,category});
  }
  async getSeatTicket(eventId:bigint,seatKey:Hex){
    requireId(eventId);requireHash(seatKey); // zero is GA, not an individual seat
    const id=await publicClient.readContract({...this.options,functionName:'seatTicket',args:[eventId,seatKey]});
    return this.finish(id===0n?null:id);
  }
  preparePrimaryMint(p:PrimaryMint){return preparePrimaryMint(this.deployment,p);}
}
export class ERC721Adapter extends BaseTicketAdapter {
  protected async checkNativeOwner(id:bigint,holder:Address){
    ensure(same(await publicClient.readContract({...this.nativeOptions,abi:native721,functionName:'ownerOf',args:[id]}),holder),'ERC721 owner mismatch');
  }
}
export class ERC1155Adapter extends BaseTicketAdapter {
  protected async checkNativeOwner(id:bigint,holder:Address){
    ensure(await publicClient.readContract({...this.nativeOptions,abi:native1155,functionName:'balanceOf',args:[holder,id]})===1n,'ERC1155 holder balance mismatch');
  }
}
// Use an internal verified registry snapshot per operation. Never select by a
// client-supplied token address or merely a token-standard name.
export function createTicketAdapter(v:VerifiedTicketRegistry,managerDeploymentUuid:string):TicketPort {
  const matches=v.tickets.filter(t=>t.manager_deployment_uuid===managerDeploymentUuid);
  ensure(matches.length===1,'No unique verified ticket deployment for manager');
  const d=matches[0];
  return d.variant==='ERC721'?new ERC721Adapter(d,v.versions.v2):new ERC1155Adapter(d,v.versions.v2);
}
