import { Router } from 'express';
import type { Request, Response, RequestHandler, ErrorRequestHandler } from 'express';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { getAddress } from 'viem';
import type { Hex } from 'viem';
import { requireSession, requireRole, requireTrustedOrigin } from '../middleware/authorize.js';
import { readSession, SESSION_COOKIE } from '../auth/session.js';
import type { AuthenticatedUser } from '../auth/session.js';
import { publicClient, LOCAL_CHAIN_ID } from '../blockchain/client.js';
import { VARIANTS } from '../blockchain/deployments.js';
import { verifiedRegistry, assertVersionSnapshots } from '../blockchain/deploymentRegistry.js';
import { EventError, demand, configV2Schema, createDataV2, deploymentFor, assertOrganizerV2, eventPolicy, categoryPolicy, canonical, operationData, verifyV2Transaction, same } from '../blockchain/eventTransactionsV2.js';
import type { EventV2, CategoryRow, BatchRow, Operation, VerifiedRegistry } from '../blockchain/eventTransactionsV2.js';
import { identitySchema, categorySchema, getCategory, insertCategory } from './ticketCategories.js';
import { batchSchema, getBatch, insertBatch } from './seatingInventory.js';
const uuid = z.string().uuid();
const createSchema = z.object({ ...identitySchema, variant: z.enum(VARIANTS), title: z.string().trim().min(1).max(120), venue: z.string().trim().min(1).max(160), description: z.string().trim().max(2000), config: configV2Schema }).strict();
const actionSchema = z.object({ ...identitySchema, kind: z.enum(['CREATE', 'CATEGORY', 'SEATS', 'PUBLISH']), targetId: uuid }).strict();
const confirmSchema = actionSchema.extend({ txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/) }).strict();
type Action = z.infer<typeof actionSchema>;
type DB = Pool | PoolClient;
function parse<S extends z.ZodTypeAny>(s: S, raw: unknown): z.output<S> { const r = s.safeParse(raw); if (!r.success)
    throw new EventError(400, 'Invalid v2 request or configuration'); return r.data; }
function actor(res: Response, b?: {
    expectedUserId: string;
    expectedWallet: string;
}) { const a = res.locals.auth as AuthenticatedUser; demand(a.chainId === LOCAL_CHAIN_ID, 'Authenticate on Hardhat'); if (b)
    demand(a.userId === b.expectedUserId && same(a.address, b.expectedWallet), 'Session identity changed'); return a; }
async function owned(db: DB, a: AuthenticatedUser, id: string, lock = false) { const e = (await db.query<EventV2>(`SELECT * FROM events WHERE contract_version=2 AND id=$1 AND organizer_user_id=$2 AND organizer_wallet=$3${lock ? ' FOR UPDATE' : ''}`, [id, a.userId, a.address.toLowerCase()])).rows[0]; if (!e)
    throw new EventError(404, 'Event not found'); return e; }
