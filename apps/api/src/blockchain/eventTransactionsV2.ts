import { encodeFunctionData, encodeAbiParameters, keccak256, parseAbi, parseEventLogs, getAddress, TransactionNotFoundError, TransactionReceiptNotFoundError } from 'viem';
import type { Address, Hex, Transaction, TransactionReceipt } from 'viem';
import { z } from 'zod';
import { publicClient } from './client.js';
import { ORGANIZER_ROLE } from './deployments.js';
import type { Variant } from './deployments.js';
import { verifiedRegistry, assertVersionSnapshots } from './deploymentRegistry.js';
import type { RegisteredDeployment } from './deploymentRegistry.js';
import { eventManagerV2Abi, readEventV2, readCategoryV2 } from './eventManagerV2.js';
import { EventError } from './eventTransactions.js';
export { EventError };
export const MAX_CAPACITY = 100000; // UI/API prototype limit, below SQL/contract limit
export const MAX_CATEGORIES = 100;
const decimal = z.string().regex(/^(0|[1-9][0-9]{0,15})$/);
export const configV2Schema = z.object({ maxSupply: decimal, saleStartsAt: decimal, saleEndsAt: decimal, resaleEndsAt: decimal, admissionStartsAt: decimal, admissionEndsAt: decimal }).strict().refine(c => {
    const [s, a, b, d, e, f] = [c.maxSupply, c.saleStartsAt, c.saleEndsAt, c.resaleEndsAt, c.admissionStartsAt, c.admissionEndsAt].map(Number);
    return s >= 1 && s <= MAX_CAPACITY && a > 0 && a < b && b <= d && d <= e && e < f && f <= 4102444800;
}, 'Invalid supply or schedule');
export const categoryPolicySchema = z.object({ maxSupply: decimal, faceValueMinor: decimal, maxResalePriceMinor: decimal, assignedSeating: z.boolean(), benefitsMask: z.number().int().min(0).max(63) }).strict().refine(c => Number(c.maxSupply) >= 1 && Number(c.maxSupply) <= MAX_CAPACITY && Number(c.faceValueMinor) >= 1 && Number(c.faceValueMinor) <= 10000000 && Number(c.maxResalePriceMinor) <= Number(c.faceValueMinor), 'Invalid category supply or price');
export type ConfigV2 = z.infer<typeof configV2Schema>;
export type CategoryPolicy = z.infer<typeof categoryPolicySchema>;
export type VerifiedRegistry = Awaited<ReturnType<typeof verifiedRegistry>>;
export interface EventV2 {
    id: string;
    organizer_user_id: string;
    organizer_wallet: Address;
    variant: Variant;
    chain_id: number;
    contract_version: number;
    deployment_uuid: string;
    contract_address: Address;
    genesis_block_hash: Hex;
    deployment_block_hash: Hex;
    title: string;
    venue: string;
    description: string;
    config: ConfigV2;
    creation_data: Hex;
    event_id: string | null;
    creation_tx_hash: Hex | null;
    creation_block_number: string | null;
    creation_block_hash: Hex | null;
    publication_tx_hash: Hex | null;
    publication_block_number: string | null;
    publication_block_hash: Hex | null;
    configuration_revision: string;
}
export interface CategoryRow {
    id: string;
    event_uuid: string;
    name: string;
    description: string;
    max_supply: string;
    face_value_minor: string;
    max_resale_price_minor: string;
    assigned_seating: boolean;
    benefits_mask: number;
    category_id: string | null;
    creation_tx_hash: Hex | null;
    creation_block_number: string | null;
    creation_block_hash: Hex | null;
}
export interface BatchRow {
    id: string;
    event_uuid: string;
    category_uuid: string;
    sealed_at: Date | null;
    registration_tx_hash: Hex | null;
    registration_block_number: string | null;
    registration_block_hash: Hex | null;
}
export type Operation = {
    kind: 'CREATE' | 'PUBLISH';
    event: EventV2;
} | {
    kind: 'CATEGORY';
    event: EventV2;
    category: CategoryRow;
} | {
    kind: 'SEATS';
    event: EventV2;
    category: CategoryRow;
    batch: BatchRow;
    keys: Hex[];
};
export const txAbi = parseAbi([
    'function createEvent((uint256 maxSupply,uint256 saleStartsAt,uint256 saleEndsAt,uint256 resaleEndsAt,uint256 admissionStartsAt,uint256 admissionEndsAt) config) returns (uint256 eventId)',
    'function createCategory(uint256 eventId,(uint256 maxSupply,uint256 faceValueMinor,uint256 maxResalePriceMinor,bool assignedSeating,uint256 benefitsMask) category) returns (uint256 categoryId)',
    'function registerSeats(uint256 eventId,uint256 categoryId,bytes32[] seatKeys)',
    'function publishEvent(uint256 eventId)',
    'event EventCreated(uint256 indexed eventId,address indexed organizer,uint256 maxSupply)',
    'event CategoryCreated(uint256 indexed eventId,uint256 indexed categoryId,uint256 maxSupply,uint256 faceValueMinor,uint256 maxResalePriceMinor,bool assignedSeating,uint256 benefitsMask)',
    'event SeatRegistered(uint256 indexed eventId,uint256 indexed categoryId,bytes32 indexed seatKey)',
    'event EventPublished(uint256 indexed eventId,address indexed organizer)',
]);
export const same = (a: string | null | undefined, b: string | null | undefined) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
export function demand(ok: unknown, message: string): asserts ok { if (!ok)
    throw new EventError(409, message); }
