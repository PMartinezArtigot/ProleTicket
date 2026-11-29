import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, getAddress } from 'viem';
import type { Address, Hex, TransactionReceipt } from 'viem';
import { configV2Schema, categoryPolicySchema, createDataV2, operationData, seatKey, normalizeSeatLabel, receiptIdentity, transactionMatches, txAbi, deploymentFor } from '../src/blockchain/eventTransactionsV2.js';
import type { EventV2, CategoryRow, BatchRow, Operation, VerifiedRegistry } from '../src/blockchain/eventTransactionsV2.js';
import { categorySchema } from '../src/routes/ticketCategories.js';
import { batchSchema, normalizedBatch } from '../src/routes/seatingInventory.js';
const wallet = '0x000000000000000000000000000000000000002a' as Address, contract = '0x000000000000000000000000000000000000002b' as Address, other = '0x000000000000000000000000000000000000002c' as Address;
const h = `0x${'ab'.repeat(32)}` as Hex;
const id = '00000000-0000-4000-8000-000000000001', cid = '00000000-0000-4000-8000-000000000002', bid = '00000000-0000-4000-8000-000000000003', did = '00000000-0000-4000-8000-000000000004';
const identity = { expectedUserId: id, expectedWallet: wallet };
const config = { maxSupply: '10', saleStartsAt: '1800000000', saleEndsAt: '1800003600', resaleEndsAt: '1800007200', admissionStartsAt: '1800007200', admissionEndsAt: '1800010800' };
const policy = { maxSupply: '2', faceValueMinor: '15000', maxResalePriceMinor: '14000', assignedSeating: true, benefitsMask: 7 };
const event: EventV2 = { id, organizer_user_id: id, organizer_wallet: wallet, variant: 'ERC721', chain_id: 31337, contract_version: 2, deployment_uuid: did, contract_address: contract, genesis_block_hash: h, deployment_block_hash: h, title: 'Example', venue: 'Example', description: '', config, creation_data: createDataV2(config), event_id: '1', creation_tx_hash: h, creation_block_number: '10', creation_block_hash: h, publication_tx_hash: null, publication_block_number: null, publication_block_hash: null, configuration_revision: '0' };
const category: CategoryRow = { id: cid, event_uuid: id, name: 'VIP', description: '', max_supply: '2', face_value_minor: '15000', max_resale_price_minor: '14000', assigned_seating: true, benefits_mask: 7, category_id: '2', creation_tx_hash: h, creation_block_number: '11', creation_block_hash: h };
const batch: BatchRow = { id: bid, event_uuid: id, category_uuid: cid, sealed_at: new Date(), registration_tx_hash: null, registration_block_number: null, registration_block_hash: null };
const keys = [seatKey('NORTH', 'A', '1'), seatKey('NORTH', 'A', '2')];
const create: Operation = { kind: 'CREATE', event: { ...event, event_id: null, creation_tx_hash: null, creation_block_number: null, creation_block_hash: null } };
const cat: Operation = { kind: 'CATEGORY', event, category: { ...category, category_id: null, creation_tx_hash: null, creation_block_number: null, creation_block_hash: null } };
const seats: Operation = { kind: 'SEATS', event, category, batch, keys };
const publish: Operation = { kind: 'PUBLISH', event };
function log(topics: unknown, data: Hex, address = contract): TransactionReceipt['logs'][number] { return { address, topics, data, blockHash: h, blockNumber: 20n, transactionHash: h, transactionIndex: 0, logIndex: 0, removed: false } as TransactionReceipt['logs'][number]; }
const created = (organizer = wallet, address = contract) => log(encodeEventTopics({ abi: txAbi, eventName: 'EventCreated', args: { eventId: 1n, organizer } }), encodeAbiParameters([{ type: 'uint256' }], [10n]), address);
const categoryLog = (eventId = 1n, mask = 7n) => log(encodeEventTopics({ abi: txAbi, eventName: 'CategoryCreated', args: { eventId, categoryId: 2n } }), encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'bool' }, { type: 'uint256' }], [2n, 15000n, 14000n, true, mask]));
const seatLog = (key: Hex, categoryId = 2n) => log(encodeEventTopics({ abi: txAbi, eventName: 'SeatRegistered', args: { eventId: 1n, categoryId, seatKey: key } }), '0x');
test('v2 config accepts six decimal fields and rejects legacy pricing, invalid dates and capacity', () => { assert(configV2Schema.safeParse(config).success); for (const x of [{ ...config, faceValueMinor: '100' }, { ...config, maxSupply: '0' }, { ...config, maxSupply: '100001' }, { ...config, saleEndsAt: config.saleStartsAt }, { ...config, resaleEndsAt: '1800010801' }, { ...config, maxSupply: '1.5' }])
    assert(!configV2Schema.safeParse(x).success); });