async function write<T>(pool: Pool, req: Request, a: AuthenticatedUser, fn: (c: PoolClient) => Promise<T>) { const c = await pool.connect(); try {
    await c.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    await c.query('SELECT pg_advisory_xact_lock(604218,1)');
    await c.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [a.userId]);
    const u = await readSession(c, req.cookies?.[SESSION_COOKIE]);
    if (!u || u.userId !== a.userId || !same(u.address, a.address) || u.chainId !== LOCAL_CHAIN_ID)
        throw new EventError(401, 'Session no longer available');
    if (!u.roles.includes('ORGANIZER'))
        throw new EventError(403, 'Organizer role no longer assigned');
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
}
catch (e) {
    await c.query('ROLLBACK');
    throw e;
}
finally {
    c.release();
} }
const route = (fn: (req: Request, res: Response) => Promise<void>): RequestHandler => async (req, res) => { try {
    await fn(req, res);
}
catch (e) {
    if (e instanceof EventError) {
        res.status(e.status).json({ error: e.message });
        return;
    }
    if (typeof e === 'object' && e !== null && 'code' in e && ['23505', '23514', '23503', '40001', '40P01'].includes(String(e.code))) {
        res.status(409).json({ error: 'Configuration, identity or transaction conflict; refresh and inspect existing records' });
        return;
    }
    console.error('[Events v2]', e instanceof Error ? e.message : 'Unknown error');
    res.status(503).json({ error: 'Event service unavailable; preserve any submitted hash and retry verification' });
} };
async function operation(db: DB, e: EventV2, b: Action): Promise<Operation> {
    if (b.kind === 'CREATE' || b.kind === 'PUBLISH') {
        demand(b.targetId === e.id, 'Event target mismatch');
        return { kind: b.kind, event: e };
    }
    if (b.kind === 'CATEGORY') {
        const c = await getCategory(db, e.id, b.targetId);
        if (!c)
            throw new EventError(404, 'Category not found');
        return { kind: 'CATEGORY', event: e, category: c };
    }
    const r = await getBatch(db, e.id, b.targetId);
    if (!r)
        throw new EventError(404, 'Batch not found');
    const c = await getCategory(db, e.id, r.batch.category_uuid);
    demand(c, 'Category missing');
    return { kind: 'SEATS', event: e, category: c, ...r };
}
function confirmed(op: Operation) { if (op.kind === 'CATEGORY')
    return op.category.creation_tx_hash; if (op.kind === 'SEATS')
    return op.batch.registration_tx_hash; return op.kind === 'CREATE' ? op.event.creation_tx_hash : op.event.publication_tx_hash; }
// Only fixed, internal SQL fragments; request data is always bound separately.
function attempt(op: Operation) { if (op.kind === 'CATEGORY')
    return { table: 'category_transaction_attempts', where: 'category_uuid=$1', cols: 'category_uuid', values: '$1', args: [op.category.id] }; if (op.kind === 'SEATS')
    return { table: 'seat_registration_attempts', where: 'batch_uuid=$1', cols: 'batch_uuid', values: '$1', args: [op.batch.id] }; return { table: 'event_transaction_attempts', where: 'event_uuid=$1 AND action=$2', cols: 'event_uuid,action', values: '$1,$2', args: [op.event.id, op.kind] }; }