export function configTuple(c: ConfigV2) { return { maxSupply: BigInt(c.maxSupply), saleStartsAt: BigInt(c.saleStartsAt), saleEndsAt: BigInt(c.saleEndsAt), resaleEndsAt: BigInt(c.resaleEndsAt), admissionStartsAt: BigInt(c.admissionStartsAt), admissionEndsAt: BigInt(c.admissionEndsAt) }; }
export function categoryTuple(c: CategoryRow) { return { maxSupply: BigInt(c.max_supply), faceValueMinor: BigInt(c.face_value_minor), maxResalePriceMinor: BigInt(c.max_resale_price_minor), assignedSeating: c.assigned_seating, benefitsMask: BigInt(c.benefits_mask) }; }
export function createDataV2(c: ConfigV2): Hex { return encodeFunctionData({ abi: txAbi, functionName: 'createEvent', args: [configTuple(c)] }); }
export function normalizeSeatLabel(value: string, max = 30): string { const raw = value.trim(), s = raw.toUpperCase(); if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(raw) || s.length > max)
    throw new EventError(400, 'Invalid section, row or seat label'); return s; }
export function seatKey(section: string, row: string, seat: string): Hex { return keccak256(encodeAbiParameters([{ type: 'string' }, { type: 'string' }, { type: 'string' }], [normalizeSeatLabel(section, 40), normalizeSeatLabel(row), normalizeSeatLabel(seat)])); }
export function operationData(op: Operation): Hex {
    if (op.kind === 'CREATE') {
        const data = createDataV2(op.event.config);
        demand(same(data, op.event.creation_data), 'Stored creation calldata differs');
        return data;
    }
    demand(op.event.event_id, 'Confirm event creation first');
    const id = BigInt(op.event.event_id);
    if (op.kind === 'PUBLISH')
        return encodeFunctionData({ abi: txAbi, functionName: 'publishEvent', args: [id] });
    if (op.kind === 'CATEGORY')
        return encodeFunctionData({ abi: txAbi, functionName: 'createCategory', args: [id, categoryTuple(op.category)] });
    if (op.kind === 'SEATS') {
        demand(op.category.category_id && op.batch.sealed_at, 'Confirm category and seal batch first');
        demand(op.keys.length > 0 && op.keys.length <= 100 && new Set(op.keys).size === op.keys.length, 'Invalid seat batch');
        return encodeFunctionData({ abi: txAbi, functionName: 'registerSeats', args: [id, BigInt(op.category.category_id), op.keys] });
    }
    throw new EventError(400, 'Invalid operation');
}
export function deploymentFor(e: EventV2, v: VerifiedRegistry): RegisteredDeployment { const d = v.rows.find(d => d.id === e.deployment_uuid); demand(d && d.contract_version === 2 && e.contract_version === 2 && d.variant === e.variant && d.chain_id === e.chain_id && same(d.contract_address, e.contract_address) && same(d.genesis_block_hash, e.genesis_block_hash) && same(d.deployment_block_hash, e.deployment_block_hash), 'Event belongs to a stale or different deployment'); return d; }
export async function assertOrganizerV2(v: VerifiedRegistry, d: RegisteredDeployment, wallet: Address) { demand(await publicClient.readContract({ address: getAddress(d.contract_address), abi: eventManagerV2Abi, functionName: 'hasRole', args: [ORGANIZER_ROLE, getAddress(wallet)], blockNumber: v.v2.blockNumber }), 'On-chain organizer permission missing'); }
export async function canonical(v: VerifiedRegistry, n: string | null, h: Hex | null) { demand(n !== null && h !== null && BigInt(n) <= v.v2.blockNumber, 'Missing or future transaction block'); const b = await publicClient.getBlock({ blockNumber: BigInt(n) }); demand(same(b.hash, h), 'Recorded block is not canonical'); }
export async function eventPolicy(e: EventV2, v: VerifiedRegistry, id = e.event_id) { deploymentFor(e, v); if (e.event_id)
    await canonical(v, e.creation_block_number, e.creation_block_hash); if (e.publication_tx_hash)
    await canonical(v, e.publication_block_number, e.publication_block_hash); if (!id)
    return null; const p = await readEventV2(v.v2, e.variant, BigInt(id)); demand(p && same(p.organizer, e.organizer_wallet) && Object.entries(e.config).every(([k, val]) => p.config[k as keyof ConfigV2] === val), 'On-chain event policy mismatch'); return p; }
