import assert from "node:assert/strict";
import { describe, it } from "node:test";
import hre from "hardhat";
import { keccak256, stringToHex, zeroHash, zeroAddress } from "viem";

// Uses the project's in-process Hardhat test network, not the standalone node.
const { viem, networkHelpers } = await hre.network.create();
const publicClient = await viem.getPublicClient();
const [admin, organizer, otherOrganizer, customer, scanner] = await viem.getWalletClients();
const seat = (id: string) => keccak256(stringToHex(id));
const a1 = seat("venue-1/section-A/row-1/seat-1");
const a2 = seat("venue-1/section-A/row-1/seat-2");
const a3 = seat("venue-1/section-A/row-1/seat-3");
const general = { maxSupply: 6n, faceValueMinor: 4000n, maxResalePriceMinor: 3500n, assignedSeating: false, benefitsMask: 0n };
const vip = { maxSupply: 2n, faceValueMinor: 15000n, maxResalePriceMinor: 14000n, assignedSeating: true, benefitsMask: 7n };

async function setup() {
  const contract = await viem.deployContract("EventManagerV2", [admin.account.address], { client: { wallet: admin } });
  const address = contract.address;
  const owner = await viem.getContractAt("EventManagerV2", address, { client: { wallet: organizer } });
  const other = await viem.getContractAt("EventManagerV2", address, { client: { wallet: otherOrganizer } });
  const outsider = await viem.getContractAt("EventManagerV2", address, { client: { wallet: customer } });
  const role = await contract.read.ORGANIZER_ROLE();
  await contract.write.grantRole([role, organizer.account.address]);
  await contract.write.grantRole([role, otherOrganizer.account.address]);
  const now = (await publicClient.getBlock()).timestamp;
  const config = { maxSupply: 10n, saleStartsAt: now + 3600n, saleEndsAt: now + 7200n,
    resaleEndsAt: now + 10800n, admissionStartsAt: now + 10800n, admissionEndsAt: now + 14400n };
  return { contract, owner, other, outsider, role, config };
}
async function draft() {
  const f = await setup();
  await f.owner.write.createEvent([f.config]);
  return f;
}
async function ready() {
  const f = await draft();
  await f.owner.write.createCategory([1n, general]);
  await f.owner.write.createCategory([1n, vip]);
  await f.owner.write.registerSeats([1n, 2n, [a1, a2]]);
  return f;
}

