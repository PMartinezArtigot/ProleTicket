import assert from "node:assert/strict";
import { test } from "node:test";
import {
  financialEntry,
  financialHistoryQuery,
  resaleFinancialHistory,
} from "../src/services/resaleFinancialHistory.js";
import type { Pool } from "pg";
import type { ResaleActor } from "../src/services/resaleAuthorization.js";
const id = "11111111-1111-4111-8111-111111111111",
  wallet = "0x" + "1".repeat(40);
const actor: ResaleActor = {
  userId: id,
  address: wallet as `0x${string}`,
  chainId: 31337,
  roles: ["CUSTOMER"],
};
const row: Parameters<typeof financialEntry>[0] = {
  entry_id: "PAYMENT:" + id,
  occurred_at: new Date("2026-12-20T12:00:00Z"),
  listing_id: id,
  reservation_id: id,
  kind: "BUY",
  status: "COMPLETED",
  payment_reference: id,
  title: "Fixture",
  variant: "ERC721",
  token_id: "1",
  price_minor: "3500",
  gas_budget_minor: "72",
  gas_cost_minor: "30",
  admin_minor: "50",
  listing_recovery_minor: "10",
  charged_minor: "3632",
  gas_refund_minor: "42",
  reversal_minor: "0",
  seller_credit_minor: "0",
};
test("strict query permits only a named immutable entry cursor", () => {
  assert.ok(financialHistoryQuery.safeParse({ after: "PAYMENT:" + id }).success);
  for (const q of [
    { after: "foreign" },
    { after: ["PAYMENT:" + id] },
    { userId: id },
    { wallet },
    { limit: 100 },
  ])
    assert.equal(financialHistoryQuery.safeParse(q).success, false);
});
test("history derives exact net amounts and exposes no secret fields", () => {
  const view = financialEntry({ ...row, ...{ signature: "secret", wallet } });
  assert.equal(view.netMinor, "-3590");
  assert.equal("wallet" in view, false);
  assert.equal("signature" in view, false);
  assert.equal(financialEntry({ ...row, reversal_minor: "3632", gas_refund_minor: "0" }).netMinor, "0");
  assert.equal(
    financialEntry({ ...row, charged_minor: "0", gas_refund_minor: "0", seller_credit_minor: "3500" })
      .netMinor,
    "3500",
  );
});
process.env.NODE_ENV = "development";
process.env.MOCK_PAYMENTS_ONLY = "true";
test("history query scopes rows and cursor to session and wallet, limits page and rechecks session", async () => {
  let reads = 0;
  const db = {
    query: async (sql: string, params: unknown[]) => {
      if (sql.includes("FROM sessions")) {
        reads++;
        return { rows: [{ ...actor, expiresAt: new Date(Date.now() + 60000) }] };
      }
      if (sql.includes("SELECT resale_active_customer")) return { rows: [{ active: true }] };
      assert.match(sql, /h.user_id=\$1 AND h.wallet=\$2/);
      assert.match(sql, /FROM owned c WHERE c.entry_id=\$3/);
      assert.deepEqual(params, [id, wallet, null, 21]);
      return { rows: Array.from({ length: 21 }, (_, i) => ({ ...row, entry_id: "PAYMENT:" + i })) };
    },
  } as unknown as Pool;
  const page = await resaleFinancialHistory(db, actor, "a".repeat(64), {});
  assert.equal(reads, 2);
  assert.equal(page.entries.length, 20);
  assert.equal(page.nextCursor, "PAYMENT:19");
});