export async function categoryPolicy(e: EventV2, c: CategoryRow, v: VerifiedRegistry, id = c.category_id) { demand(e.event_id && id, 'Category not confirmed'); if (c.category_id)
    await canonical(v, c.creation_block_number, c.creation_block_hash); const p = await readCategoryV2(v.v2, e.variant, BigInt(e.event_id), BigInt(id)); demand(p && p.maxSupply === c.max_supply && p.faceValueMinor === c.face_value_minor && p.maxResalePriceMinor === c.max_resale_price_minor && p.assignedSeating === c.assigned_seating && p.benefitsMask === String(c.benefits_mask), 'On-chain category policy mismatch'); return p; }
export function transactionMatches(op: Operation, tx: Pick<Transaction, 'from' | 'to' | 'input' | 'value'>) { return same(tx.from, op.event.organizer_wallet) && same(tx.to, op.event.contract_address) && same(tx.input, operationData(op)) && tx.value === 0n; }
// All logs are decoded with a trusted ABI, then restricted to the intended contract.
export function receiptIdentity(op: Operation, logs: TransactionReceipt['logs']): string | null {
    const list = logs.filter(l => same(l.address, op.event.contract_address));
    if (op.kind === 'CREATE') {
        const a = parseEventLogs({ abi: txAbi, eventName: 'EventCreated', logs: list, strict: true });
        return a.length === 1 && same(a[0].args.organizer, op.event.organizer_wallet) && a[0].args.maxSupply === BigInt(op.event.config.maxSupply) && a[0].args.eventId > 0n ? a[0].args.eventId.toString() : null;
    }
    if (op.kind === 'PUBLISH') {
        const a = parseEventLogs({ abi: txAbi, eventName: 'EventPublished', logs: list, strict: true });
        return a.length === 1 && same(a[0].args.organizer, op.event.organizer_wallet) && a[0].args.eventId.toString() === op.event.event_id ? op.event.event_id : null;
    }
    if (op.kind === 'CATEGORY') {
        const a = parseEventLogs({ abi: txAbi, eventName: 'CategoryCreated', logs: list, strict: true });
        if (a.length !== 1)
            return null;
        const x = a[0].args;
        return x.eventId.toString() === op.event.event_id && x.categoryId > 0n && Object.entries(categoryTuple(op.category)).every(([k, val]) => x[k as keyof ReturnType<typeof categoryTuple>] === val) ? x.categoryId.toString() : null;
    }
    if (op.kind === 'SEATS') {
        const a = parseEventLogs({ abi: txAbi, eventName: 'SeatRegistered', logs: list, strict: true });
        return a.length === op.keys.length && a.every((x, i) => x.args.eventId.toString() === op.event.event_id && x.args.categoryId.toString() === op.category.category_id && same(x.args.seatKey, op.keys[i])) ? op.category.category_id : null;
    }
    return null;
}
export type Evidence = {
    status: 'PENDING' | 'REJECTED' | 'REVERTED';
    detail: string;
} | {
    status: 'CONFIRMED';
    onchainId: string;
    blockNumber: string;
    blockHash: Hex;
};
export async function verifyV2Transaction(op: Operation, hash: Hex, v: VerifiedRegistry): Promise<Evidence> {
    const d = deploymentFor(op.event, v);
    let tx: Transaction, receipt: TransactionReceipt;
    try {
        tx = await publicClient.getTransaction({ hash });
        receipt = await publicClient.getTransactionReceipt({ hash });
    }
    catch (e) {
        if (e instanceof TransactionNotFoundError || e instanceof TransactionReceiptNotFoundError)
            return { status: 'PENDING', detail: 'Transaction or receipt not yet available' };
        throw e;
    }
    if (!same(tx.hash, hash) || !same(receipt.transactionHash, hash) || !transactionMatches(op, tx) || !same(receipt.from, op.event.organizer_wallet) || !same(receipt.to, d.contract_address))
        return { status: 'REJECTED', detail: 'Transaction identity or calldata mismatch' };
    if (receipt.blockNumber > v.v2.blockNumber)
        return { status: 'PENDING', detail: 'Receipt newer than verified snapshot; retry verification' };
    demand(receipt.blockNumber >= BigInt(d.deployment_block_number) && tx.blockNumber === receipt.blockNumber && same(tx.blockHash, receipt.blockHash), 'Transaction block mismatch');
    if (op.kind !== 'CREATE')
        demand(op.event.creation_block_number !== null && receipt.blockNumber >= BigInt(op.event.creation_block_number), 'Receipt predates event creation');
    if (op.kind === 'SEATS')
        demand(op.category.creation_block_number !== null && receipt.blockNumber >= BigInt(op.category.creation_block_number), 'Receipt predates category creation');
    await canonical(v, receipt.blockNumber.toString(), receipt.blockHash);
    if (receipt.status === 'reverted')
        return { status: 'REVERTED', detail: 'Matching transaction reverted' };
    if (receipt.logs.some(l => l.removed))
        return { status: 'REJECTED', detail: 'Receipt contains removed logs' };
    const id = receiptIdentity(op, receipt.logs);
    if (!id)
        return { status: 'REJECTED', detail: 'Expected contract logs missing or mismatched' };
    if (op.kind === 'CREATE') {
        demand(!op.event.event_id || op.event.event_id === id, 'Recorded event identifier differs');
        await eventPolicy(op.event, v, id);
    }
    else
        await eventPolicy(op.event, v);
    if (op.kind === 'CATEGORY') {
        demand(!op.category.category_id || op.category.category_id === id, 'Recorded category identifier differs');
        await categoryPolicy(op.event, op.category, v, id);
    }
    if (op.kind === 'SEATS') {
        await categoryPolicy(op.event, op.category, v);
        for (const key of op.keys) {
            const actual = await publicClient.readContract({ address: getAddress(d.contract_address), abi: eventManagerV2Abi, functionName: 'seatCategory', args: [BigInt(op.event.event_id!), key], blockNumber: v.v2.blockNumber });
            demand(actual.toString() === op.category.category_id, 'Seat inventory mismatch');
        }
    }
    await assertVersionSnapshots(v);
    return { status: 'CONFIRMED', onchainId: id, blockNumber: receipt.blockNumber.toString(), blockHash: receipt.blockHash.toLowerCase() as Hex };
}
