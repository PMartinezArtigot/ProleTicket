import { z } from 'zod';
import type { Pool, PoolClient } from 'pg';
import { categoryPolicySchema, MAX_CATEGORIES, demand } from '../blockchain/eventTransactionsV2.js';
import type { EventV2, CategoryRow } from '../blockchain/eventTransactionsV2.js';
export const identitySchema = { expectedUserId: z.string().uuid(), expectedWallet: z.string().regex(/^0x[0-9a-fA-F]{40}$/) };
export const categorySchema = z.object({ ...identitySchema, name: z.string().trim().min(1).max(100), description: z.string().trim().max(1000), policy: categoryPolicySchema, benefits: z.array(z.object({ bit: z.number().int().refine(b => [1, 2, 4, 8, 16, 32].includes(b)), description: z.string().trim().max(500) }).strict()).max(6) }).strict().refine(b => new Set(b.benefits.map(x => x.bit)).size === b.benefits.length && b.benefits.every(x => (b.policy.benefitsMask & x.bit) === x.bit), 'Invalid benefit descriptions');
export type CategoryInput = z.infer<typeof categorySchema>;
export async function getCategory(db: Pool | PoolClient, eventId: string, id: string) { const c = (await db.query<CategoryRow>('SELECT * FROM ticket_categories WHERE event_uuid=$1 AND id=$2', [eventId, id])).rows[0]; return c ?? null; }
export async function insertCategory(db: PoolClient, event: EventV2, b: CategoryInput) {
    const count = await db.query<{
        n: string;
    }>('SELECT count(*) AS n FROM ticket_categories WHERE event_uuid=$1', [event.id]);
    demand(Number(count.rows[0].n) < MAX_CATEGORIES, 'Prototype category limit reached');
    const p = b.policy;
    const c = (await db.query<CategoryRow>(`INSERT INTO ticket_categories(event_uuid,name,description,max_supply,face_value_minor,max_resale_price_minor,assigned_seating,benefits_mask) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`, [event.id, b.name, b.description, p.maxSupply, p.faceValueMinor, p.maxResalePriceMinor, p.assignedSeating, p.benefitsMask])).rows[0];
    for (const benefit of b.benefits)
        await db.query('INSERT INTO category_benefits(category_uuid,benefits_mask,benefit_bit,description) VALUES($1,$2,$3,$4)', [c.id, p.benefitsMask, benefit.bit, benefit.description]);
    return c;
}
