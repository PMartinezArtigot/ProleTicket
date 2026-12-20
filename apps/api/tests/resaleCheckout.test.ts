import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import {
  reserveSchema,
  paymentSchema,
  holdSchema,
  assistanceMask,
  decision,
  feeConfig,
  settlementFee,
  orderHash,
  quoteHash,
  settlementAbi,
} from "../src/services/resaleCheckoutPolicy.js";
import { encodeFunctionData, decodeFunctionData, getAddress } from "viem";
const id = randomUUID(),
  quoteId = randomUUID();
const pay = {
  reservationId: id,
  quoteId,
  totalMinor: "3512",
  scenario: "APPROVE",
  accepted: true,
  assistance: [1, 4, 64],
};
test("strict reservation identity, no caller-selected wallet, price or deadline", () => {
  assert.ok(
    reserveSchema.safeParse({ listingId: id, requestKey: quoteId }).success,
  );
  for (const extra of [
    { priceMinor: "1" },
    { wallet: "0x00" },
    { expiresAt: "2030-01-01" },
    { kind: "CANCEL" },
  ])
    assert.equal(
      reserveSchema.safeParse({ listingId: id, requestKey: quoteId, ...extra })
        .success,
      false,
    );
  assert.equal(
    holdSchema.safeParse({ reservationId: id, gasUnits: "1" }).success,
    false,
  );
});
test("payment accepts only approved mock scenarios and exact integer consent", () => {
  assert.ok(paymentSchema.safeParse(pay).success);
  for (const extra of [
    { accepted: false },
    { totalMinor: "1.50" },
    { totalMinor: "0" },
    { scenario: "REAL" },
    { cardNumber: "fixture" },
    { cvv: "111" },
    { needsMask: 127 },
    { assistance: [1, 1] },
    { assistance: [3] },
    { assistance: [128] },
    { assistance: [-1] },
  ])
    assert.equal(
      paymentSchema.safeParse({ ...pay, ...extra }).success,
      false,
      JSON.stringify(extra),
    );
  assert.equal(decision("APPROVE"), "CAPTURED");
  assert.equal(decision("DECLINE"), "DECLINED");
  assert.equal(assistanceMask(pay.assistance), 69);
  assert.equal(assistanceMask([]), 0);
});
test("gas conversion ceilings are exact and respect the local cap", () => {
  assert.equal(settlementFee(1n, 1n, 1n, 0n), 1n);
  assert.equal(settlementFee(500000n, 1000000000n, 300000n, 2000n), 180n);
  assert.equal(settlementFee(1n, 10n ** 14n, 100000000n, 0n), 10000n);
  for (const gas of [0n, 16777217n])
    assert.throws(() => settlementFee(gas, 1n, 1n, 0n));
  assert.throws(() => settlementFee(1n, 0n, 1n, 0n));
});
test("fee settings bounded and explicit", () => {
  assert.deepEqual(feeConfig({}), {
    rate: 300000n,
    buffer: 2000n,
    admin: 100n,
  });
  for (const env of [
    { MOCK_ETH_EUR_MINOR: "0" },
    { RESALE_GAS_BUFFER_BPS: "10001" },
    { RESALE_ADMIN_FEE_MINOR: "-1" },
    { MOCK_ETH_EUR_MINOR: "1e5" },
  ])
    assert.throws(() => feeConfig(env));
});
test("stable domain-separated order and quote hashes; settlement calldata fixes identity and price", () => {
  assert.equal(orderHash(id), orderHash(id));
  assert.notEqual(orderHash(id), quoteHash(id));
  assert.notEqual(orderHash(id), orderHash(quoteId));
  const args = [
    orderHash(id),
    quoteHash(quoteId),
    getAddress("0x" + "a".repeat(40)),
    3500n,
  ] as const;
  const data = encodeFunctionData({
    abi: settlementAbi,
    functionName: "settleResaleOrder",
    args,
  });
  assert.deepEqual(decodeFunctionData({ abi: settlementAbi, data }).args, args);
});
