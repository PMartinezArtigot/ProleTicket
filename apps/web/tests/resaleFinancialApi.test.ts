import assert from "node:assert/strict";
import { test } from "node:test";
import {
  financialMoney,
  fetchFinancialHistory,
} from "../src/features/resaleFinance/financialApi";
test("integer cents format without losing precision", () => {
  assert.equal(financialMoney("42"), "€0.42");
  assert.equal(financialMoney("-3590"), "−€35.90");
  assert.equal(financialMoney("9007199254740993"), "€90,071,992,547,409.93");
});
test("history uses no-store, same-origin and both identity headers with encoded cursor", async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async (path, init) => {
      assert.equal(
        path,
        "/api/resale-listings/financial-history?after=PAYMENT%3Aid",
      );
      assert.equal(init?.cache, "no-store");
      assert.equal(init?.credentials, "same-origin");
      assert.deepEqual(init?.headers, {
        "X-Expected-User-Id": "user",
        "X-Expected-Wallet": "wallet",
      });
      return Response.json({ entries: [], nextCursor: null });
    };
    const session = {
      userId: "user",
      address: "wallet",
      chainId: 31337,
      roles: ["CUSTOMER"],
    };
    assert.deepEqual(await fetchFinancialHistory(session, "PAYMENT:id"), {
      entries: [],
      nextCursor: null,
    });
    globalThis.fetch = async () =>
      Response.json({ error: "Session expired" }, { status: 401 });
    await assert.rejects(
      fetchFinancialHistory(session, null),
      /Session expired/,
    );
  } finally {
    globalThis.fetch = original;
  }
});
