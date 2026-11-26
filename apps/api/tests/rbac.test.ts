import "dotenv/config";
import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import express from "express";
import cookieParser from "cookie-parser";
import pg from "pg";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createAuthRouter } from "../src/auth/auth.js";
import { createAdminRouter } from "../src/routes/admin.js";

const ORIGIN = "http://localhost:5173";

// Fail closed: never run the fixture against the regular development database.
// This test suite assumes an empty, migrated proleticket_rbac_test database.
if (process.env.PGDATABASE !== "proleticket_rbac_test") {
  throw new Error("Set PGDATABASE=proleticket_rbac_test; never use the application database");
}
if (!["127.0.0.1", "localhost"].includes(process.env.PGHOST ?? "")) {
  throw new Error("RBAC tests require a local PostgreSQL host");
}
process.env.APP_ORIGIN = ORIGIN;

const pool = new pg.Pool({ database: "proleticket_rbac_test" });

interface User { userId: string; address: string; roles: string[] }

function findCookie(response: globalThis.Response, name: string) {
  const cookie = response.headers.getSetCookie().find((line) =>
    line.startsWith(`${name}=`) && !line.startsWith(`${name}=;`),
  );
  assert.ok(cookie, `Missing ${name} cookie`);
  return { pair: cookie.split(";")[0], full: cookie };
}

