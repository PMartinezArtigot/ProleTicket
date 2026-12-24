import { safeNetworkError } from "../blockchain/network.js";
import { CHAIN_ID } from "../blockchain/network.js";
import { Router } from 'express';
import type { Request, Response, RequestHandler } from 'express';
import type { Pool } from 'pg';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { requireSession, requireRole, requireTrustedOrigin } from '../middleware/authorize.js';
import { SESSION_COOKIE } from '../auth/session.js';
import type { AuthenticatedUser } from '../auth/session.js';
import { EventError, same } from '../blockchain/eventTransactionsV2.js';
import { availability,reserve,myOrders,cancelReservation } from '../services/reservationService.js';
const uuid=z.string().uuid().transform(x=>x.toLowerCase());
export const identitySchema=z.object({expectedUserId:uuid,expectedWallet:z.string().regex(/^0x[0-9a-fA-F]{40}$/)}).strict();
export const reservationSchema=identitySchema.extend({eventId:uuid,categoryId:uuid,seatId:uuid.optional(),requestKey:uuid}).strict();
const availabilityQuery=z.object({seatId:uuid.optional()}).strict();
const listQuery=z.object({offset:z.string().regex(/^(0|[1-9][0-9]{0,5})$/).default('0').transform(Number)}).strict();
function parse<S extends z.ZodTypeAny>(s:S,raw:unknown):z.output<S>{const r=s.safeParse(raw);if(!r.success)throw new EventError(400,'Invalid reservation request');return r.data;}
function actor(res:Response,b?:z.infer<typeof identitySchema>){const a=res.locals.auth as AuthenticatedUser;if(a.chainId!==CHAIN_ID)throw new EventError(403,'Authenticate on the configured network');if(b&&(a.userId!==b.expectedUserId||!same(a.address,b.expectedWallet)))throw new EventError(409,'Session identity changed');return a;}
const run=(fn:(req:Request,res:Response)=>Promise<void>):RequestHandler=>async(req,res)=>{try{await fn(req,res);}catch(e){if(e instanceof EventError){res.status(e.status).json({error:e.message});return;}if(typeof e==='object'&&e!==null&&'code' in e&&String(e.code)==='23505'){res.status(409).json({error:'Reservation conflict; refresh availability'});return;}console.error('[Primary orders]',safeNetworkError(e));res.status(503).json({error:'Reservation service unavailable; retry using the same request key'});}};
export function createPrimaryOrdersRouter(pool:Pool){
 const router=Router();router.use((_req,res,next)=>{res.set('Cache-Control','no-store');next();});
 router.use(rateLimit({windowMs:60_000,limit:60,standardHeaders:true,legacyHeaders:false,message:{error:'Too many reservation requests'}}));
 router.use(requireSession(pool),requireRole('CUSTOMER'),requireTrustedOrigin(new URL(process.env.APP_ORIGIN??'http://localhost:5173')));
 router.get('/availability/:eventId/:categoryId',run(async(req,res)=>{actor(res);res.json(await availability(pool,{eventId:parse(uuid,req.params.eventId),categoryId:parse(uuid,req.params.categoryId),...parse(availabilityQuery,req.query)}));}));
 router.get('/mine',run(async(req,res)=>{res.json(await myOrders(pool,actor(res),parse(listQuery,req.query).offset));}));
 router.post('/',run(async(req,res)=>{const b=parse(reservationSchema,req.body);const r=await reserve(pool,actor(res,b),req.cookies?.[SESSION_COOKIE],b);res.status(r.created?201:200).json(r.order);}));
 router.post('/:id/cancel',run(async(req,res)=>{const b=parse(identitySchema,req.body);res.json(await cancelReservation(pool,actor(res,b),req.cookies?.[SESSION_COOKIE],parse(uuid,req.params.id)));}));
 return router;
}