// Simulate failure where possible, to avoid submitting intentionally invalid writes.
// The error pattern also checks the intended rejection rather than any exception.
describe("EventManagerV2", { concurrency: false }, () => {
  it("initializes independent role and event state", async () => {
    const { contract, role } = await setup();
    assert.equal(await contract.read.hasRole([role, organizer.account.address]), true);
    assert.equal(await contract.read.hasRole([role, otherOrganizer.account.address]), true);
    assert.equal(await contract.read.hasRole([role, customer.account.address]), false);
    assert.equal(await contract.read.hasRole([role, admin.account.address]), false);
    assert.equal(await contract.read.eventCount(), 0n);
  });
  it("creates a draft and preserves its schedule", async () => {
    const { contract, config } = await draft();
    const p = await contract.read.getPolicy([1n]);
    assert.equal(p.organizer.toLowerCase(), organizer.account.address.toLowerCase());
    assert.equal(p.status, 0);
    assert.deepEqual(p.config, config);
    assert.equal(await contract.read.eventCount(), 1n);
  });
  it("rejects unauthorized event creation", async () => {
    const { outsider, config } = await setup();
    await assert.rejects(outsider.simulate.createEvent([config], { account: customer.account.address }), /AccessControlUnauthorizedAccount/);
  });
  it("rejects zero event capacity and invalid schedules", async () => {
    const { owner, config } = await setup();
    await assert.rejects(owner.simulate.createEvent([{ ...config, maxSupply: 0n }], { account: organizer.account.address }), /InvalidSupply/);
    await assert.rejects(owner.simulate.createEvent([{ ...config, saleEndsAt: config.saleStartsAt }], { account: organizer.account.address }), /InvalidSchedule/);
    await assert.rejects(owner.simulate.createEvent([{ ...config, admissionStartsAt: config.resaleEndsAt - 1n }], { account: organizer.account.address }), /InvalidSchedule/);
  });
  it("creates independent category IDs and preserves pricing and benefits", async () => {
    const { contract } = await ready();
    assert.equal(await contract.read.categoryCount([1n]), 2n);
    assert.equal(await contract.read.configuredSupply([1n]), 8n);
    assert.deepEqual(await contract.read.getCategory([1n, 1n]), general);
    assert.deepEqual(await contract.read.getCategory([1n, 2n]), vip);
    assert.equal(await contract.read.categoryExists([1n, 3n]), false);
    await assert.rejects(contract.read.getCategory([1n, 3n]), /CategoryNotFound/);
  });
  it("rejects category changes by another organizer, customer or default admin", async () => {
    const { owner, other, outsider, contract } = await draft();
    await assert.rejects(other.simulate.createCategory([1n, general], { account: otherOrganizer.account.address }), /NotEventOrganizer/);
    await assert.rejects(outsider.simulate.createCategory([1n, general], { account: customer.account.address }), /AccessControlUnauthorizedAccount/);
    await assert.rejects(contract.simulate.createCategory([1n, general], { account: admin.account.address }), /AccessControlUnauthorizedAccount/);
    await assert.rejects(owner.simulate.createCategory([999n, general], { account: organizer.account.address }), /EventNotFound/);
  });
  it("rejects invalid category supply, prices and benefit masks", async () => {
    const { owner } = await draft();
    await assert.rejects(owner.simulate.createCategory([1n, { ...general, maxSupply: 0n }], { account: organizer.account.address }), /InvalidSupply/);
    await assert.rejects(owner.simulate.createCategory([1n, { ...general, faceValueMinor: 0n }], { account: organizer.account.address }), /InvalidFaceValue/);
    await assert.rejects(owner.simulate.createCategory([1n, { ...general, maxResalePriceMinor: 4001n }], { account: organizer.account.address }), /InvalidResalePrice/);
    await assert.rejects(owner.simulate.createCategory([1n, { ...general, benefitsMask: 64n }], { account: organizer.account.address }), /InvalidBenefitsMask/);
  });
  it("rejects aggregate overcapacity, permits exact capacity", async () => {
    const { owner, contract } = await draft();
    await owner.write.createCategory([1n, general]);
    await assert.rejects(owner.simulate.createCategory([1n, { ...general, maxSupply: 5n }], { account: organizer.account.address }), /CapacityExceeded/);
    await owner.write.createCategory([1n, { ...general, maxSupply: 4n }]);
    assert.equal(await contract.read.configuredSupply([1n]), 10n);
  });
  it("accepts zero resale ceiling without treating it as disabled resale", async () => {
    const { owner, contract } = await draft();
    await owner.write.createCategory([1n, { ...general, maxResalePriceMinor: 0n }]);
    assert.equal((await contract.read.getCategory([1n, 1n])).maxResalePriceMinor, 0n);
  });
  it("validates assigned seats and the general admission sentinel", async () => {
    const { contract } = await ready();
    assert.equal(await contract.read.seatCategory([1n, a1]), 2n);
    assert.equal(await contract.read.registeredSeatCount([1n, 2n]), 2n);
    assert.equal(await contract.read.missingSeatCount([1n]), 0n);
    assert.equal(await contract.read.isValidSeat([1n, 2n, a1]), true);
    assert.equal(await contract.read.isValidSeat([1n, 2n, a3]), false);
    assert.equal(await contract.read.isValidSeat([1n, 2n, zeroHash]), false);
    assert.equal(await contract.read.isValidSeat([1n, 1n, a1]), false);
    assert.equal(await contract.read.isValidSeat([1n, 1n, zeroHash]), true);
  });
  it("rejects seats for general admission and invalid batches", async () => {
    const { owner } = await draft();
    await owner.write.createCategory([1n, general]);
    await owner.write.createCategory([1n, vip]);
    await assert.rejects(owner.simulate.registerSeats([1n, 1n, [a1]], { account: organizer.account.address }), /NotAssignedSeating/);
    await assert.rejects(owner.simulate.registerSeats([1n, 2n, []], { account: organizer.account.address }), /InvalidSeatBatch/);
    await assert.rejects(owner.simulate.registerSeats([1n, 2n, Array.from({ length: 101 }, (_, i) => seat(String(i)))], { account: organizer.account.address }), /InvalidSeatBatch/);
    await assert.rejects(owner.simulate.registerSeats([1n, 2n, [zeroHash]], { account: organizer.account.address }), /InvalidSeatKey/);
    await assert.rejects(owner.simulate.registerSeats([1n, 2n, [a1, a2, a3]], { account: organizer.account.address }), /CapacityExceeded/);
  });
  it("rejects duplicate seats within one batch and across categories", async () => {
    const { owner, contract } = await draft();
    await owner.write.createCategory([1n, vip]);
    await owner.write.createCategory([1n, vip]);
    await assert.rejects(owner.simulate.registerSeats([1n, 1n, [a1, a1]], { account: organizer.account.address }), /DuplicateSeat/);
    assert.equal(await contract.read.registeredSeatCount([1n, 1n]), 0n);
    await owner.write.registerSeats([1n, 1n, [a1]]);
    await assert.rejects(owner.simulate.registerSeats([1n, 1n, [a1]], { account: organizer.account.address }), /DuplicateSeat/);
    await assert.rejects(owner.simulate.registerSeats([1n, 2n, [a1]], { account: organizer.account.address }), /DuplicateSeat/);
  });
  it("permits reuse of a venue seat for a different event", async () => {
    const { owner, contract, config } = await ready();
    await owner.write.createEvent([config]);
    await owner.write.createCategory([2n, vip]);
    await owner.write.registerSeats([2n, 1n, [a1]]);
    assert.equal(await contract.read.seatCategory([1n, a1]), 2n);
    assert.equal(await contract.read.seatCategory([2n, a1]), 1n);
  });
  it("requires at least one category and complete assigned inventory before publication", async () => {
    const { owner, contract } = await draft();
    await assert.rejects(owner.simulate.publishEvent([1n], { account: organizer.account.address }), /NoCategories/);
    await owner.write.createCategory([1n, vip]);
    await owner.write.registerSeats([1n, 1n, [a1]]);
    await assert.rejects(owner.simulate.publishEvent([1n], { account: organizer.account.address }), /IncompleteSeatInventory/);
    await owner.write.registerSeats([1n, 1n, [a2]]);
    await owner.write.publishEvent([1n]);
    assert.equal((await contract.read.getPolicy([1n])).status, 1);
  });
  it("allows general admission only and unused event capacity", async () => {
    const { owner, contract } = await draft();
    await owner.write.createCategory([1n, general]);
    await owner.write.publishEvent([1n]);
    assert.equal((await contract.read.getPolicy([1n])).status, 1);
    assert.equal(await contract.read.configuredSupply([1n]), 6n);
  });
  it("freezes category and inventory configuration upon publication", async () => {
    const { owner } = await ready();
    await owner.write.publishEvent([1n]);
    await assert.rejects(owner.simulate.createCategory([1n, general], { account: organizer.account.address }), /InvalidEventState/);
    await assert.rejects(owner.simulate.registerSeats([1n, 2n, [a3]], { account: organizer.account.address }), /InvalidEventState/);
    await assert.rejects(owner.simulate.publishEvent([1n], { account: organizer.account.address }), /InvalidEventState/);
  });
  it("rejects revoked organizers and other organizers managing inventory", async () => {
    const { owner, other, contract, role } = await draft();
    await owner.write.createCategory([1n, vip]);
    await assert.rejects(other.simulate.registerSeats([1n, 1n, [a1]], { account: otherOrganizer.account.address }), /NotEventOrganizer/);
    await contract.write.revokeRole([role, organizer.account.address]);
    await assert.rejects(owner.simulate.registerSeats([1n, 1n, [a1]], { account: organizer.account.address }), /AccessControlUnauthorizedAccount/);
    await assert.rejects(owner.simulate.createCategory([1n, general], { account: organizer.account.address }), /AccessControlUnauthorizedAccount/);
  });
  it("enforces publication and configuration deadlines", async () => {
    const { owner, config } = await draft();
    await owner.write.createCategory([1n, vip]);
    await networkHelpers.time.increaseTo(config.saleEndsAt);
    await assert.rejects(owner.simulate.createCategory([1n, general], { account: organizer.account.address }), /SaleAlreadyClosed/);
    await assert.rejects(owner.simulate.registerSeats([1n, 1n, [a1]], { account: organizer.account.address }), /SaleAlreadyClosed/);
    await assert.rejects(owner.simulate.publishEvent([1n], { account: organizer.account.address }), /SaleAlreadyClosed/);
  });
  it("enforces sale, resale and admission boundaries", async () => {
    const { owner, contract, config } = await ready();
    await owner.write.publishEvent([1n]);
    assert.equal(await contract.read.isPrimarySaleOpen([1n]), false);
    await networkHelpers.time.increaseTo(config.saleStartsAt);
    assert.equal(await contract.read.isPrimarySaleOpen([1n]), true);
    assert.equal(await contract.read.isResaleOpen([1n]), true);
    await networkHelpers.time.increaseTo(config.saleEndsAt);
    assert.equal(await contract.read.isPrimarySaleOpen([1n]), false);
    assert.equal(await contract.read.isResaleOpen([1n]), true);
    await networkHelpers.time.increaseTo(config.admissionStartsAt);
    assert.equal(await contract.read.isResaleOpen([1n]), false);
    assert.equal(await contract.read.isAdmissionOpen([1n]), true);
    await networkHelpers.time.increaseTo(config.admissionEndsAt);
    assert.equal(await contract.read.isAdmissionOpen([1n]), false);
  });
  it("cancels a published event and blocks further configuration", async () => {
    const { owner, contract, config } = await ready();
    await owner.write.publishEvent([1n]);
    await networkHelpers.time.increaseTo(config.saleStartsAt);
    await owner.write.cancelEvent([1n]);
    assert.equal(await contract.read.isEventCancelled([1n]), true);
    assert.equal(await contract.read.isPrimarySaleOpen([1n]), false);
    assert.equal(await contract.read.isResaleOpen([1n]), false);
    await assert.rejects(owner.simulate.createCategory([1n, general], { account: organizer.account.address }), /InvalidEventState/);
    await assert.rejects(owner.simulate.publishEvent([1n], { account: organizer.account.address }), /InvalidEventState/);
  });
  it("preserves event-scoped scanner authorization and emergency admin revocation", async () => {
    const { owner, contract, other, config } = await ready();
    await assert.rejects(owner.simulate.setScannerRole([1n, zeroAddress, true], { account: organizer.account.address }), /InvalidScanner/);
    await assert.rejects(contract.simulate.setScannerRole([1n, scanner.account.address, true], { account: admin.account.address }), /AccessControlUnauthorizedAccount/);
    await assert.rejects(other.simulate.setScannerRole([1n, scanner.account.address, true], { account: otherOrganizer.account.address }), /NotEventOrganizer/);
    await owner.write.setScannerRole([1n, scanner.account.address, true]);
    await owner.write.createEvent([config]);
    assert.equal(await contract.read.hasScannerPermission([2n, scanner.account.address]), false);
    await owner.write.publishEvent([1n]);
    assert.equal(await contract.read.isScannerAuthorized([1n, scanner.account.address]), false);
    await networkHelpers.time.increaseTo(config.admissionStartsAt);
    assert.equal(await contract.read.isScannerAuthorized([1n, scanner.account.address]), true);
    await contract.write.setScannerRole([1n, scanner.account.address, false]);
    assert.equal(await contract.read.isScannerAuthorized([1n, scanner.account.address]), false);
  });
  it("finalizes only after admission closes and prevents subsequent cancellation", async () => {
    const { owner, contract, config } = await ready();
    await owner.write.publishEvent([1n]);
    await assert.rejects(owner.simulate.finalizeEvent([1n], { account: organizer.account.address }), /EventNotFinished/);
    await networkHelpers.time.increaseTo(config.admissionEndsAt);
    await owner.write.finalizeEvent([1n]);
    assert.equal((await contract.read.getPolicy([1n])).status, 3);
    await assert.rejects(owner.simulate.cancelEvent([1n], { account: organizer.account.address }), /InvalidEventState/);
  });
  it("keeps independent deployments isolated", async () => {
    const first = await ready();
    const second = await draft();
    assert.notEqual(first.contract.address, second.contract.address);
    assert.equal(await first.contract.read.categoryCount([1n]), 2n);
    assert.equal(await second.contract.read.categoryCount([1n]), 0n);
    assert.equal(await second.contract.read.seatCategory([1n, a1]), 0n);
  });
});
