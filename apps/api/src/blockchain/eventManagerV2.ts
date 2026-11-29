import { parseAbi } from "viem";
import type { Hex } from "viem";
import { getDeploymentV2, assertSnapshotV2, roleReadAbi, ensure } from "./deploymentsV2.js";
import type { VerifiedV2 } from "./deploymentsV2.js";
import { publicClient } from "./client.js";
import type { Variant } from "./deployments.js";

// Literal tuple components preserve Viem's static type inference.
export const eventManagerV2Abi = [...roleReadAbi, ...parseAbi([
  "function eventExists(uint256 eventId) view returns (bool)",
  "function categoryExists(uint256 eventId,uint256 categoryId) view returns (bool)",
  "function categoryCount(uint256 eventId) view returns (uint256)",
  "function configuredSupply(uint256 eventId) view returns (uint256)",
  "function missingSeatCount(uint256 eventId) view returns (uint256)",
  "function registeredSeatCount(uint256 eventId,uint256 categoryId) view returns (uint256)",
  "function seatCategory(uint256 eventId,bytes32 seatKey) view returns (uint256)",
  "function isValidSeat(uint256 eventId,uint256 categoryId,bytes32 seatKey) view returns (bool)",
  "function isPrimarySaleOpen(uint256 eventId) view returns (bool)",
  "function isResaleOpen(uint256 eventId) view returns (bool)",
  "function isAdmissionOpen(uint256 eventId) view returns (bool)",
]), {
  type:"function", name:"getPolicy", stateMutability:"view", inputs:[{name:"eventId",type:"uint256"}],
  outputs:[{name:"",type:"tuple",components:[{name:"organizer",type:"address"},{name:"status",type:"uint8"},{name:"config",type:"tuple",components:[
    {name:"maxSupply",type:"uint256"},{name:"saleStartsAt",type:"uint256"},{name:"saleEndsAt",type:"uint256"},{name:"resaleEndsAt",type:"uint256"},{name:"admissionStartsAt",type:"uint256"},{name:"admissionEndsAt",type:"uint256"},
  ]}]}],
}, {
  type:"function",name:"getCategory",stateMutability:"view",inputs:[{name:"eventId",type:"uint256"},{name:"categoryId",type:"uint256"}],
  outputs:[{name:"",type:"tuple",components:[{name:"maxSupply",type:"uint256"},{name:"faceValueMinor",type:"uint256"},{name:"maxResalePriceMinor",type:"uint256"},{name:"assignedSeating",type:"bool"},{name:"benefitsMask",type:"uint256"}]}],
}] as const;

export const BENEFITS = [
  [1n,"PRIORITY_ENTRY"],[2n,"VIP_LOUNGE"],[4n,"MERCHANDISE"],[8n,"MEET_AND_GREET"],[16n,"PARKING"],[32n,"BACKSTAGE_ACCESS"],
] as const;
export function decodeBenefits(mask: bigint) {
  ensure(mask >= 0n && mask <= 63n,"Unknown benefit mask");
  return BENEFITS.filter(([bit]) => (mask & bit) === bit).map(([,name]) => name);
}
export function validIdentifier(raw: unknown): bigint | null {
  if (typeof raw !== "string" || !/^[1-9][0-9]{0,77}$/.test(raw)) return null;
  const n = BigInt(raw);
  return n < (1n << 256n) ? n : null;
}
function options(v: VerifiedV2, variant: Variant) {
  return { address:getDeploymentV2(v.manifest,variant).address,abi:eventManagerV2Abi,blockNumber:v.blockNumber } as const;
}
function identity(v: VerifiedV2, variant: Variant, eventId: bigint) {
  return { contractVersion:2, deploymentId:v.manifest.deploymentId, chainId:v.manifest.chainId, variant,
    contractAddress:getDeploymentV2(v.manifest,variant).address, eventId:eventId.toString(),blockNumber:v.blockNumber.toString(),blockHash:v.blockHash };
}
export async function readEventV2(v: VerifiedV2, variant: Variant, eventId: bigint) {
  const o = { ...options(v,variant), args:[eventId] as const };
  if (!await publicClient.readContract({...o,functionName:"eventExists"})) { await assertSnapshotV2(v); return null; }
  const [policy,categoryCount,configuredSupply,missingSeatCount,primarySaleOpen,resaleOpen,admissionOpen] = await Promise.all([
    publicClient.readContract({...o,functionName:"getPolicy"}),
    publicClient.readContract({...o,functionName:"categoryCount"}),
    publicClient.readContract({...o,functionName:"configuredSupply"}),
    publicClient.readContract({...o,functionName:"missingSeatCount"}),
    publicClient.readContract({...o,functionName:"isPrimarySaleOpen"}),
    publicClient.readContract({...o,functionName:"isResaleOpen"}),
    publicClient.readContract({...o,functionName:"isAdmissionOpen"}),
  ]);
  const status = ["DRAFT","PUBLISHED","CANCELLED","COMPLETED"][policy.status];
  ensure(status,"Unknown event status");
  await assertSnapshotV2(v);
  return {...identity(v,variant,eventId),organizer:policy.organizer,status,
    config:{maxSupply:policy.config.maxSupply.toString(),saleStartsAt:policy.config.saleStartsAt.toString(),saleEndsAt:policy.config.saleEndsAt.toString(),resaleEndsAt:policy.config.resaleEndsAt.toString(),admissionStartsAt:policy.config.admissionStartsAt.toString(),admissionEndsAt:policy.config.admissionEndsAt.toString()},
    categoryCount:categoryCount.toString(),configuredSupply:configuredSupply.toString(),missingSeatCount:missingSeatCount.toString(),eligibility:{primarySaleOpen,resaleOpen,admissionOpen}};
}
export async function readCategoryV2(v: VerifiedV2, variant: Variant, eventId: bigint, categoryId: bigint) {
  const o = {...options(v,variant),args:[eventId,categoryId] as const};
  if (!await publicClient.readContract({...o,functionName:"categoryExists"})) { await assertSnapshotV2(v); return null; }
  const [category,registered] = await Promise.all([
    publicClient.readContract({...o,functionName:"getCategory"}),
    publicClient.readContract({...o,functionName:"registeredSeatCount"}),
  ]);
  await assertSnapshotV2(v);
  return {...identity(v,variant,eventId),categoryId:categoryId.toString(),maxSupply:category.maxSupply.toString(),faceValueMinor:category.faceValueMinor.toString(),maxResalePriceMinor:category.maxResalePriceMinor.toString(),assignedSeating:category.assignedSeating,benefitsMask:category.benefitsMask.toString(),benefits:decodeBenefits(category.benefitsMask),registeredSeatCount:registered.toString(),inventoryComplete:!category.assignedSeating || registered===category.maxSupply};
}
export async function readSeatV2(v: VerifiedV2, variant: Variant, eventId: bigint, categoryId: bigint, seatKey: Hex) {
  const o = options(v,variant);
  if (!await publicClient.readContract({...o,functionName:"categoryExists",args:[eventId,categoryId]})) { await assertSnapshotV2(v); return null; }
  const [valid,actualCategory] = await Promise.all([
    publicClient.readContract({...o,functionName:"isValidSeat",args:[eventId,categoryId,seatKey]}),
    publicClient.readContract({...o,functionName:"seatCategory",args:[eventId,seatKey]}),
  ]);
  await assertSnapshotV2(v);
  return {...identity(v,variant,eventId),categoryId:categoryId.toString(),seatKey,validInventoryMember:valid,registeredCategoryId:actualCategory===0n?null:actualCategory.toString()};
}
