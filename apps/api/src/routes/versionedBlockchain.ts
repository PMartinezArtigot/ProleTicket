import { Router } from "express";
import type { Pool } from "pg";
import { getAddress, zeroHash } from "viem";
import type { Hex } from "viem";
import { requireSession, requireRole } from "../middleware/authorize.js";
import type { AuthenticatedUser } from "../auth/session.js";
import { publicClient, LOCAL_CHAIN_ID } from "../blockchain/client.js";
import { ORGANIZER_ROLE } from "../blockchain/deployments.js";
import type { Variant } from "../blockchain/deployments.js";
import { roleReadAbi } from "../blockchain/deploymentsV2.js";
import { verifiedRegistry, assertVersionSnapshots } from "../blockchain/deploymentRegistry.js";
import { readEventV2, readCategoryV2, readSeatV2, validIdentifier } from "../blockchain/eventManagerV2.js";
import rateLimit from "express-rate-limit";

function variantOf(raw: unknown): Variant | null { return raw === "ERC721" || raw === "ERC1155" ? raw : null; }
function unavailable(res: import("express").Response, error: unknown) {
  console.error("[Versioned blockchain]", error instanceof Error ? error.message : "Unknown error");
  res.status(503).json({status:"UNAVAILABLE",error:"Versioned deployment or registry unavailable"});
}
export function createVersionedBlockchainRouter(pool: Pool) {
  const router = Router();
  router.use((_req,res,next) => { res.set("Cache-Control","no-store"); next(); });
  // RPC-intensive local diagnostics. No API performs registry writes.
  router.use(rateLimit({ windowMs:60000,limit:30,standardHeaders:true,legacyHeaders:false }));
  router.get("/health", async (_req,res) => {
    try {
      const verified = await verifiedRegistry(pool);
      const deployments = await Promise.all(verified.rows.map(async d => {
        const blockNumber = d.contract_version === 1 ? verified.v1.blockNumber : verified.v2.blockNumber;
        const blockHash = d.contract_version === 1 ? verified.v1.blockHash : verified.v2.blockHash;
        const o = {address:getAddress(d.contract_address),abi:roleReadAbi,blockNumber} as const;
        const [count,administratorAuthorized] = await Promise.all([
          publicClient.readContract({...o,functionName:"eventCount"}),
          publicClient.readContract({...o,functionName:"hasRole",args:[zeroHash,getAddress(d.administrator)]}),
        ]);
        return {registryId:d.id,deploymentId:d.deployment_id,contractVersion:d.contract_version,variant:d.variant,address:d.contract_address,eventCount:count.toString(),administratorAuthorized,blockNumber:blockNumber.toString(),blockHash,deploymentVerified:true};
      }));
      await assertVersionSnapshots(verified);
      res.json({status:"READY",chainId:LOCAL_CHAIN_ID,deployments});
    } catch (e) { unavailable(res,e); }
  });
  router.get("/organizer",requireSession(pool),requireRole("ORGANIZER"),async (_req,res) => {
    const actor = res.locals.auth as AuthenticatedUser;
    if (actor.chainId !== LOCAL_CHAIN_ID) { res.status(409).json({error:"Authenticate on the local Hardhat network"}); return; }
    try {
      const v = await verifiedRegistry(pool);
      const address = getAddress(actor.address);
      const permissions = await Promise.all(v.rows.map(async d => {
        const blockNumber = d.contract_version===1?v.v1.blockNumber:v.v2.blockNumber;
        const authorized = await publicClient.readContract({address:getAddress(d.contract_address),abi:roleReadAbi,functionName:"hasRole",args:[ORGANIZER_ROLE,address],blockNumber});
        return {registryId:d.id,contractVersion:d.contract_version,variant:d.variant,contractAddress:d.contract_address,authorized,blockNumber:blockNumber.toString()};
      }));
      await assertVersionSnapshots(v);
      res.json({userId:actor.userId,address,chainId:LOCAL_CHAIN_ID,applicationOrganizer:true,permissions});
    } catch (e) { unavailable(res,e); }
  });
  // These are diagnostic reads of public on-chain information, not event metadata or purchase endpoints.
  router.use("/v2",requireSession(pool),requireRole("ORGANIZER"),(_req,res,next) => {
    const actor = res.locals.auth as AuthenticatedUser;
    if (actor.chainId!==LOCAL_CHAIN_ID) { res.status(409).json({error:"Authenticate on the local Hardhat network"}); return; }
    next();
  });
  router.get("/v2/:variant/events/:eventId",async (req,res) => {
    const variant=variantOf(req.params.variant), eventId=validIdentifier(req.params.eventId);
    if (!variant||eventId===null) {res.status(400).json({error:"Invalid variant or event ID"});return;}
    try {
      const v=await verifiedRegistry(pool);
      const data=await readEventV2(v.v2,variant,eventId);
      if(!data){res.status(404).json({error:"Event not found"});return;}
      res.json(data);
    }catch(e){unavailable(res,e);}
  });
  router.get("/v2/:variant/events/:eventId/categories/:categoryId",async(req,res)=>{
    const variant=variantOf(req.params.variant),eventId=validIdentifier(req.params.eventId),categoryId=validIdentifier(req.params.categoryId);
    if(!variant||eventId===null||categoryId===null){res.status(400).json({error:"Invalid variant or identifier"});return;}
    try{
      const v=await verifiedRegistry(pool);const data=await readCategoryV2(v.v2,variant,eventId,categoryId);
      if(!data){res.status(404).json({error:"Category not found"});return;}res.json(data);
    }catch(e){unavailable(res,e);}
  });
  router.get("/v2/:variant/events/:eventId/categories/:categoryId/seats/:seatKey",async(req,res)=>{
    const variant=variantOf(req.params.variant),eventId=validIdentifier(req.params.eventId),categoryId=validIdentifier(req.params.categoryId);
    const key=req.params.seatKey;
    if(!variant||eventId===null||categoryId===null||typeof key!=="string"||!/^0x[0-9a-fA-F]{64}$/.test(key)){res.status(400).json({error:"Invalid variant, identifier or seat key"});return;}
    try{
      const v=await verifiedRegistry(pool);const data=await readSeatV2(v.v2,variant,eventId,categoryId,key.toLowerCase() as Hex);
      if(!data){res.status(404).json({error:"Category not found"});return;}res.json(data);
    }catch(e){unavailable(res,e);}
  });
  return router;
}
