import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeFunctionData, parseAbi, getAddress } from "viem";
import { loadStaff, prepareStaff, reconcileStaff } from "../src/features/venueStaff/staffApi";
import type { StaffEvent, PreparedChange } from "../src/features/venueStaff/staffApi";
import {
  checkPrepared,
  parseGuard,
  scannerWallet,
  assertConnected,
  guardKey,
} from "../src/features/venueStaff/staffWallet";
const a = (n: number) => getAddress("0x" + n.toString(16).padStart(40, "0"));
const event: StaffEvent = {
  userId: "11111111-1111-4111-8111-111111111111",
  address: a(1),
  chainId: 31337,
  eventUuid: "22222222-2222-4222-8222-222222222222",
  managerDeploymentUuid: "33333333-3333-4333-8333-333333333333",
  manager: a(2),
  eventId: "1",
};
const change = { scanner: a(3), approved: true };
const h = ("0x" + "1".repeat(64)) as `0x${string}`;
const data = encodeFunctionData({
  abi: parseAbi(["function setScannerRole(uint256,address,bool)"]),
  functionName: "setScannerRole",
  args: [1n, change.scanner, true],
});
const response = {
  eventUuid: event.eventUuid,
  managerDeploymentUuid: event.managerDeploymentUuid,
  manager: a(2),
  eventId: "1",
  chainId: 31337,
  title: "Concert",
  status: "PUBLISHED",
  admissionOpen: false,
  canGrant: true,
  canRevoke: true,
  verifiedBlock: "55",
  verifiedBlockHash: h,
};
const prepared: PreparedChange = { ...response, ...change, account: a(1), to: a(2), data, value: "0" };
test("staff API uses authenticated no-store requests and fixed routes", async () => {
  const original = globalThis.fetch;
  try {
    let count = 0;
    globalThis.fetch = async (url, init) => {
      count++;
      assert.equal(init?.credentials, "same-origin");
      assert.equal(init?.cache, "no-store");
      assert.equal(new Headers(init?.headers).get("X-Expected-User-Id"), event.userId);
      assert.equal(new Headers(init?.headers).get("X-Expected-Wallet"), event.address);
      const path = "/api/venue-staff/events/" + event.eventUuid;
      if (count === 1) {
        assert.equal(url, path + "?offset=25");
        return Response.json({ ...response, assignments: [], nextOffset: null });
      }
      assert.equal(init?.method, "POST");
      assert.equal(url, path + (count === 2 ? "/prepare" : "/reconcile"));
      assert.deepEqual(JSON.parse(String(init?.body)), count === 2 ? change : { ...change, txHash: h });
      return Response.json(count === 2 ? prepared : { ...response, assignment: {} });
    };
    await loadStaff(event, 25);
    await prepareStaff(event, change);
    await reconcileStaff(event, change, h);
    assert.equal(count, 3);
  } finally {
    globalThis.fetch = original;
  }
});
test("wallet constructs and validates exactly the intended zero-value transaction", () => {
  assert.deepEqual(checkPrepared(event, change, prepared), {
    account: a(1),
    to: a(2),
    data,
    value: 0n,
    chainId: 31337,
  });
  for (const patch of [
    { eventUuid: "other" },
    { managerDeploymentUuid: "other" },
    { eventId: "2" },
    { chainId: 1 },
    { manager: a(9) },
    { account: a(9) },
    { to: a(9) },
    { scanner: a(9) },
    { data: "0x1234" as const },
    { approved: false },
    { value: "1" },
  ])
    assert.throws(() => checkPrepared(event, change, { ...prepared, ...patch }));
});
test("guard binds event generation and preserves unresolved wallet submissions", () => {
  assert.notEqual(guardKey(event), guardKey({ ...event, managerDeploymentUuid: "other" }));
  assert.deepEqual(parseGuard(JSON.stringify({ ...change, hash: null })), { ...change, hash: null });
  assert.deepEqual(parseGuard(JSON.stringify({ ...change, hash: h })), { ...change, hash: h });
  assert.equal(parseGuard(null), null);
  assert.throws(() => parseGuard("unknown"));
  assert.throws(() => scannerWallet("0x" + "0".repeat(40)));
});
test("connected account and chain must both match", async () => {
  await assertConnected(
    { request: async ({ method }: { method: string }) => (method === "eth_accounts" ? [a(1)] : "0x7a69") },
    a(1),
  );
  await assert.rejects(
    assertConnected(
      { request: async ({ method }: { method: string }) => (method === "eth_accounts" ? [a(2)] : "0x7a69") },
      a(1),
    ),
  );
  await assert.rejects(
    assertConnected(
      { request: async ({ method }: { method: string }) => (method === "eth_accounts" ? [a(1)] : "0x1") },
      a(1),
    ),
  );
});