test('category validates prices, capacity, and known bitmask', () => { assert(categoryPolicySchema.safeParse(policy).success); assert(categoryPolicySchema.safeParse({ ...policy, maxResalePriceMinor: '0' }).success); for (const x of [{ ...policy, faceValueMinor: '0' }, { ...policy, maxResalePriceMinor: '15001' }, { ...policy, benefitsMask: 64 }, { ...policy, maxSupply: '0' }, { ...policy, assignedSeating: 'true' }])
    assert(!categoryPolicySchema.safeParse(x).success); });
test('benefit descriptions only for distinct enabled bits', () => { const b = { ...identity, name: 'VIP', description: '', policy, benefits: [{ bit: 1, description: 'Priority' }] }; assert(categorySchema.safeParse(b).success); assert(!categorySchema.safeParse({ ...b, benefits: [{ bit: 8, description: 'x' }] }).success); assert(!categorySchema.safeParse({ ...b, benefits: [...b.benefits, ...b.benefits] }).success); });
test('canonical seats normalize ASCII case and whitespace and avoid tuple collisions', () => { assert.equal(seatKey(' north ', 'a', '1'), keys[0]); assert.notEqual(seatKey('AB', 'C', '1'), seatKey('A', 'BC', '1')); assert.notEqual(keys[0], keys[1]); assert.throws(() => normalizeSeatLabel('é')); assert.throws(() => normalizeSeatLabel('A B')); });
test('batch schema enforces count and normalized duplicate detection', () => { const b = { ...identity, sectionCode: 'NORTH', sectionName: 'North stand', seats: [{ row: 'A', seat: '1', wheelchairAccessible: true, companionSeat: false }] }; assert(batchSchema.safeParse(b).success); assert(!batchSchema.safeParse({ ...b, seats: [] }).success); assert(!batchSchema.safeParse({ ...b, seats: Array(101).fill(b.seats[0]) }).success); assert.throws(() => normalizedBatch({ ...b, seats: [b.seats[0], { ...b.seats[0], row: 'a' }] }), /Duplicate/); });
test('creation calldata uses the six-field v2 tuple', () => { const r = decodeFunctionData({ abi: txAbi, data: operationData(create) }); assert.equal(r.functionName, 'createEvent'); if (r.functionName === 'createEvent') {
    assert.equal(r.args[0].maxSupply, 10n);
    assert.equal(Object.keys(r.args[0]).length, 6);
} });
test('category calldata contains event, price, seating and benefit policy', () => { const r = decodeFunctionData({ abi: txAbi, data: operationData(cat) }); assert.equal(r.functionName, 'createCategory'); if (r.functionName === 'createCategory') {
    assert.equal(r.args[0], 1n);
    assert.deepEqual(r.args[1], { maxSupply: 2n, faceValueMinor: 15000n, maxResalePriceMinor: 14000n, assignedSeating: true, benefitsMask: 7n });
} });
test('batch calldata is ordered and only accepts a sealed confirmed category', () => { const r = decodeFunctionData({ abi: txAbi, data: operationData(seats) }); assert.equal(r.functionName, 'registerSeats'); if (r.functionName === 'registerSeats')
    assert.deepEqual(r.args, [1n, 2n, keys]); assert.throws(() => operationData({ ...seats, batch: { ...batch, sealed_at: null } })); assert.throws(() => operationData({ ...seats, keys: [keys[0], keys[0]] })); });
