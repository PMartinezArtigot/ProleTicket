import 'dotenv/config';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import cookieParser from 'cookie-parser';
import type { AddressInfo } from 'node:net';
import type { Pool } from 'pg';
import { hashToken } from '../src/auth/session.js';
import { createEventsV2Router } from '../src/routes/eventsV2.js';
const id = '00000000-0000-4000-8000-000000000001', other = '00000000-0000-4000-8000-000000000002', wallet = '0x000000000000000000000000000000000000002a', token = 'ab'.repeat(32);
const origin = new URL(process.env.APP_ORIGIN ?? 'http://localhost:5173').origin;
const body = { expectedUserId: id, expectedWallet: wallet, kind: 'CREATE', targetId: other };
function fakePool(opts: {
    roles?: string[];
    chainId?: number;
    expired?: boolean;
    list?: boolean;
    sessionFailure?: boolean;
} = {}) { return { async query(sql: string, args: unknown[]) { if (sql.includes('FROM sessions s')) {
        if (opts.sessionFailure)
            throw new Error('private database details');
        assert.equal(args[0], hashToken(token));
        return { rows: opts.expired ? [] : [{ userId: id, address: wallet, chainId: opts.chainId ?? 31337, roles: opts.roles ?? ['CUSTOMER', 'ORGANIZER'], expiresAt: new Date(Date.now() + 3600000) }] };
    } assert.match(sql, /contract_version=2/); assert.match(sql, /organizer_user_id/); assert.match(sql, /organizer_wallet/); if (opts.list) {
        assert.deepEqual(args, [id, wallet, 0]);
        return { rows: [] };
    } assert.deepEqual(args, [other, id, wallet]); return { rows: [] }; } } as unknown as Pool; }
async function request(pool: Pool, opts: {
    path?: string;
    cookie?: boolean;
    body?: object;
    origin?: string;
} = {}) { const app = express(); app.use(express.json()); app.use(cookieParser()); app.use('/api/events-v2', createEventsV2Router(pool)); const server = app.listen(0, '127.0.0.1'); try {
    await new Promise<void>((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
    const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/events-v2${opts.path ?? '/mine'}`, { method: opts.body ? 'POST' : 'GET', headers: { ...(opts.cookie === false ? {} : { cookie: `pt_session=${token}` }), ...(opts.body ? { 'content-type': 'application/json', origin: opts.origin ?? origin } : {}) }, body: opts.body ? JSON.stringify(opts.body) : undefined });
    return { status: r.status, cache: r.headers.get('cache-control'), body: await r.json() };
}
finally {
    await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve()));
} }
test('unauthenticated and expired sessions rejected', async () => { assert.equal((await request(fakePool(), { cookie: false })).status, 401); assert.equal((await request(fakePool({ expired: true }))).status, 401); });
test('ordinary customers and administrators without organizer role rejected', async () => { for (const roles of [['CUSTOMER'], ['CUSTOMER', 'ADMINISTRATOR']])
    assert.equal((await request(fakePool({ roles }))).status, 403); });
test('wrong network rejected', async () => { assert.equal((await request(fakePool({ chainId: 421614 }))).status, 409); });
test('invalid identifier and unknown fields rejected before RPC', async () => { assert.equal((await request(fakePool(), { path: '/invalid/prepare', body })).status, 400); assert.equal((await request(fakePool(), { path: `/${other}/prepare`, body: { ...body, extra: true } })).status, 400); });
test('wrong origin rejected', async () => { assert.equal((await request(fakePool(), { path: `/${other}/prepare`, body, origin: 'https://example.invalid' })).status, 403); });
test('stale client identity rejected', async () => { assert.equal((await request(fakePool(), { path: `/${other}/prepare`, body: { ...body, expectedUserId: other } })).status, 409); });
test('unknown or another organizer event cannot be prepared', async () => { assert.equal((await request(fakePool(), { path: `/${other}/prepare`, body })).status, 404); });
test('my events lists only v2 rows owned by session and is not cached', async () => { const r = await request(fakePool({ list: true })); assert.equal(r.status, 200); assert.equal(r.cache, 'no-store'); assert.equal(r.body.userId, id); assert.deepEqual(r.body.events, []); });
test('session database failures fail closed without private details', async () => { const r = await request(fakePool({ sessionFailure: true })); assert.equal(r.status, 503); assert(!JSON.stringify(r.body).includes('private database details')); });
