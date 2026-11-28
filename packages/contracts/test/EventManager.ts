
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import hre from "hardhat";

const { viem, networkHelpers } =
  await hre.network.create();

const Status = {
  Draft: 0,
  Published: 1,
  Cancelled: 2,
  Completed: 3,
} as const;

// Deploy an isolated EventManager and authorize
// two organizers for resource-level security tests.
async function setup() {
  const [
    admin,
    organizer,
    otherOrganizer,
    customer,
    scanner,
  ] = await viem.getWalletClients();

  const manager = await viem.deployContract(
    "EventManager",
    [admin.account.address],
    {
      client: { wallet: admin },
    },
  );

  const organizerRole =
    await manager.read.ORGANIZER_ROLE();

  await manager.write.grantRole(
    [organizerRole, organizer.account.address],
    { account: admin.account },
  );

  await manager.write.grantRole(
    [organizerRole, otherOrganizer.account.address],
    { account: admin.account },
  );

  const now = BigInt(
    await networkHelpers.time.latest(),
  );

  const config = {
    maxSupply: 500n,
    faceValueMinor: 5000n,
    maxResalePriceMinor: 4500n,

    saleStartsAt: now + 3600n,
    saleEndsAt: now + 7200n,
    resaleEndsAt: now + 10800n,

    admissionStartsAt: now + 10800n,
    admissionEndsAt: now + 14400n,
  };

  return {
    manager,
    admin,
    organizer,
    otherOrganizer,
    customer,
    scanner,
    organizerRole,
    config,
  };
}