async function pending(db: DB, op: Operation) { const q = attempt(op); return !!(await db.query(`SELECT 1 FROM ${q.table} WHERE ${q.where} AND status='PENDING' LIMIT 1`, q.args)).rowCount; }
async function saveCandidate(db: DB, op: Operation, hash: Hex) { const q = attempt(op); await db.query(`INSERT INTO ${q.table}(${q.cols},tx_hash) VALUES(${q.values},$${q.args.length + 1}) ON CONFLICT DO NOTHING`, [...q.args, hash]); }
async function updateAttempt(db: DB, op: Operation, hash: Hex, status: string, detail: string | null) { const q = attempt(op), n = q.args.length; await db.query(`UPDATE ${q.table} SET status=$${n + 2},detail=$${n + 3},checked_at=clock_timestamp() WHERE ${q.where} AND tx_hash=$${n + 1} AND status<>'CONFIRMED'`, [...q.args, hash, status, detail]); }
async function draft(e: EventV2, v: VerifiedRegistry) { demand(!e.publication_tx_hash && (await eventPolicy(e, v))?.status === 'DRAFT', 'Requires a verified unpublished draft'); }
async function readyToPublish(pool: DB, e: EventV2, v: VerifiedRegistry, confirming = false) {
    const p = await eventPolicy(e, v);
    demand(p && (confirming ? p.status !== 'DRAFT' : p.status === 'DRAFT') && p.missingSeatCount === '0', 'Event not ready for publication');
    const categories = (await pool.query<CategoryRow>('SELECT * FROM ticket_categories WHERE event_uuid=$1 ORDER BY id', [e.id])).rows;
    demand(categories.length > 0 && BigInt(categories.length) === BigInt(p.categoryCount), 'Database and blockchain category inventories differ');
    demand(categories.reduce((s, c) => s + BigInt(c.max_supply), 0n) === BigInt(p.configuredSupply), 'Configured supply differs');
    for (const c of categories) {
        const cp = await categoryPolicy(e, c, v);
        demand(cp.inventoryComplete, 'On-chain seating incomplete');
        const rows = (await pool.query<BatchRow & {
            n: string;
        }>(`SELECT b.*, (SELECT count(*) FROM event_seats s WHERE s.batch_uuid=b.id) AS n FROM seat_registration_batches b WHERE b.category_uuid=$1`, [c.id])).rows;
        demand(rows.every(b => b.registration_tx_hash !== null), 'Unconfirmed seat batches remain');
        const count = rows.reduce((s, b) => s + BigInt(b.n), 0n);
        demand(count === (c.assigned_seating ? BigInt(c.max_supply) : 0n) && count === BigInt(cp.registeredSeatCount), 'Database and on-chain seat counts differ');
        for (const b of rows)
            await canonical(v, b.registration_block_number, b.registration_block_hash);
    }
    await assertVersionSnapshots(v);
}
async function checkPrepare(pool: DB, op: Operation, v: VerifiedRegistry) { const e = op.event; const d = deploymentFor(e, v); await assertOrganizerV2(v, d, e.organizer_wallet); demand(!confirmed(op), 'Operation already confirmed'); demand(!await pending(pool, op), 'Unresolved hash; verify original transaction'); if (op.kind !== 'CREATE')
    await draft(e, v); if (op.kind === 'SEATS')
    await categoryPolicy(e, op.category, v); if (op.kind === 'PUBLISH')
    await readyToPublish(pool, e, v); const data = operationData(op); try {
    await publicClient.call({ account: getAddress(e.organizer_wallet), to: getAddress(e.contract_address), data, blockNumber: v.v2.blockNumber });
}
catch {
    throw new EventError(409, 'Transaction simulation failed; check policy, deadlines and permissions');
} await assertVersionSnapshots(v); return data; }
async function applyEvidence(db: DB, op: Operation, hash: Hex, ev: Extract<Awaited<ReturnType<typeof verifyV2Transaction>>, {
    status: 'CONFIRMED';
}>) { const fields = [hash, ev.blockNumber, ev.blockHash]; if (op.kind === 'CREATE')
    await db.query('UPDATE events SET event_id=$2,creation_tx_hash=$3,creation_block_number=$4,creation_block_hash=$5 WHERE id=$1', [op.event.id, ev.onchainId, ...fields]);
else if (op.kind === 'PUBLISH')
    await db.query('UPDATE events SET publication_tx_hash=$2,publication_block_number=$3,publication_block_hash=$4 WHERE id=$1', [op.event.id, ...fields]);
else if (op.kind === 'CATEGORY')
    await db.query('UPDATE ticket_categories SET category_id=$2,creation_tx_hash=$3,creation_block_number=$4,creation_block_hash=$5 WHERE id=$1', [op.category.id, ev.onchainId, ...fields]);
else if (op.kind === 'SEATS')
    await db.query('UPDATE seat_registration_batches SET registration_tx_hash=$2,registration_block_number=$3,registration_block_hash=$4 WHERE id=$1', [op.batch.id, ...fields]); }