test("SIWE and RBAC integration — isolated PostgreSQL", async (t) => {
  t.after(async () => { await pool.end(); });
  const db = await pool.query<{ name: string }>("SELECT current_database() AS name");
  assert.equal(db.rows[0].name, "proleticket_rbac_test");
  const users = await pool.query<{ count: number }>("SELECT COUNT(*)::int AS count FROM users");
  assert.equal(users.rows[0].count, 0, "Use a fresh test database; no data is deleted automatically");

  const app = express();
  app.use(express.json(), cookieParser());
  app.use("/api/auth", createAuthRouter(pool));
  app.use("/api/admin", createAdminRouter(pool));
  const server = app.listen(0, "127.0.0.1");
  t.after(async () => { await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }); });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;

  function request(path: string, options: { method?: string; cookie?: string; body?: object; origin?: string } = {}) {
    const headers: Record<string, string> = { Origin: options.origin ?? ORIGIN };
    if (options.cookie) headers.Cookie = options.cookie;
    if (options.body) headers["Content-Type"] = "application/json";
    return fetch(`${base}${path}`, {
      method: options.method ?? "GET", headers,
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    });
  }

  async function signIn() {
    // Disposable randomly generated EOA. No public chain or gas needed.
    const account = privateKeyToAccount(generatePrivateKey());
    const nonceResponse = await request("/api/auth/nonce", {
      method: "POST", body: { address: account.address, chainId: 31337 },
    });
    assert.equal(nonceResponse.status, 200);
    const { message } = await nonceResponse.json() as { message: string };
    const challenge = findCookie(nonceResponse, "pt_challenge");
    const signature = await account.signMessage({ message });
    const response = await request("/api/auth/verify", {
      method: "POST", cookie: challenge.pair, body: { signature },
    });
    assert.equal(response.status, 200);
    const { user } = await response.json() as { user: User };
    assert.deepEqual(user.roles, ["CUSTOMER"]);
    const session = findCookie(response, "pt_session");
    assert.match(session.full, /; Path=\/api(?:;|$)/i);
    assert.match(session.full, /; HttpOnly/i);
    assert.match(session.full, /; SameSite=Strict/i);
    const replay = await request("/api/auth/verify", {
      method: "POST", cookie: challenge.pair, body: { signature },
    });
    assert.equal(replay.status, 401);
    return { user, cookie: session.pair };
  }

  const admin = await signIn();
  const customer = await signIn();
  // Initial bootstrap only; all subsequent grants go through the API.
  await pool.query("INSERT INTO user_roles(user_id, role_name) VALUES ($1, 'ADMINISTRATOR')", [admin.user.userId]);

  const usersPath = "/api/admin/users";
  const targetPath = `${usersPath}/${customer.user.userId}/roles`;
  const selfPath = `${usersPath}/${admin.user.userId}/roles`;

  await t.test("unauthenticated requests are denied", async () => {
    assert.equal((await request(usersPath)).status, 401);
  });
  await t.test("customer cannot read admin data or self-promote", async () => {
    assert.equal((await request(usersPath, { cookie: customer.cookie })).status, 403);
    assert.equal((await request(targetPath, {
      method: "POST", cookie: customer.cookie, body: { role: "ADMINISTRATOR" },
    })).status, 403);
  });
  await t.test("administrator can list users; invalid origins are denied", async () => {
    const response = await request(usersPath, { cookie: admin.cookie });
    assert.equal(response.status, 200);
    assert.equal((await response.json() as { users: User[] }).users.length, 2);
    assert.equal((await request(targetPath, {
      method: "POST", cookie: admin.cookie, origin: "http://other.example", body: { role: "ORGANIZER" },
    })).status, 403);
  });
  await t.test("grant and revoke are reflected immediately; repeat is idempotent", async () => {
    const grant = () => request(targetPath, { method: "POST", cookie: admin.cookie, body: { role: "ORGANIZER" } });
    const first = await grant();
    assert.equal(first.status, 200);
    assert.equal((await first.json() as { changed: boolean }).changed, true);
    const duplicate = await grant();
    assert.equal(duplicate.status, 200);
    assert.equal((await duplicate.json() as { changed: boolean }).changed, false);
    const getRoles = async () => {
      const response = await request("/api/auth/me", { cookie: customer.cookie });
      assert.equal(response.status, 200);
      return (await response.json() as { user: User }).user.roles;
    };
    assert.ok((await getRoles()).includes("ORGANIZER"));
    const revoke = await request(`${targetPath}/ORGANIZER`, { method: "DELETE", cookie: admin.cookie });
    assert.equal(revoke.status, 200);
    assert.equal((await revoke.json() as { changed: boolean }).changed, true);
    assert.deepEqual(await getRoles(), ["CUSTOMER"]);
    const audit = await request("/api/admin/audit", { cookie: admin.cookie });
    assert.equal(audit.status, 200);
    const entries = (await audit.json() as { entries: { action: string; targetUserId: string; role: string }[] }).entries;
    assert.deepEqual(entries.map((e) => [e.action, e.targetUserId, e.role]), [
      ["REVOKE_ROLE", customer.user.userId, "ORGANIZER"],
      ["GRANT_ROLE", customer.user.userId, "ORGANIZER"],
    ]);
  });
  await t.test("base role and final administrator are protected", async () => {
    assert.equal((await request(`${targetPath}/CUSTOMER`, { method: "DELETE", cookie: admin.cookie })).status, 400);
    assert.equal((await request(`${selfPath}/ADMINISTRATOR`, { method: "DELETE", cookie: admin.cookie })).status, 409);
  });
  await t.test("concurrent demotions cannot remove both administrators", async () => {
    const grant = await request(targetPath, { method: "POST", cookie: admin.cookie, body: { role: "ADMINISTRATOR" } });
    assert.equal(grant.status, 200);
    const responses = await Promise.all([
      request(`${targetPath}/ADMINISTRATOR`, { method: "DELETE", cookie: admin.cookie }),
      request(`${selfPath}/ADMINISTRATOR`, { method: "DELETE", cookie: customer.cookie }),
    ]);
    assert.deepEqual(responses.map((r) => r.status).sort(), [200, 403]);
    const remaining = await pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM user_roles ur JOIN users u ON u.id=ur.user_id
       WHERE ur.role_name='ADMINISTRATOR' AND u.status='ACTIVE'`,
    );
    assert.equal(remaining.rows[0].count, 1);
  });
  await t.test("logout invalidates the existing session token", async () => {
    assert.equal((await request("/api/auth/logout", { method: "POST", cookie: admin.cookie })).status, 200);
    assert.equal((await request("/api/auth/me", { cookie: admin.cookie })).status, 401);
    assert.equal((await request(usersPath, { cookie: admin.cookie })).status, 401);
  });
});
