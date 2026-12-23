import assert from "node:assert/strict";
import { test } from "node:test";
import express from "express";
import cookieParser from "cookie-parser";
import type { Pool } from "pg";
import { createVenueStaffRouter } from "../src/routes/venueStaff.js";
import type { Role } from "../src/auth/session.js";

test("report access fails before aggregate reads for unauthenticated, non-organizer, wrong-session and foreign-event requests", async () => {
  const uid = "10000000-0000-4000-8000-000000000001";
  const event = "10000000-0000-4000-8000-000000000002";
  const address = "0x" + "1".repeat(40);
  let roles: Role[] = ["ORGANIZER"],
    session = true,
    eventLookups = 0;
  const pool = {
    async query(sql: string, params: unknown[]) {
      if (sql.includes("FROM sessions s"))
        return {
          rows: session
            ? [
                {
                  userId: uid,
                  address,
                  chainId: 31337,
                  roles,
                  expiresAt: new Date(Date.now() + 60000),
                },
              ]
            : [],
        };
      if (sql.includes("FROM events WHERE id=$1")) {
        assert.match(sql, /organizer_user_id=\$2 AND organizer_wallet=\$3/);
        assert.deepEqual(params, [event, uid, address]);
        eventLookups++;
        return { rows: [] }; // another organizer's UUID
      }
      assert.fail("Unexpected query before authorization: " + sql);
    },
  } as unknown as Pool;
  const prior = {
    NODE_ENV: process.env.NODE_ENV,
    MOCK_PAYMENTS_ONLY: process.env.MOCK_PAYMENTS_ONLY,
  };
  process.env.NODE_ENV = "development";
  process.env.MOCK_PAYMENTS_ONLY = "true";
  const app = express();
  app.use(cookieParser());
  app.use("/api/venue-staff", createVenueStaffRouter(pool));
  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const url =
      "http://127.0.0.1:" +
      addr.port +
      "/api/venue-staff/events/" +
      event +
      "/report";
    const headers = {
      Cookie: "pt_session=" + "a".repeat(64),
      "X-Expected-User-Id": uid,
      "X-Expected-Wallet": address,
    };
    async function check(
      status: number,
      h: Record<string, string>,
      suffix = "",
    ) {
      const response = await fetch(url + suffix, { headers: h });
      assert.equal(response.status, status, await response.text());
      assert.equal(response.headers.get("cache-control"), "no-store");
    }
    await check(401, {});
    session = false;
    await check(401, headers);
    session = true;
    roles = ["CUSTOMER"];
    await check(403, headers);
    roles = ["VENUE_STAFF"];
    await check(403, headers);
    roles = ["ADMINISTRATOR"];
    await check(403, headers);
    roles = ["ORGANIZER"];
    await check(401, {
      ...headers,
      "X-Expected-Wallet": "0x" + "2".repeat(40),
    });
    await check(400, headers, "?category=1");
    assert.equal(eventLookups, 0);
    await check(404, headers);
    assert.equal(eventLookups, 1);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((e) => (e ? reject(e) : resolve())),
    );
    for (const [k, v] of Object.entries(prior))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  }
});
