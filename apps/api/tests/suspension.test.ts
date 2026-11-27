import "dotenv/config";
import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import express from "express";
import cookieParser from "cookie-parser";
import pg from "pg";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createAuthRouter } from "../src/auth/auth.js";
import { createAdminRouter } from "../src/routes/admin.js";

const DB = "proleticket_suspension_test";
const ORIGIN = "http://localhost:5173";
if (process.env.PGDATABASE !== DB ||
    !["127.0.0.1", "localhost"].includes(process.env.PGHOST ?? "")) {
  throw new Error(`Use local PGHOST and PGDATABASE=${DB}`);
}
process.env.APP_ORIGIN = ORIGIN;

type Wallet = ReturnType<typeof privateKeyToAccount>;
interface User { userId: string; address: string; roles: string[] }
interface Login { user: User; cookie: string }
interface Challenge { cookie: string; signature: `0x${string}` }
interface Options { method?: string; cookie?: string; body?: object; origin?: string }

function cookie(response: Response, name: string): string {
  const value = response.headers.getSetCookie().find(
    (line) => line.startsWith(`${name}=`) && !line.startsWith(`${name}=;`),
  );
  assert.ok(value, `Missing ${name} cookie`);
  return value.split(";")[0];
}

test("Suspension and reactivation — isolated integration tests", async (t) => {
  const pool = new pg.Pool({ database: DB });
  const app = express();
  app.use(express.json(), cookieParser());
  app.use("/api/auth", createAuthRouter(pool));
  app.use("/api/admin", createAdminRouter(pool));
  t.after(async () => { await pool.end(); });
  const db = await pool.query("SELECT current_database() AS name");
  assert.equal(db.rows[0].name, DB);
  const users = await pool.query("SELECT COUNT(*)::int AS count FROM users");
  assert.equal(users.rows[0].count, 0, "Use a fresh migrated test database");
  const server = app.listen(0, "127.0.0.1");
  t.after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;

  function request(path: string, options: Options = {}) {
    const headers: Record<string, string> = { Origin: options.origin ?? ORIGIN };
    if (options.cookie) headers.Cookie = options.cookie;
    if (options.body) headers["Content-Type"] = "application/json";
    return fetch(base + path, {
      method: options.method ?? "GET", headers,
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    });
  }
  async function expectStatus(response: Response, status: number) {
    assert.equal(response.status, status, await response.clone().text());
    return response;
  }
  async function challenge(wallet: Wallet): Promise<Challenge> {
    const response = await expectStatus(await request("/api/auth/nonce", {
      method: "POST", body: { address: wallet.address, chainId: 31337 },
    }), 200);
    const { message } = await response.json() as { message: string };
    return { cookie: cookie(response, "pt_challenge"), signature: await wallet.signMessage({ message }) };
  }
  function verify(c: Challenge) {
    return request("/api/auth/verify", {
      method: "POST", cookie: c.cookie, body: { signature: c.signature },
    });
  }
  async function signIn(wallet: Wallet): Promise<Login> {
    const response = await expectStatus(await verify(await challenge(wallet)), 200);
    const { user } = await response.json() as { user: User };
    assert.equal(user.address.toLowerCase(), wallet.address.toLowerCase());
    return { user, cookie: cookie(response, "pt_session") };
  }
  function me(session: string) {
    return request("/api/auth/me", { cookie: session });
  }
  function change(id: string, action: "suspend" | "reactivate", session?: string,
                  reason = "Integration test", origin = ORIGIN) {
    return request(`/api/admin/users/${id}/${action}`, {
      method: "POST", cookie: session, body: { reason }, origin,
    });
  }
  async function accountStatus(id: string) {
    const result = await pool.query("SELECT status FROM users WHERE id=$1", [id]);
    return result.rows[0].status;
  }
  async function sessionCount(id: string) {
    const result = await pool.query(
      `SELECT COUNT(*)::int AS count FROM sessions s JOIN wallet_links w
       ON w.address=s.wallet_address WHERE w.user_id=$1`, [id],
    );
    return result.rows[0].count as number;
  }

  const adminWallet = privateKeyToAccount(generatePrivateKey());
  const customerWallet = privateKeyToAccount(generatePrivateKey());
  const admin = await signIn(adminWallet);
  const customer = await signIn(customerWallet);
  const customerSecond = await signIn(customerWallet);
  assert.equal(customerSecond.user.userId, customer.user.userId);
  assert.equal(await sessionCount(customer.user.userId), 2);
  // Initial bootstrap only; no development users are touched.
  await pool.query("INSERT INTO user_roles(user_id,role_name) VALUES($1,'ADMINISTRATOR')", [admin.user.userId]);
  const id = customer.user.userId;

  await t.test("unauthenticated, unauthorized and invalid requests rejected", async () => {
    for (const action of ["suspend", "reactivate"] as const) {
      await expectStatus(await change(id, action), 401);
      await expectStatus(await change(id, action, customer.cookie), 403);
      await expectStatus(await change(id, action, admin.cookie, "test", "http://other.example"), 403);
      await expectStatus(await change(id, action, admin.cookie, "   "), 400);
    }
    await expectStatus(await change("not-a-uuid", "suspend", admin.cookie), 400);
    await expectStatus(await change("00000000-0000-4000-8000-000000000001", "suspend", admin.cookie), 404);
    assert.equal(await accountStatus(id), "ACTIVE");
  });

  const stale = await challenge(customerWallet);
  await t.test("suspension revokes every session and blocks fresh login", async () => {
    const response = await expectStatus(await change(id, "suspend", admin.cookie, "Security investigation"), 200);
    assert.equal((await response.json()).revokedSessions, 2);
    assert.equal(await accountStatus(id), "SUSPENDED");
    assert.equal(await sessionCount(id), 0);
    await expectStatus(await me(customer.cookie), 401);
    await expectStatus(await me(customerSecond.cookie), 401);
    await expectStatus(await verify(await challenge(customerWallet)), 403);
    const repeated = await expectStatus(await change(id, "suspend", admin.cookie), 200);
    assert.equal((await repeated.json()).changed, false);
  });

  await t.test("reactivation requires fresh proof; audit reasons and roles preserved", async () => {
    await expectStatus(await change(id, "reactivate", admin.cookie, "Investigation completed"), 200);
    assert.equal(await accountStatus(id), "ACTIVE");
    await expectStatus(await me(customer.cookie), 401);
    await expectStatus(await me(customerSecond.cookie), 401);
    await expectStatus(await verify(stale), 401);
    const fresh = await signIn(customerWallet);
    assert.equal(fresh.user.userId, id);
    assert.deepEqual(fresh.user.roles, ["CUSTOMER"]);
    const repeated = await expectStatus(await change(id, "reactivate", admin.cookie), 200);
    assert.equal((await repeated.json()).changed, false);
    const audit = await expectStatus(await request("/api/admin/audit", { cookie: admin.cookie }), 200);
    const { entries } = await audit.json() as { entries: Array<{action: string; role: string | null; reason: string; targetUserId: string}> };
    assert.deepEqual(entries.filter(e => e.targetUserId === id).map(e => [e.action, e.role, e.reason]), [
      ["REACTIVATE_USER", null, "Investigation completed"],
      ["SUSPEND_USER", null, "Security investigation"],
    ]);
  });

  await t.test("last active administrator cannot be suspended", async () => {
    await expectStatus(await change(admin.user.userId, "suspend", admin.cookie), 409);
    assert.equal(await accountStatus(admin.user.userId), "ACTIVE");
  });

  await t.test("failed audit insertion rolls back status and session deletion", async () => {
    const before = await sessionCount(id);
    assert.ok(before > 0);
    // Test-only constraint rejects new suspension audit rows, but preserves old rows.
    await pool.query(`ALTER TABLE admin_audit ADD CONSTRAINT test_reject_suspension
      CHECK (action <> 'SUSPEND_USER') NOT VALID`);
    try {
      await expectStatus(await change(id, "suspend", admin.cookie), 500);
      assert.equal(await accountStatus(id), "ACTIVE");
      assert.equal(await sessionCount(id), before);
    } finally {
      await pool.query("ALTER TABLE admin_audit DROP CONSTRAINT test_reject_suspension");
    }
  });

  await t.test("concurrent login and suspension cannot leave a usable session", async () => {
    const pending = await challenge(customerWallet);
    const [login, suspension] = await Promise.all([
      verify(pending), change(id, "suspend", admin.cookie),
    ]);
    await expectStatus(suspension, 200);
    assert.ok([200, 401, 403].includes(login.status), await login.clone().text());
    const issued = login.status === 200 ? cookie(login, "pt_session") : null;
    assert.equal(await accountStatus(id), "SUSPENDED");
    assert.equal(await sessionCount(id), 0);
    if (issued) await expectStatus(await me(issued), 401);
    await expectStatus(await change(id, "reactivate", admin.cookie), 200);
    if (issued) await expectStatus(await me(issued), 401);
    await expectStatus(await verify(pending), 401);
  });

  await t.test("concurrent suspension and demotion preserve an active administrator", async () => {
    const grant = await request(`/api/admin/users/${id}/roles`, {
      method: "POST", cookie: admin.cookie, body: { role: "ADMINISTRATOR" },
    });
    await expectStatus(grant, 200);
    // Authenticate again, also compatible with privilege-elevation session invalidation.
    const secondAdmin = await signIn(customerWallet);
    assert.ok(secondAdmin.user.roles.includes("ADMINISTRATOR"));
    const responses = await Promise.all([
      change(id, "suspend", admin.cookie),
      request(`/api/admin/users/${admin.user.userId}/roles/ADMINISTRATOR`, {
        method: "DELETE", cookie: secondAdmin.cookie,
      }),
    ]);
    assert.equal(responses.filter(r => r.status === 200).length, 1);
    assert.ok(responses.some(r => r.status === 401 || r.status === 403));
    const remaining = await pool.query(`SELECT COUNT(*)::int AS count
      FROM users u JOIN user_roles ur ON ur.user_id=u.id
      WHERE u.status='ACTIVE' AND ur.role_name='ADMINISTRATOR'`);
    assert.equal(remaining.rows[0].count, 1);
  });
});
