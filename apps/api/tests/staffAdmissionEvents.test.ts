import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import cookieParser from "cookie-parser";
import type { Pool } from "pg";
import { createAdmissionCredentialsRouter } from "../src/routes/admissionCredentials.js";

test("staff event discovery requires a matching active staff session, trusted origin and strict body", async () => {
  const userId = "11111111-1111-4111-8111-111111111111",
    address = "0x" + "ab".repeat(20);
  let roles = ["VENUE_STAFF"],
    seen = 0;
  const pool = {
    query: async (sql: string, params: unknown[]) => {
      if (sql.includes("FROM sessions s"))
        return {
          rows: [
            { userId, address, chainId: 31337, roles, expiresAt: new Date() },
          ],
        };
      assert.match(
        sql,
        /a\.staff_user_id=\$1 AND a\.staff_wallet=\$2 AND a\.approved/,
      );
      assert.match(sql, /u\.status='ACTIVE'/);
      assert.match(sql, /ORDER BY a\.event_uuid LIMIT \$4/);
      assert.deepEqual(params, [
        userId,
        address,
        seen === 0 ? null : "22222222-2222-4222-8222-222222222222",
        11,
      ]);
      seen++;
      return { rows: [] };
    },
  } as unknown as Pool;
  const previous = {
    APP_ORIGIN: process.env.APP_ORIGIN,
    NODE_ENV: process.env.NODE_ENV,
    MOCK_PAYMENTS_ONLY: process.env.MOCK_PAYMENTS_ONLY,
  };
  process.env.APP_ORIGIN = "http://localhost:5173";
  process.env.NODE_ENV = "development";
  process.env.MOCK_PAYMENTS_ONLY = "true";
  const app = express();
  app.use(express.json(), cookieParser());
  app.use("/api/admission", createAdmissionCredentialsRouter(pool));
  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const headers = {
      "Content-Type": "application/json",
      Origin: "http://localhost:5173",
      "X-Expected-User-Id": userId,
      "X-Expected-Wallet": address,
      Cookie: "pt_session=" + "a".repeat(64),
    };
    const request = (body: unknown, extra: Record<string, string> = {}) =>
      fetch(`http://127.0.0.1:${addr.port}/api/admission/staff/events`, {
        method: "POST",
        headers: { ...headers, ...extra },
        body: JSON.stringify(body),
      });
    const ok = await request({});
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("cache-control"), "no-store");
    assert.deepEqual(await ok.json(), {
      events: [],
      unavailable: 0,
      nextCursor: null,
    });
    assert.equal(
      (await request({ after: "22222222-2222-4222-8222-222222222222" })).status,
      200,
    );
    assert.equal((await request({ after: "not-uuid" })).status, 400);
    assert.equal((await request({ staffUserId: userId })).status, 400);
    assert.equal(
      (await request({}, { "X-Expected-Wallet": "0x" + "cd".repeat(20) }))
        .status,
      401,
    );
    assert.equal(
      (await request({}, { Origin: "http://other.invalid" })).status,
      403,
    );
    assert.equal((await request({}, { Cookie: "" })).status, 401);
    roles = ["CUSTOMER"];
    assert.equal((await request({})).status, 403);
    assert.equal(seen, 2);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((e) => (e ? reject(e) : resolve())),
    );
    for (const [key, value] of Object.entries(previous))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  }
});