test('publication calldata targets confirmed event', () => { const r = decodeFunctionData({ abi: txAbi, data: operationData(publish) }); assert.equal(r.functionName, 'publishEvent'); if (r.functionName === 'publishEvent')
    assert.deepEqual(r.args, [1n]); assert.throws(() => operationData({ kind: 'PUBLISH', event: { ...event, event_id: null } })); });
test('transaction identity checks sender, target, calldata and zero value', () => { const tx = { from: getAddress(wallet), to: getAddress(contract), input: operationData(cat), value: 0n }; assert(transactionMatches(cat, tx)); for (const bad of [{ ...tx, from: other }, { ...tx, to: other }, { ...tx, input: operationData(publish) }, { ...tx, value: 1n }])
    assert(!transactionMatches(cat, bad)); });
test('creation log must match organizer, address and exactly one event', () => { assert.equal(receiptIdentity(create, [created()]), '1'); assert.equal(receiptIdentity(create, [created(other)]), null); assert.equal(receiptIdentity(create, [created(wallet, other)]), null); assert.equal(receiptIdentity(create, [created(), created()]), null); });
test('category log checks event ID and all policy fields', () => { assert.equal(receiptIdentity(cat, [categoryLog()]), '2'); assert.equal(receiptIdentity(cat, [categoryLog(2n)]), null); assert.equal(receiptIdentity(cat, [categoryLog(1n, 8n)]), null); });
test('seat logs must match exact ordered keys, category and length', () => { assert.equal(receiptIdentity(seats, keys.map(k => seatLog(k))), '2'); assert.equal(receiptIdentity(seats, [seatLog(keys[1]), seatLog(keys[0])]), null); assert.equal(receiptIdentity(seats, [seatLog(keys[0])]), null); assert.equal(receiptIdentity(seats, keys.map(k => seatLog(k, 3n))), null); });
test('publication log must identify the event and organizer', () => { const l = log(encodeEventTopics({ abi: txAbi, eventName: 'EventPublished', args: { eventId: 1n, organizer: wallet } }), '0x'); assert.equal(receiptIdentity(publish, [l]), '1'); assert.equal(receiptIdentity(publish, [created()]), null); });
test('deployment selection requires UUID, version, chain, variant and fingerprints', () => { const d = { id: did, contract_version: 2, variant: 'ERC721', chain_id: 31337, contract_address: contract, genesis_block_hash: h, deployment_block_hash: h }; const v = { rows: [d] } as unknown as VerifiedRegistry; assert.equal(deploymentFor(event, v).id, did); assert.throws(() => deploymentFor({ ...event, deployment_uuid: bid }, v)); assert.throws(() => deploymentFor({ ...event, variant: 'ERC1155' }, v)); assert.throws(() => deploymentFor({ ...event, contract_version: 1 }, v)); });
test('event capacity supports 100000 tickets', () => {
    assert(
        configV2Schema.safeParse({
            ...config,
            maxSupply: '100000'
        }).success
    );

    assert(
        !configV2Schema.safeParse({
            ...config,
            maxSupply: '100001'
        }).success
    );
});

test('category capacity supports 100000 tickets', () => {
    assert(
        categoryPolicySchema.safeParse({
            ...policy,
            maxSupply: '100000'
        }).success
    );

    assert(
        !categoryPolicySchema.safeParse({
            ...policy,
            maxSupply: '100001'
        }).success
    );
});