import { test } from "node:test";
import assert from "node:assert/strict";
import { proveGeneration } from "../src/services/myTicketOwnership.js";
import type {
  Owner,
  TransferOwner,
} from "../src/services/myTicketOwnership.js";
const a: Owner = {
  userId: "a",
  wallet: "0x1111111111111111111111111111111111111111",
  generation: "0",
  reservationId: null,
};
const b: Owner = {
  userId: "b",
  wallet: "0x2222222222222222222222222222222222222222",
  generation: "1",
  reservationId: "r1",
};
const returned: Owner = { ...a, generation: "2", reservationId: "r2" };
const ab: TransferOwner = {
  generation: "1",
  seller_user_id: a.userId,
  seller_wallet: a.wallet,
  buyer_user_id: b.userId,
  buyer_wallet: b.wallet,
  reservation_uuid: "r1",
};
const ba: TransferOwner = {
  generation: "2",
  seller_user_id: b.userId,
  seller_wallet: b.wallet,
  buyer_user_id: a.userId,
  buyer_wallet: a.wallet,
  reservation_uuid: "r2",
};
test("original owner remains eligible before any confirmed transfer", () =>
  proveGeneration(a, a, []));
test("buyer owns the first confirmed generation", () =>
  proveGeneration(a, b, [ab]));
test("first owner can acquire the same token again but has a new generation and reservation", () =>
  proveGeneration(a, returned, [ab, ba]));
test("prior owner and prior generation never receive current access", () => {
  assert.throws(() => proveGeneration(a, a, [ab]));
  assert.throws(() => proveGeneration(a, a, [ab, ba]));
  assert.throws(() => proveGeneration(a, b, [ab, ba]));
  assert.throws(() =>
    proveGeneration(a, { ...returned, reservationId: "r1" }, [ab, ba]),
  );
});
test("reject gaps, reordering and incorrect parties", () => {
  for (const steps of [
    [ba],
    [ba, ab],
    [{ ...ab, generation: "2" }],
    [{ ...ab, seller_user_id: "wrong" }],
    [{ ...ab, seller_wallet: b.wallet }],
    [{ ...ab, buyer_user_id: a.userId }],
    [{ ...ab, buyer_wallet: a.wallet }],
  ])
    assert.throws(() => proveGeneration(a, b, steps));
});
