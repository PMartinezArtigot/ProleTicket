import { safeNetworkError } from "../blockchain/network.js";
import { Router } from 'express';
import type { Request, Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import type { Hex } from 'viem';
import { publicClient } from '../blockchain/client.js';
import { verifiedRegistry, assertVersionSnapshots } from '../blockchain/deploymentRegistry.js';
import { EventError, eventPolicy, categoryPolicy, canonical, verifyV2Transaction, same, seatKey } from '../blockchain/eventTransactionsV2.js';
import type { EventV2, CategoryRow, VerifiedRegistry } from '../blockchain/eventTransactionsV2.js';
import { BENEFITS, readSeatV2 } from '../blockchain/eventManagerV2.js';

const uuid = z.string().uuid();
const page = z.object({ offset: z.string().regex(/^(0|[1-9][0-9]{0,6})$/).default('0').transform(Number).pipe(z.number().int().max(1_000_000)), q: z.string().trim().max(120).default(''), variant: z.enum(['ERC721','ERC1155']).optional() }).strict();
const seatPage = z.object({ after: uuid.optional(), section: z.string().regex(/^[A-Z0-9][A-Z0-9_-]{0,39}$/).optional() }).strict();
const PAGE_SIZE = 6, SEAT_PAGE_SIZE = 50;
export const publicListQuery = page;
export const publicSeatQuery = seatPage;
export function isPublicPolicy(status: string, admissionEndsAt: string, blockTime: bigint) {
  return status === 'PUBLISHED' && BigInt(admissionEndsAt) > blockTime;
}
function notFound(): never { throw new EventError(404, 'Event or category not found'); }
function integrity(ok: unknown): asserts ok { if (!ok) throw new EventError(404, 'Event or category not found'); }
function input<S extends z.ZodTypeAny>(schema: S, x: unknown): z.output<S> {
  const r = schema.safeParse(x); if (!r.success) throw new EventError(400, 'Invalid catalogue request'); return r.data;
}
export function publicSummary(e: EventV2, saleOpen: boolean, block: string) {
  // Explicit projection; never expose organizer UUID, wallet, tx attempts or private data.
  return { id:e.id, title:e.title, venue:e.venue, description:e.description, variant:e.variant,
    capacity:e.config.maxSupply, saleStartsAt:e.config.saleStartsAt, saleEndsAt:e.config.saleEndsAt,
    admissionStartsAt:e.config.admissionStartsAt, admissionEndsAt:e.config.admissionEndsAt,
    saleOpen, verifiedBlock:block, purchaseEnabled:false as const };
}
export interface CatalogueReader {
  list(query: z.infer<typeof page>): Promise<unknown>;
  detail(id: string): Promise<unknown>;
  seats(id: string, categoryId: string, query: z.infer<typeof seatPage>): Promise<unknown>;
}
interface SeatRow { id:string; section_code:string; section_name:string; row_label:string; seat_label:string; seat_key:Hex; wheelchair_accessible:boolean; companion_seat:boolean; registration_confirmed:boolean; registration_block_number:string; registration_block_hash:Hex }
interface InventoryCategory extends CategoryRow { configured_seats:string; confirmed_seats:string }
const ids = (v:VerifiedRegistry) => v.rows.filter(d=>d.contract_version===2).map(d=>d.id);
const visibleSQL = 'contract_version=2 AND deployment_uuid=ANY($1::uuid[]) AND event_id IS NOT NULL AND publication_tx_hash IS NOT NULL';
async function snapshot<T>(pool:Pool, fn:(db:PoolClient,v:VerifiedRegistry,time:bigint)=>Promise<T>) {
  const v=await verifiedRegistry(pool);
  const b=await publicClient.getBlock({blockNumber:v.v2.blockNumber});
  if (!same(b.hash,v.v2.blockHash)) throw new Error('Catalogue snapshot changed');
  const db=await pool.connect();
  try { await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const result=await fn(db,v,b.timestamp); await assertVersionSnapshots(v); await db.query('COMMIT'); return result;
  } catch(e) { await db.query('ROLLBACK'); throw e; } finally { db.release(); }
}
async function checkEvent(e:EventV2,v:VerifiedRegistry,time:bigint) {
  integrity(e.event_id && e.creation_tx_hash && e.publication_tx_hash);
  const p=await eventPolicy(e,v);
  integrity(p && isPublicPolicy(p.status,p.config.admissionEndsAt,time) && p.missingSeatCount==='0');
  const evidence=await verifyV2Transaction({kind:'PUBLISH',event:e},e.publication_tx_hash,v);
  integrity(evidence.status==='CONFIRMED' && evidence.onchainId===e.event_id && evidence.blockNumber===e.publication_block_number && same(evidence.blockHash,e.publication_block_hash));
  return p;
}
async function loadEvent(db:PoolClient,v:VerifiedRegistry,id:string) {
  const e=(await db.query<EventV2>(`SELECT * FROM events WHERE ${visibleSQL} AND id=$2`,[ids(v),id])).rows[0];
  if (!e) return notFound(); return e;
}
async function checkCategories(db:PoolClient,e:EventV2,v:VerifiedRegistry,p:Awaited<ReturnType<typeof checkEvent>>) {
  const rows=(await db.query<InventoryCategory>('SELECT * FROM ticket_category_inventory WHERE event_uuid=$1 ORDER BY category_id,id LIMIT 101',[e.id])).rows;
  integrity(rows.length>0 && rows.length<=100 && BigInt(rows.length)===BigInt(p.categoryCount));
  integrity(rows.reduce((n,c)=>n+BigInt(c.max_supply),0n)===BigInt(p.configuredSupply));
  const descriptions=(await db.query<{category_uuid:string;benefit_bit:number;description:string}>('SELECT b.category_uuid,b.benefit_bit,b.description FROM category_benefits b JOIN ticket_categories c ON c.id=b.category_uuid WHERE c.event_uuid=$1',[e.id])).rows;
  const categories=[];
  for(const c of rows) {
    integrity(c.creation_tx_hash && c.category_id);
    const cp=await categoryPolicy(e,c,v);
    const expected=c.assigned_seating?c.max_supply:'0';
    integrity(cp.inventoryComplete && cp.registeredSeatCount===expected && c.configured_seats===expected && c.confirmed_seats===expected);
    categories.push({id:c.id,name:c.name,description:c.description,capacity:c.max_supply,faceValueMinor:c.face_value_minor,maxResalePriceMinor:c.max_resale_price_minor,assignedSeating:c.assigned_seating,registeredSeats:cp.registeredSeatCount,
      benefits:BENEFITS.filter(([bit])=>(BigInt(c.benefits_mask)&bit)===bit).map(([bit,key])=>({key,description:descriptions.find(x=>x.category_uuid===c.id&&x.benefit_bit===Number(bit))?.description??''}))});
  }
  return {rows,categories};
}
function hidden(error:unknown) { return error instanceof EventError && [404,409].includes(error.status); }
export function createCatalogueReader(pool:Pool):CatalogueReader {
  return {
    list:query=>snapshot(pool,async(db,v,time)=>{
      const candidates=(await db.query<EventV2>(`SELECT * FROM events WHERE ${visibleSQL} AND ($2='' OR strpos(lower(title||' '||venue),lower($2))>0) AND ($3::text IS NULL OR variant=$3) ORDER BY created_at DESC,id DESC LIMIT $4 OFFSET $5`,[ids(v),query.q,query.variant??null,PAGE_SIZE+1,query.offset])).rows;
      const events=[];
      for(const e of candidates.slice(0,PAGE_SIZE)) { try { const p=await checkEvent(e,v,time); await checkCategories(db,e,v,p); events.push(publicSummary(e,p.eligibility.primarySaleOpen,p.blockNumber)); } catch(error) { if(!hidden(error)) throw error; } }
      return {events,nextOffset:candidates.length>PAGE_SIZE&&query.offset+PAGE_SIZE<=1_000_000?query.offset+PAGE_SIZE:null};
    }),
    detail:id=>snapshot(pool,async(db,v,time)=>{
      const e=await loadEvent(db,v,id); const p=await checkEvent(e,v,time); const {categories}=await checkCategories(db,e,v,p);
      return {event:publicSummary(e,p.eligibility.primarySaleOpen,p.blockNumber),categories};
    }),
    seats:(id,categoryId,query)=>snapshot(pool,async(db,v,time)=>{
      const e=await loadEvent(db,v,id); const p=await checkEvent(e,v,time); const {rows}=await checkCategories(db,e,v,p);
      const c=rows.find(x=>x.id===categoryId); integrity(c && c.assigned_seating && c.category_id);
      const seats=(await db.query<SeatRow>(`SELECT id,section_code,section_name,row_label,seat_label,seat_key,wheelchair_accessible,companion_seat,registration_confirmed,registration_block_number,registration_block_hash FROM event_seat_inventory WHERE event_uuid=$1 AND category_uuid=$2 AND registration_confirmed AND ($3::uuid IS NULL OR id>$3) AND ($4::text IS NULL OR section_code=$4) ORDER BY id LIMIT $5`,[id,categoryId,query.after??null,query.section??null,SEAT_PAGE_SIZE+1])).rows;
      const result=[]; const checked=new Set<string>();
      for(const s of seats.slice(0,SEAT_PAGE_SIZE)) {
        const block=`${s.registration_block_number}:${s.registration_block_hash}`;
        if(!checked.has(block)){await canonical(v,s.registration_block_number,s.registration_block_hash);checked.add(block);}
        integrity(same(seatKey(s.section_code,s.row_label,s.seat_label),s.seat_key));
        const actual=await readSeatV2(v.v2,e.variant,BigInt(e.event_id!),BigInt(c.category_id),s.seat_key);
        integrity(actual?.validInventoryMember && actual.registeredCategoryId===c.category_id);
        result.push({id:s.id,sectionCode:s.section_code,sectionName:s.section_name,row:s.row_label,seat:s.seat_label,wheelchairAccessible:s.wheelchair_accessible,companionSeat:s.companion_seat,inventoryStatus:'REGISTERED'});
      }
      return {eventId:id,categoryId,seats:result,nextAfter:seats.length>SEAT_PAGE_SIZE?result.at(-1)!.id:null,purchaseEnabled:false};
    }),
  };
}
export function createPublicEventsRouter(pool:Pool, reader:CatalogueReader=createCatalogueReader(pool)) {
  const router=Router();
  router.use((_req,res,next)=>{res.set('Cache-Control','no-store');next();});
  router.use(rateLimit({windowMs:60_000,limit:60,standardHeaders:true,legacyHeaders:false,message:{error:'Too many catalogue requests'}}));
  const run=(fn:(req:Request)=>Promise<unknown>)=>async(req:Request,res:Response)=>{
    try { res.json(await fn(req)); }
    catch(e){ if(hidden(e)){res.status(404).json({error:'Event or category not found'});return;} if(e instanceof EventError&&e.status===400){res.status(400).json({error:e.message});return;} console.error('[Public catalogue]',safeNetworkError(e));res.status(503).json({error:'Catalogue verification unavailable'}); }
  };
  router.get('/',run(req=>reader.list(input(page,req.query))));
  router.get('/:id',run(req=>reader.detail(input(uuid,req.params.id))));
  router.get('/:id/categories/:categoryId/seats',run(req=>reader.seats(input(uuid,req.params.id),input(uuid,req.params.categoryId),input(seatPage,req.query))));
  router.use((_req,res)=>{res.status(405).json({error:'Catalogue is read-only'});});
  return router;
}
