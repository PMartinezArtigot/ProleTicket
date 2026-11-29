import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeFunctionResult, decodeFunctionResult } from "viem";
import type { Address, Hex } from "viem";
import { ORGANIZER_ROLE } from "../src/blockchain/deployments.js";
import type { VerifiedDeployments } from "../src/blockchain/deployments.js";
import { parseManifestV2 } from "../src/blockchain/deploymentsV2.js";
import { identitiesFor, legacyDeploymentId } from "../src/blockchain/deploymentRegistry.js";
import { eventManagerV2Abi, decodeBenefits, validIdentifier } from "../src/blockchain/eventManagerV2.js";
const h = (n: number): Hex => `0x${n.toString(16).padStart(64,"0")}`;
const a = (n: number): Address => `0x${n.toString(16).padStart(40,"0")}`;
const admin = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266";
function fixture() {
  return {
    schemaVersion:2,contractVersion:2,deploymentId:"30000000-0000-4000-8000-000000000001",status:"READY",network:"localhost",chainId:31337,rpcUrl:"http://127.0.0.1:8545",genesisBlockHash:h(1),startedAt:"2026-01-01T00:00:00Z",generatedAt:"2026-01-01T00:00:01Z",contractName:"EventManagerV2",creationBytecodeHash:h(2),abi:[{type:"constructor"}],organizerBootstrap:"NONE",inFlight:null,
    deployments:[0,1].map((n)=>({variant:n===0?"ERC721":"ERC1155",address:a(n+3),administrator:admin,organizerRole:ORGANIZER_ROLE,deploymentTransactionHash:h(n+3),deploymentBlockNumber:String(n+5),deploymentBlockHash:h(n+5),deploymentGasUsed:"1000000",runtimeBytecodeHash:h(7)})),
  };
}
function legacy(): VerifiedDeployments {
  const f=fixture();
  return {blockNumber:6n,blockHash:h(6),manifest:{schemaVersion:1,status:"READY",network:"localhost",chainId:31337,rpcUrl:"http://127.0.0.1:8545",genesisBlockHash:h(1),generatedAt:f.generatedAt,contractName:"EventManager",creationBytecodeHash:h(10),abi:f.abi,deployments:f.deployments.map((d,i)=>({variant:i===0?"ERC721":"ERC1155",address:a(i+1),administrator:admin as Address,organizer:a(20),organizerRole:ORGANIZER_ROLE,deploymentTransactionHash:h(i+20),deploymentBlockNumber:String(i+1),deploymentBlockHash:h(i+20),deploymentGasUsed:"1000000",roleGrantTransactionHash:h(i+30),roleGrantGasUsed:"50000",runtimeBytecodeHash:h(11)}))}};
}
test("accepts complete v2 manifest with no bootstrap role grant",()=>assert.equal(parseManifestV2(fixture()).deployments.length,2));
test("rejects unfinished manifest",()=>assert.throws(()=>parseManifestV2({...fixture(),status:"DEPLOYING"})));
test("rejects non-null inFlight",()=>assert.throws(()=>parseManifestV2({...fixture(),inFlight:{nonce:1}})));
test("rejects wrong version, chain or RPC",()=>{for(const patch of [{contractVersion:1},{chainId:421614},{rpcUrl:"https://example.com"}])assert.throws(()=>parseManifestV2({...fixture(),...patch}));});
test("rejects invalid group UUID",()=>assert.throws(()=>parseManifestV2({...fixture(),deploymentId:"not-a-uuid"})));
test("rejects duplicate variants",()=>{const f=fixture();f.deployments[1].variant=f.deployments[0].variant;assert.throws(()=>parseManifestV2(f));});
test("rejects duplicate addresses",()=>{const f=fixture();f.deployments[1].address=f.deployments[0].address;assert.throws(()=>parseManifestV2(f));});
test("rejects duplicate receipt hashes",()=>{const f=fixture();f.deployments[1].deploymentTransactionHash=f.deployments[0].deploymentTransactionHash;assert.throws(()=>parseManifestV2(f));});
test("rejects differing runtime hashes",()=>{const f=fixture();f.deployments[1].runtimeBytecodeHash=h(99);assert.throws(()=>parseManifestV2(f));});
test("rejects wrong role identifier",()=>{const f=fixture();f.deployments[0].organizerRole=h(0);assert.throws(()=>parseManifestV2(f));});
test("rejects wrong administrator",()=>{const f=fixture();f.deployments[0].administrator=a(10);assert.throws(()=>parseManifestV2(f));});
test("legacy identity is deterministic and independent of manifest ordering",()=>{const v=legacy();const id=legacyDeploymentId(v.manifest);v.manifest.deployments.reverse();assert.equal(legacyDeploymentId(v.manifest),id);v.manifest.deployments[0].deploymentBlockHash=h(99);assert.notEqual(legacyDeploymentId(v.manifest),id);});
test("four independent identities, two manifest groups",()=>{const v2={manifest:parseManifestV2(fixture()),blockNumber:6n,blockHash:h(6)};const rows=identitiesFor(legacy(),v2);assert.equal(rows.length,4);assert.equal(new Set(rows.map(r=>r.deployment_id)).size,2);assert.equal(rows[2].deployment_id,v2.manifest.deploymentId);});
test("rejects overlap across versions and differing genesis",()=>{const f=fixture();f.deployments[0].address=a(1);assert.throws(()=>identitiesFor(legacy(),{manifest:parseManifestV2(f),blockNumber:6n,blockHash:h(6)}));assert.throws(()=>identitiesFor(legacy(),{manifest:parseManifestV2({...fixture(),genesisBlockHash:h(99)}),blockNumber:6n,blockHash:h(6)}));});
test("validates uint256 identifiers",()=>{assert.equal(validIdentifier("1"),1n);assert.equal(validIdentifier(((1n<<256n)-1n).toString()),(1n<<256n)-1n);for(const n of ["0","01","-1","1.5","1e3",(1n<<256n).toString()])assert.equal(validIdentifier(n),null);});
test("decodes all benefit bits and rejects unknown ones",()=>{assert.deepEqual(decodeBenefits(0n),[]);assert.deepEqual(decodeBenefits(7n),["PRIORITY_ENTRY","VIP_LOUNGE","MERCHANDISE"]);assert.equal(decodeBenefits(63n).length,6);assert.throws(()=>decodeBenefits(64n));});
test("v2 policy tuple encoding round-trip",()=>{const result={organizer:a(20),status:1,config:{maxSupply:100n,saleStartsAt:1n,saleEndsAt:2n,resaleEndsAt:3n,admissionStartsAt:3n,admissionEndsAt:4n}};const data=encodeFunctionResult({abi:eventManagerV2Abi,functionName:"getPolicy",result});assert.deepEqual(decodeFunctionResult({abi:eventManagerV2Abi,functionName:"getPolicy",data}),result);});
test("v2 category tuple encoding round-trip",()=>{const result={maxSupply:10n,faceValueMinor:15000n,maxResalePriceMinor:14000n,assignedSeating:true,benefitsMask:7n};const data=encodeFunctionResult({abi:eventManagerV2Abi,functionName:"getCategory",result});assert.deepEqual(decodeFunctionResult({abi:eventManagerV2Abi,functionName:"getCategory",data}),result);});
