import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import cookieParser from "cookie-parser";
import type { Pool } from "pg";
import {
  createMyTicketsRouter,
  assistanceEditSchema,
} from "../src/routes/myTickets.js";
const id = "11111111-1111-4111-8111-111111111111",
  wallet = "0x" + "a".repeat(40),
  other = "0x" + "b".repeat(40);
const good = {
  expectedUserId: id,
  expectedWallet: wallet,
  expectedOwnerGeneration: "0",
  expectedRevision: 0,
  selections: [1, 4],
};
test("valid support changes and removal accepted", () => {
  assert.ok(assistanceEditSchema.safeParse(good).success);
  assert.ok(
    assistanceEditSchema.safeParse({ ...good, selections: [] }).success,
  );
});
test("reject extra personal details and token overrides", () => {
  for (const key of ["medicalNotes", "contractAddress", "tokenId", "userId"])
    assert.equal(
      assistanceEditSchema.safeParse({ ...good, [key]: "test" }).success,
      false,
    );
});
test("reject duplicate support bits and invalid revisions", () => {
  for (const selections of [[1, 1], [3], [128], ["1"]])
    assert.equal(
      assistanceEditSchema.safeParse({ ...good, selections }).success,
      false,
    );
  for (const expectedRevision of [-1, 0.5, 2147483647, "1"])
    assert.equal(
      assistanceEditSchema.safeParse({ ...good, expectedRevision }).success,
      false,
    );
});
async function withRouter(user: unknown, fn: (base: string) => Promise<void>) {
  const pool = {
    query: async () => ({ rows: user ? [user] : [] }),
  } as unknown as Pool;
  const app = express();
  app.use(express.json(), cookieParser());
  app.use("/api/my-tickets", createMyTicketsRouter(pool));
  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Test server unavailable");
    await fn(`http://127.0.0.1:${address.port}/api/my-tickets`);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((e) => (e ? reject(e) : resolve())),
    );
  }
}
const user = {
  userId: id,
  address: wallet,
  chainId: 31337,
  roles: ["CUSTOMER"],
  expiresAt: new Date(Date.now() + 60_000),
};
const headers = {
  "X-Expected-User-Id": id,
  "X-Expected-Wallet": wallet,
  Cookie: "pt_session=" + "a".repeat(64),
};
test("anonymous requests rejected with no-store", async () =>
  withRouter(null, async (base) => {
    const r = await fetch(`${base}/mine`);
    assert.equal(r.status, 401);
    assert.equal(r.headers.get("cache-control"), "no-store");
  }));
test("different wallet rejected before blockchain reads", async () =>
  withRouter(user, async (base) => {
    const r = await fetch(`${base}/mine`, {
      headers: { ...headers, "X-Expected-Wallet": other },
    });
    assert.equal(r.status, 409);
  }));
test("wrong chain and missing customer role rejected", async () => {
  await withRouter({ ...user, chainId: 1 }, async (base) => {
    assert.equal((await fetch(`${base}/mine`, { headers })).status, 409);
  });
  await withRouter({ ...user, roles: ["ORGANIZER"] }, async (base) => {
    assert.equal((await fetch(`${base}/mine`, { headers })).status, 403);
  });
});
test("untrusted POST origin rejected before edit", async () =>
  withRouter(user, async (base) => {
    const r = await fetch(`${base}/${id}/assistance`, {
      method: "POST",
      headers: {
        ...headers,
        "Content-Type": "application/json",
        Origin: "https://invalid.example",
      },
      body: JSON.stringify(good),
    });
    assert.equal(r.status, 403);
  }));

test("ownership generation is mandatory, bounded decimal string", () => {
  for (const expectedOwnerGeneration of [
    undefined,
    0,
    "-1",
    "bad",
    "01",
    "9223372036854775808",
  ])
    assert.equal(
      assistanceEditSchema.safeParse({ ...good, expectedOwnerGeneration })
        .success,
      false,
    );
  assert.ok(
    assistanceEditSchema.safeParse({ ...good, expectedOwnerGeneration: "2" })
      .success,
  );
});
