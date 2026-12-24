import { CHAIN_ID } from "../blockchain/network.js";
import { Router } from 'express';
import type { Request,Response,RequestHandler } from 'express';
import type { Pool } from 'pg';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { requireSession,requireRole,requireTrustedOrigin } from '../middleware/authorize.js';
import { SESSION_COOKIE } from '../auth/session.js';
import type { AuthenticatedUser } from '../auth/session.js';
import { EventError,same } from '../blockchain/eventTransactionsV2.js';
import { identitySchema } from './primaryOrders.js';
import { checkoutStatus,createQuote,authorizeMock } from '../services/primaryCheckout.js';
const uuid=z.string().uuid().transform(x=>x.toLowerCase());
export const mockPaymentSchema=identitySchema.extend({quoteId:uuid,scenario:z.enum(['APPROVE','DECLINE']),assistance:z.array(z.number().int().refine(n=>[1,2,4,8,16,32,64].includes(n))).max(7).refine(a=>new Set(a).size===a.length)}).strict();
function parse<S extends z.ZodTypeAny>(s:S,raw:unknown):z.output<S>{const r=s.safeParse(raw);if(!r.success)throw new EventError(400,'Invalid checkout request');return r.data;}
function actor(res:Response,b?:z.infer<typeof identitySchema>){const a=res.locals.auth as AuthenticatedUser;if(a.chainId!==CHAIN_ID)throw new EventError(403,'Authenticate on the configured network');if(b&&(a.userId!==b.expectedUserId||!same(a.address,b.expectedWallet)))throw new EventError(409,'Session identity changed');return a;}
const run=(fn:(req:Request,res:Response)=>Promise<void>):RequestHandler=>async(req,res)=>{try{await fn(req,res);}catch(e){if(e instanceof EventError){res.status(e.status).json({error:e.message});return;} // Never log checkout request bodies or SQL error details that could contain private selections.
 console.error('[Primary checkout] Operation failed');res.status(503).json({error:'Checkout unavailable; retrieve order status before retrying'});}};
export function createPrimaryCheckoutRouter(pool:Pool){const router=Router();router.use((_req,res,next)=>{res.set('Cache-Control','no-store');next();});router.use(rateLimit({windowMs:60000,limit:40,standardHeaders:true,legacyHeaders:false,message:{error:'Too many checkout requests'}}));router.use(requireSession(pool),requireRole('CUSTOMER'),requireTrustedOrigin(new URL(process.env.APP_ORIGIN??'http://localhost:5173')));
 router.get('/:id',run(async(req,res)=>{res.json(await checkoutStatus(pool,actor(res),parse(uuid,req.params.id)));}));
 router.post('/:id/quote',run(async(req,res)=>{const b=parse(identitySchema,req.body);res.status(201).json(await createQuote(pool,actor(res,b),req.cookies?.[SESSION_COOKIE],parse(uuid,req.params.id)));}));
 router.post('/:id/authorize',run(async(req,res)=>{const b=parse(mockPaymentSchema,req.body);res.json(await authorizeMock(pool,actor(res,b),req.cookies?.[SESSION_COOKIE],parse(uuid,req.params.id),b.quoteId,b.scenario,b.assistance));}));return router;}