export function createEventsV2Router(pool: Pool) {
    const router = Router();
    router.use(requireSession(pool), requireRole('ORGANIZER'), requireTrustedOrigin(new URL(process.env.APP_ORIGIN ?? 'http://localhost:5173')));
    router.get('/mine', route(async (req, res) => { const a = actor(res), offset = parse(z.coerce.number().int().min(0).max(100000), req.query.offset ?? 0); const r = await pool.query<EventV2>('SELECT * FROM events WHERE contract_version=2 AND organizer_user_id=$1 AND organizer_wallet=$2 ORDER BY created_at DESC,id DESC LIMIT 21 OFFSET $3', [a.userId, a.address.toLowerCase(), offset]); res.json({ userId: a.userId, address: a.address, chainId: a.chainId, events: r.rows.slice(0, 20), hasMore: r.rows.length > 20 }); }));
    router.get('/:id', route(async (req, res) => { const a = actor(res), id = parse(uuid, req.params.id); const c = await pool.connect(); let payload; try {
        await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const event = await owned(c, a, id);
        const categories = (await c.query('SELECT * FROM ticket_category_inventory WHERE event_uuid=$1 ORDER BY created_at,id', [id])).rows;
        const batches = (await c.query(`SELECT b.*, (SELECT count(*) FROM event_seats s WHERE s.batch_uuid=b.id) AS seat_count FROM seat_registration_batches b WHERE event_uuid=$1 ORDER BY created_at,id`, [id])).rows;
        const seats = (await c.query('SELECT id,category_uuid,batch_uuid,section_code,section_name,row_label,seat_label,wheelchair_accessible,companion_seat,registration_confirmed FROM event_seat_inventory WHERE event_uuid=$1 ORDER BY batch_uuid,batch_position', [id])).rows;
        const benefits = (await c.query('SELECT b.* FROM category_benefits b JOIN ticket_categories c ON c.id=b.category_uuid WHERE c.event_uuid=$1', [id])).rows;
        const attempts = (await c.query(`SELECT action AS kind,event_uuid AS target_id,tx_hash,status,detail,created_at FROM event_transaction_attempts WHERE event_uuid=$1 UNION ALL SELECT 'CATEGORY',a.category_uuid,a.tx_hash,a.status,a.detail,a.created_at FROM category_transaction_attempts a JOIN ticket_categories c ON c.id=a.category_uuid WHERE c.event_uuid=$1 UNION ALL SELECT 'SEATS',a.batch_uuid,a.tx_hash,a.status,a.detail,a.created_at FROM seat_registration_attempts a JOIN seat_registration_batches b ON b.id=a.batch_uuid WHERE b.event_uuid=$1 ORDER BY created_at DESC`, [id])).rows;
        payload = { event, categories, batches, seats, benefits, attempts };
        await c.query('COMMIT');
    }
    catch (e) {
        await c.query('ROLLBACK');
        throw e;
    }
    finally {
        c.release();
    } let chainStatus = 'UNAVAILABLE'; try {
        const v = await verifiedRegistry(pool);
        chainStatus = (await eventPolicy(payload.event, v))?.status ?? 'PENDING_CREATE';
        await assertVersionSnapshots(v);
    }
    catch (e) {
        chainStatus = e instanceof EventError ? 'STALE' : 'UNAVAILABLE';
    } res.json({ userId: a.userId, address: a.address, chainId: a.chainId, ...payload, chainStatus }); }));
    router.post('/', route(async (req, res) => { const b = parse(createSchema, req.body), a = actor(res, b), v = await verifiedRegistry(pool); const d = v.rows.find(d => d.contract_version === 2 && d.variant === b.variant); demand(d, 'Missing deployment'); await assertOrganizerV2(v, d, getAddress(a.address)); const data = createDataV2(b.config); try {
        await publicClient.call({ account: getAddress(a.address), to: getAddress(d.contract_address), data, blockNumber: v.v2.blockNumber });
    }
    catch {
        throw new EventError(409, 'Creation simulation failed');
    } await assertVersionSnapshots(v); const event = await write(pool, req, a, async (c) => (await c.query<EventV2>(`INSERT INTO events(organizer_user_id,organizer_wallet,variant,chain_id,contract_address,genesis_block_hash,deployment_block_hash,title,venue,description,config,creation_data,contract_version,deployment_uuid) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,2,$13) RETURNING *`, [a.userId, a.address.toLowerCase(), d.variant, d.chain_id, d.contract_address, d.genesis_block_hash, d.deployment_block_hash, b.title, b.venue, b.description, JSON.stringify(b.config), data, d.id])).rows[0]); res.status(201).json({ event }); }));
    router.post('/:id/categories', route(async (req, res) => { const b = parse(categorySchema, req.body), a = actor(res, b), id = parse(uuid, req.params.id), e = await owned(pool, a, id), v = await verifiedRegistry(pool); await assertOrganizerV2(v, deploymentFor(e, v), getAddress(a.address)); await draft(e, v); await assertVersionSnapshots(v); const category = await write(pool, req, a, async (c) => { const current = await owned(c, a, id, true); demand(current.configuration_revision === e.configuration_revision && !current.publication_tx_hash, 'Configuration changed; refresh'); return insertCategory(c, current, b); }); res.status(201).json({ category }); }));
    router.post('/:id/categories/:categoryId/batches', route(async (req, res) => { const b = parse(batchSchema, req.body), a = actor(res, b), id = parse(uuid, req.params.id), cid = parse(uuid, req.params.categoryId), e = await owned(pool, a, id), cat = await getCategory(pool, id, cid); if (!cat)
        throw new EventError(404, 'Category not found'); const v = await verifiedRegistry(pool); await assertOrganizerV2(v, deploymentFor(e, v), getAddress(a.address)); await draft(e, v); await categoryPolicy(e, cat, v); await assertVersionSnapshots(v); const batch = await write(pool, req, a, async (c) => { const current = await owned(c, a, id, true); demand(current.configuration_revision === e.configuration_revision && !current.publication_tx_hash, 'Configuration changed; refresh'); return insertBatch(c, current, cat, b); }); res.status(201).json({ batch }); }));
    router.post('/:id/prepare', route(async (req, res) => { const b = parse(actionSchema, req.body), a = actor(res, b), id = parse(uuid, req.params.id), e = await owned(pool, a, id), op = await operation(pool, e, b), v = await verifiedRegistry(pool); const data = await checkPrepare(pool, op, v); const current = await owned(pool, a, id); demand(current.configuration_revision === e.configuration_revision && current.creation_tx_hash === e.creation_tx_hash && current.publication_tx_hash === e.publication_tx_hash, 'Configuration changed; refresh'); res.json({ eventId: id, targetId: b.targetId, kind: b.kind, chainId: LOCAL_CHAIN_ID, account: getAddress(a.address), to: getAddress(e.contract_address), data, value: '0' }); }));
    router.post('/:id/confirm', route(async (req, res) => {
        const b = parse(confirmSchema, req.body), a = actor(res, b), id = parse(uuid, req.params.id), hash = b.txHash.toLowerCase() as Hex;
        const op = await write(pool, req, a, async (c) => { const e = await owned(c, a, id, true), op = await operation(c, e, b); const existing = confirmed(op); demand(!existing || same(existing, hash), 'Different transaction already confirmed'); operationData(op); await saveCandidate(c, op, hash); return op; });
        const v = await verifiedRegistry(pool), ev = await verifyV2Transaction(op, hash, v);
        if (ev.status === 'CONFIRMED' && op.kind === 'PUBLISH')
            await readyToPublish(pool, op.event, v, true);
        await assertVersionSnapshots(v);
        await write(pool, req, a, async (c) => { const e = await owned(c, a, id, true), latest = await operation(c, e, b), existing = confirmed(latest); demand(!existing || same(existing, hash), 'Different transaction already confirmed'); if (existing) {
            demand(ev.status === 'CONFIRMED', 'Previously recorded evidence no longer verifiable');
            await updateAttempt(c, latest, hash, 'CONFIRMED', null);
            return;
        } demand(e.configuration_revision === op.event.configuration_revision && e.creation_tx_hash === op.event.creation_tx_hash && e.publication_tx_hash === op.event.publication_tx_hash && same(operationData(latest), operationData(op)), 'Configuration changed; verify original hash again'); if (ev.status === 'CONFIRMED')
            await applyEvidence(c, latest, hash, ev); await updateAttempt(c, latest, hash, ev.status, 'detail' in ev ? ev.detail : null); });
        res.status(ev.status === 'PENDING' ? 202 : 200).json({ ...ev, txHash: hash });
    }));
    const onError: ErrorRequestHandler = (err, _req, res, next) => { if (res.headersSent) {
        next(err);
        return;
    } console.error('[Events v2 middleware]', err instanceof Error ? err.message : 'Unknown error'); res.status(503).json({ error: 'Event service unavailable' }); };
    router.use(onError);
    return router;
}