describe("ProleTicket EventManager", function () {

  it("initializes the expected administrator", async function () {
    const { manager, admin, organizer, organizerRole } =
      await setup();

    const adminRole =
      await manager.read.DEFAULT_ADMIN_ROLE();

    assert.equal(
      await manager.read.hasRole([
        adminRole,
        admin.account.address,
      ]),
      true,
    );

    assert.equal(
      await manager.read.hasRole([
        organizerRole,
        organizer.account.address,
      ]),
      true,
    );

    assert.equal(
      await manager.read.eventCount(),
      0n,
    );
  });

  it("rejects organizer role assignment by a customer", async function () {
    const { manager, customer, organizerRole } =
      await setup();

    await viem.assertions.revertWithCustomError(
      manager.write.grantRole(
        [organizerRole, customer.account.address],
        { account: customer.account },
      ),
      manager,
      "AccessControlUnauthorizedAccount",
    );
  });

  it("allows an authorized organizer to create an event", async function () {
    const { manager, organizer, config } =
      await setup();

    await viem.assertions.emit(
      manager.write.createEvent(
        [config],
        { account: organizer.account },
      ),
      manager,
      "EventCreated",
    );

    const policy = await manager.read.getPolicy([1n]);

    assert.equal(
      policy.organizer.toLowerCase(),
      organizer.account.address.toLowerCase(),
    );

    assert.equal(
      policy.status,
      Status.Draft,
    );

    assert.deepEqual(
      policy.config,
      config,
    );

    assert.equal(
      await manager.read.eventCount(),
      1n,
    );
  });

  it("assigns unique sequential event identifiers", async function () {
    const { manager, organizer, config } =
      await setup();

    await manager.write.createEvent(
      [config],
      { account: organizer.account },
    );

    await manager.write.createEvent(
      [config],
      { account: organizer.account },
    );

    assert.equal(
      await manager.read.eventCount(),
      2n,
    );

    assert.equal(
      await manager.read.eventExists([1n]),
      true,
    );

    assert.equal(
      await manager.read.eventExists([2n]),
      true,
    );

    assert.equal(
      await manager.read.nextEventId(),
      3n,
    );
  });

  it("rejects event creation by an unauthorized customer", async function () {
    const { manager, customer, config } =
      await setup();

    await viem.assertions.revertWithCustomError(
      manager.write.createEvent(
        [config],
        { account: customer.account },
      ),
      manager,
      "AccessControlUnauthorizedAccount",
    );
  });

  it("rejects zero ticket supply", async function () {
    const { manager, organizer, config } =
      await setup();

    await viem.assertions.revertWithCustomError(
      manager.write.createEvent(
        [{ ...config, maxSupply: 0n }],
        { account: organizer.account },
      ),
      manager,
      "InvalidSupply",
    );
  });

  it("rejects zero face value", async function () {
    const { manager, organizer, config } =
      await setup();

    await viem.assertions.revertWithCustomError(
      manager.write.createEvent(
        [{ ...config, faceValueMinor: 0n }],
        { account: organizer.account },
      ),
      manager,
      "InvalidFaceValue",
    );
  });

  it("rejects a resale ceiling above face value", async function () {
    const { manager, organizer, config } =
      await setup();

    await viem.assertions.revertWithCustomError(
      manager.write.createEvent(
        [{
          ...config,
          maxResalePriceMinor: 6000n,
        }],
        { account: organizer.account },
      ),
      manager,
      "InvalidResalePrice",
    );
  });

  it("rejects an invalid event schedule", async function () {
    const { manager, organizer, config } =
      await setup();

    await viem.assertions.revertWithCustomError(
      manager.write.createEvent(
        [{
          ...config,
          saleEndsAt: config.saleStartsAt,
        }],
        { account: organizer.account },
      ),
      manager,
      "InvalidSchedule",
    );

    await viem.assertions.revertWithCustomError(
      manager.write.createEvent(
        [{
          ...config,
          resaleEndsAt: config.admissionStartsAt + 1n,
        }],
        { account: organizer.account },
      ),
      manager,
      "InvalidSchedule",
    );
  });

  it("rejects retrieval of nonexistent events", async function () {
    const { manager } = await setup();

    await viem.assertions.revertWithCustomError(
      manager.read.getPolicy([999n]),
      manager,
      "EventNotFound",
    );
  });

  it("allows the owner to publish a draft", async function () {
    const { manager, organizer, config } =
      await setup();

    await manager.write.createEvent(
      [config],
      { account: organizer.account },
    );

    await viem.assertions.emit(
      manager.write.publishEvent(
        [1n],
        { account: organizer.account },
      ),
      manager,
      "EventPublished",
    );

    const policy = await manager.read.getPolicy([1n]);

    assert.equal(policy.status, Status.Published);
  });

  it("prevents other organizers from publishing or cancelling an event", async function () {
    const {
      manager,
      organizer,
      otherOrganizer,
      config,
    } = await setup();

    await manager.write.createEvent(
      [config],
      { account: organizer.account },
    );

    await viem.assertions.revertWithCustomError(
      manager.write.publishEvent(
        [1n],
        { account: otherOrganizer.account },
      ),
      manager,
      "NotEventOrganizer",
    );

    await viem.assertions.revertWithCustomError(
      manager.write.cancelEvent(
        [1n],
        { account: otherOrganizer.account },
      ),
      manager,
      "NotEventOrganizer",
    );
  });

  it("prevents a revoked organizer from managing events", async function () {
    const {
      manager,
      admin,
      organizer,
      organizerRole,
      config,
    } = await setup();

    await manager.write.createEvent(
      [config],
      { account: organizer.account },
    );

    await manager.write.revokeRole(
      [organizerRole, organizer.account.address],
      { account: admin.account },
    );

    await viem.assertions.revertWithCustomError(
      manager.write.publishEvent(
        [1n],
        { account: organizer.account },
      ),
      manager,
      "AccessControlUnauthorizedAccount",
    );
  });

  it("rejects publication after the sale closes", async function () {
    const { manager, organizer, config } =
      await setup();

    await manager.write.createEvent(
      [config],
      { account: organizer.account },
    );

    await networkHelpers.time.increaseTo(
      config.saleEndsAt,
    );

    await viem.assertions.revertWithCustomError(
      manager.write.publishEvent(
        [1n],
        { account: organizer.account },
      ),
      manager,
      "SaleAlreadyClosed",
    );
  });

  it("enforces sale, resale and admission windows", async function () {
    const { manager, organizer, config } =
      await setup();

    await manager.write.createEvent(
      [config],
      { account: organizer.account },
    );

    await manager.write.publishEvent(
      [1n],
      { account: organizer.account },
    );

    // Before sales open.
    assert.equal(
      await manager.read.isPrimarySaleOpen([1n]),
      false,
    );

    await networkHelpers.time.increaseTo(
      config.saleStartsAt,
    );

    assert.equal(
      await manager.read.isPrimarySaleOpen([1n]),
      true,
    );

    assert.equal(
      await manager.read.isResaleOpen([1n]),
      true,
    );

    assert.equal(
      await manager.read.isAdmissionOpen([1n]),
      false,
    );

    // Primary sale closes, resale remains available.
    await networkHelpers.time.increaseTo(
      config.saleEndsAt,
    );

    assert.equal(
      await manager.read.isPrimarySaleOpen([1n]),
      false,
    );

    assert.equal(
      await manager.read.isResaleOpen([1n]),
      true,
    );

    // Resale closes and admission opens.
    await networkHelpers.time.increaseTo(
      config.admissionStartsAt,
    );

    assert.equal(
      await manager.read.isResaleOpen([1n]),
      false,
    );

    assert.equal(
      await manager.read.isAdmissionOpen([1n]),
      true,
    );

    await networkHelpers.time.increaseTo(
      config.admissionEndsAt,
    );

    assert.equal(
      await manager.read.isAdmissionOpen([1n]),
      false,
    );
  });

  it("invalidates event eligibility when cancelled", async function () {
    const { manager, organizer, config } =
      await setup();

    await manager.write.createEvent(
      [config],
      { account: organizer.account },
    );

    await manager.write.publishEvent(
      [1n],
      { account: organizer.account },
    );

    await networkHelpers.time.increaseTo(
      config.saleStartsAt,
    );

    assert.equal(
      await manager.read.isPrimarySaleOpen([1n]),
      true,
    );

    await viem.assertions.emit(
      manager.write.cancelEvent(
        [1n],
        { account: organizer.account },
      ),
      manager,
      "EventCancelled",
    );

    assert.equal(
      await manager.read.isEventCancelled([1n]),
      true,
    );

    assert.equal(
      await manager.read.isPrimarySaleOpen([1n]),
      false,
    );

    assert.equal(
      await manager.read.isResaleOpen([1n]),
      false,
    );

    await networkHelpers.time.increaseTo(
      config.admissionStartsAt,
    );

    assert.equal(
      await manager.read.isAdmissionOpen([1n]),
      false,
    );

    await viem.assertions.revertWithCustomError(
      manager.write.publishEvent(
        [1n],
        { account: organizer.account },
      ),
      manager,
      "InvalidEventState",
    );
  });

  it("enforces event-specific scanner permissions", async function () {
    const {
      manager,
      organizer,
      otherOrganizer,
      scanner,
      config,
    } = await setup();

    await manager.write.createEvent(
      [config],
      { account: organizer.account },
    );

    await manager.write.createEvent(
      [config],
      { account: otherOrganizer.account },
    );

    await viem.assertions.emit(
      manager.write.setScannerRole(
        [1n, scanner.account.address, true],
        { account: organizer.account },
      ),
      manager,
      "ScannerAuthorized",
    );

    assert.equal(
      await manager.read.hasScannerPermission([
        1n,
        scanner.account.address,
      ]),
      true,
    );

    assert.equal(
      await manager.read.hasScannerPermission([
        2n,
        scanner.account.address,
      ]),
      false,
    );

    assert.equal(
      await manager.read.isScannerAuthorized([
        1n,
        scanner.account.address,
      ]),
      false,
    );

    await manager.write.publishEvent(
      [1n],
      { account: organizer.account },
    );

    await networkHelpers.time.increaseTo(
      config.admissionStartsAt,
    );

    assert.equal(
      await manager.read.isScannerAuthorized([
        1n,
        scanner.account.address,
      ]),
      true,
    );

    await manager.write.setScannerRole(
      [1n, scanner.account.address, false],
      { account: organizer.account },
    );

    assert.equal(
      await manager.read.isScannerAuthorized([
        1n,
        scanner.account.address,
      ]),
      false,
    );
  });

  it("allows administrative scanner revocation but not granting", async function () {
    const {
      manager,
      admin,
      organizer,
      scanner,
      config,
    } = await setup();

    await manager.write.createEvent(
      [config],
      { account: organizer.account },
    );

    await viem.assertions.revertWithCustomError(
      manager.write.setScannerRole(
        [1n, scanner.account.address, true],
        { account: admin.account },
      ),
      manager,
      "NotEventOrganizer",
    );

    await manager.write.setScannerRole(
      [1n, scanner.account.address, true],
      { account: organizer.account },
    );

    await manager.write.setScannerRole(
      [1n, scanner.account.address, false],
      { account: admin.account },
    );

    assert.equal(
      await manager.read.hasScannerPermission([
        1n,
        scanner.account.address,
      ]),
      false,
    );
  });

  it("prevents premature finalization", async function () {
    const { manager, organizer, config } =
      await setup();

    await manager.write.createEvent(
      [config],
      { account: organizer.account },
    );

    await manager.write.publishEvent(
      [1n],
      { account: organizer.account },
    );

    await viem.assertions.revertWithCustomError(
      manager.write.finalizeEvent(
        [1n],
        { account: organizer.account },
      ),
      manager,
      "EventNotFinished",
    );
  });

  it("finalizes an event after admission closes", async function () {
    const { manager, organizer, config } =
      await setup();

    await manager.write.createEvent(
      [config],
      { account: organizer.account },
    );

    await manager.write.publishEvent(
      [1n],
      { account: organizer.account },
    );

    await networkHelpers.time.increaseTo(
      config.admissionEndsAt,
    );

    await viem.assertions.emit(
      manager.write.finalizeEvent(
        [1n],
        { account: organizer.account },
      ),
      manager,
      "EventFinalized",
    );

    const policy = await manager.read.getPolicy([1n]);

    assert.equal(
      policy.status,
      Status.Completed,
    );

    await viem.assertions.revertWithCustomError(
      manager.write.cancelEvent(
        [1n],
        { account: organizer.account },
      ),
      manager,
      "InvalidEventState",
    );
  });
});
