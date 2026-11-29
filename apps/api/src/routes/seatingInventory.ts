import { z } from 'zod';
import type { Pool, PoolClient } from 'pg';
import type { Hex } from 'viem';
import { normalizeSeatLabel, seatKey, demand } from '../blockchain/eventTransactionsV2.js';
import type { EventV2, CategoryRow, BatchRow } from '../blockchain/eventTransactionsV2.js';
import { identitySchema } from './ticketCategories.js';
export const batchSchema = z.object({ ...identitySchema, sectionCode: z.string().min(1).max(40), sectionName: z.string().trim().min(1).max(100), seats: z.array(z.object({ row: z.string().min(1).max(30), seat: z.string().min(1).max(30), wheelchairAccessible: z.boolean(), companionSeat: z.boolean() }).strict()).min(1).max(100) }).strict();
export type BatchInput = z.infer<typeof batchSchema>;
export function normalizedBatch(b: BatchInput) { const code = normalizeSeatLabel(b.sectionCode, 40); const seats = b.seats.map(s => ({ ...s, row: normalizeSeatLabel(s.row), seat: normalizeSeatLabel(s.seat), key: seatKey(code, s.row, s.seat) })); demand(new Set(seats.map(s => s.key)).size === seats.length, 'Duplicate physical seat in batch'); return { code, seats }; }
export async function getBatch(db: Pool | PoolClient, eventId: string, id: string) {
    const batch = (await db.query<BatchRow>('SELECT * FROM seat_registration_batches WHERE event_uuid=$1 AND id=$2', [eventId, id])).rows[0];
    if (!batch)
        return null;
    const rows = (await db.query<{
        seat_key: Hex;
        batch_position: number;
        section_code: string;
        row_label: string;
        seat_label: string;
    }>(`SELECT seat_key,batch_position,section_code,row_label,seat_label FROM event_seat_inventory WHERE batch_uuid=$1 ORDER BY batch_position`, [id])).rows;
    demand(rows.length > 0 && rows.length <= 100 && rows.every((r, i) => r.batch_position === i + 1 && r.seat_key === seatKey(r.section_code, r.row_label, r.seat_label)), 'Stored batch order or seat key mismatch');
    return { batch, keys: rows.map(r => r.seat_key) };
}
// All rows and the seal are committed atomically. No empty/open batch survives failure.
export async function insertBatch(db: PoolClient, event: EventV2, c: CategoryRow, b: BatchInput) {
    demand(c.category_id && c.assigned_seating, 'Confirmed assigned-seating category required');
    const { code, seats } = normalizedBatch(b);
    let sec = (await db.query<{
        id: string;
        name: string;
    }>('SELECT id,name FROM event_sections WHERE event_uuid=$1 AND code=$2', [event.id, code])).rows[0];
    if (!sec)
        sec = (await db.query<{
            id: string;
            name: string;
        }>('INSERT INTO event_sections(event_uuid,code,name) VALUES($1,$2,$3) RETURNING id,name', [event.id, code, b.sectionName])).rows[0];
    demand(sec.name === b.sectionName, 'Existing section has a different display name');
    const batch = (await db.query<BatchRow>('INSERT INTO seat_registration_batches(event_uuid,category_uuid) VALUES($1,$2) RETURNING *', [event.id, c.id])).rows[0];
    for (const [i, s] of seats.entries())
        await db.query(`INSERT INTO event_seats(event_uuid,category_uuid,section_uuid,row_label,seat_label,seat_key,wheelchair_accessible,companion_seat,batch_uuid,batch_position) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [event.id, c.id, sec.id, s.row, s.seat, s.key, s.wheelchairAccessible, s.companionSeat, batch.id, i + 1]);
    return (await db.query<BatchRow>('UPDATE seat_registration_batches SET sealed_at=clock_timestamp() WHERE id=$1 RETURNING *', [batch.id])).rows[0];
}
