import "dotenv/config";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import pg from "pg";
import type { PoolClient } from "pg";

// Each scenario runs against private synthetic rows in its own schema. No worker or RPC is needed.
const schema = "pt_resale_test_" + randomUUID().replaceAll("-", "");
const hash = () => "0x" + randomBytes(32).toString("hex");
const wallet = (n: number) => "0x" + String(n).repeat(40);
const relay = "0x976ea74026e726554db657fa54763abd0c3a0aa9";
const settler = "0x14dc79964da2c08b23698b3d3cc7ca32193d9955";
const load = (name: string) => readFile(new URL("../../../database/" + name, import.meta.url), "utf8");
const migrations = [
  "010_ticket_deployments",
  "011_primary_orders",
  "012_primary_checkout",
  "013_primary_issuance",
  "014_my_tickets_assistance",
  "015_resale_marketplaces",
  "016_resale_tracking",
];
type Operation = "LIST" | "BUY" | "CANCEL";
const reject = (promise: Promise<unknown>, code = "23514") => assert.rejects(promise, { code });

test(
  "S3-03 PostgreSQL resale lifecycle",
  {
    skip: process.env.RUN_RESALE_TRACKING_TESTS !== "true",
    timeout: 90000,
  },
  async (t) => {
    assert.equal(process.env.NODE_ENV, "development");
    assert.equal(process.env.PGHOST, "127.0.0.1");
    assert.equal(process.env.PGDATABASE, "proleticket");
    assert.equal(process.env.MOCK_PAYMENTS_ONLY, "true");
    const pool = new pg.Pool({ max: 3, connectionTimeoutMillis: 5000 });
    const a = await pool.connect();
    let created = false;
    const connect = async (c: PoolClient) => {
      await c.query("SET search_path TO " + schema);
      await c.query("SET statement_timeout='10s'");
      assert.equal((await c.query("SELECT current_schema() AS name")).rows[0].name, schema);
    };
    const query = (sql: string, args: unknown[] = []) => a.query(sql, args);
    const scalar = async (sql: string, args: unknown[] = []) => (await query(sql, args)).rows[0].value;
    try {
      assert.equal(await scalar("SELECT current_database() AS value"), "proleticket");
      await query("CREATE SCHEMA " + schema);
      created = true;
      await connect(a);
      await query(await load("tests/resale_tracking_parents.sql"));
      for (const migration of migrations) await query(await load("migrations/" + migration + ".sql"));
      await query(await load("tests/resale_tracking_schema.sql"));
      await query(await load("tests/resale_tracking_seed.sql"));
      const pairs = (
        await query(`SELECT m.id,m.deployment_id,m.variant,o.id AS origin
      FROM resale_marketplaces m JOIN primary_orders o ON o.ticket_deployment_uuid=m.ticket_deployment_uuid
      ORDER BY m.variant DESC`)
      ).rows;
      assert.equal(pairs.length, 2);
      const users = (await query("SELECT user_id FROM wallet_links ORDER BY address")).rows;
      const user = (i: number) => users[i - 1].user_id;
      let nonce = 0;
      const listing = async (
        i = 0,
        seller = 1,
        generation = 0,
        price = 3500,
        origin = pairs[i].origin,
        key = randomUUID(),
        deadline = 100,
        expires = 900,
        block = 100,
        intentNonce = generation * 2,
      ) => {
        const row = await query(
          `INSERT INTO resale_listings(marketplace_uuid,primary_order_uuid,token_id,
        owner_generation,seller_user_id,seller_wallet,request_key,listing_hash,price_minor,intent_nonce,
        signature,signature_deadline,expires_at,verified_block_number,verified_block_hash)
        VALUES($1,$2,1,$3,$4,$5,$6,$7,$8,$9,'0x01',date_trunc('second',clock_timestamp())+$10*interval '1 second',
          date_trunc('second',clock_timestamp())+$11*interval '1 second',$13,$12) RETURNING id`,
          [
            pairs[i].id,
            origin,
            generation,
            user(seller),
            wallet(seller),
            key,
            hash(),
            price,
            intentNonce,
            deadline,
            expires,
            hash(),
            block,
          ],
        );
        return row.rows[0].id as string;
      };
      const hold = async (id: string, actor = 2, kind = "BUY", db = a, seconds = 200, key = randomUUID()) =>
        (
          await db.query(
            `INSERT INTO resale_reservations(listing_uuid,actor_user_id,actor_wallet,kind,request_key,expires_at)
        VALUES($1,$2,$3,$4,$5,clock_timestamp()+$6*interval '1 second') RETURNING id`,
            [id, user(actor), wallet(actor), kind, key, seconds],
          )
        ).rows[0].id as string;
      const order = (id: string, ref = hash()) =>
        query("INSERT INTO resale_orders(reservation_uuid,order_hash) VALUES($1,$2)", [id, ref]);
      const quote = async (id: string, price = 3500, share = 10, admin = 50, seconds = 90, block = 110) =>
        (
          await query(
            `INSERT INTO resale_fee_quotes(reservation_uuid,quote_hash,price_minor,gas_units,gas_price_wei,
        eth_eur_minor,buffer_bps,admin_minor,listing_allocation_minor,block_number,block_hash,expires_at)
        VALUES($1,$2,$3,200000,1000000000,300000,2000,$4,$5,$8,$6,clock_timestamp()+$7*interval '1 second')
        RETURNING id,total_minor,gas_fee_minor`,
            [id, hash(), price, admin, share, hash(), seconds, block],
          )
        ).rows[0];
      const consent = (id: string, q: string, seq = 1) =>
        query(
          `INSERT INTO resale_cancellations(reservation_uuid,quote_uuid,intent_nonce,signature_deadline,intent_hash,signature)
      VALUES($1,$2,$3,date_trunc('second',clock_timestamp())+interval '50 seconds',$4,'0x01')`,
          [id, q, seq, hash()],
        );
      const pay = (id: string, q: string, amount: string, decision = "CAPTURED") =>
        query(
          `INSERT INTO resale_mock_payments(reservation_uuid,quote_uuid,mock_reference,decision,amount_minor)
        VALUES($1,$2,$3,$4,$5)`,
          [id, q, randomUUID(), decision, amount],
        );
      const sign = async (
        id: string,
        op: Operation,
        reservation: string | null = null,
        account = op === "BUY" ? settler : relay,
        n = ++nonce,
        gen = pairs[0].deployment_id,
      ) =>
        (
          await query(
            `INSERT INTO resale_transaction_attempts(listing_uuid,operation,reservation_uuid,deployment_id,
       signer,nonce,transaction_hash,signed_transaction,gas_limit,gas_price_wei,eth_eur_minor)
       VALUES($1,$2,$3,$4,$5,$6,$7,'0x0102',400000,1000000000,300000) RETURNING id`,
            [id, op, reservation, gen, account, n, hash()],
          )
        ).rows[0].id as string;
      const finish = (id: string, op: Operation, ok = true, block = op === "LIST" ? 101 : 111) =>
        query(
          `UPDATE resale_transaction_attempts SET status=$2,receipt_block_number=$3,receipt_block_hash=$4,
       gas_used=100000,effective_gas_price=1000000000,log_index=$5,ticket_log_index=$6 WHERE id=$1`,
          [id, ok ? "CONFIRMED" : "REVERTED", block, hash(), ok ? 4 : null, ok && op === "BUY" ? 3 : null],
        );
      const status = (id: string) =>
        scalar(
          `SELECT status AS value FROM resale_listings WHERE id=$1
      UNION ALL SELECT status FROM resale_reservations WHERE id=$1`,
          [id],
        );
      const active = async (i = 0, price = 3500) => {
        const id = await listing(i, 1, 0, price);
        await finish(await sign(id, "LIST"), "LIST");
        return id;
      };
      const capture = async (id: string, seconds = 200, ttl = 90) => {
        const r = await hold(id, 2, "BUY", a, seconds);
        await order(r);
        const q = await quote(r, 3500, 10, 50, ttl);
        await pay(r, q.id, q.total_minor);
        return r;
      };
      // Roll back each scenario to the same pair of synthetic primary purchases.
      const scenario = async (name: string, fn: () => Promise<void>) => {
        await t.test(name, async () => {
          await query("BEGIN");
          try {
            await fn();
          } finally {
            await query("ROLLBACK");
          }
        });
      };
      const denied = async (fn: () => Promise<unknown>, code = "23514") => {
        await query("SAVEPOINT rejection");
        try {
          await reject(fn(), code);
        } finally {
          await query("ROLLBACK TO rejection");
        }
      };
      await scenario("only the correct issued ticket, owner, price and resale window qualify", async () => {
        await denied(() => listing(0, 2));
        await denied(() => listing(0, 1, 1));
        await denied(() => listing(0, 1, 0, 3501));
        await denied(() => listing(0, 1, 0, 1000, pairs[1].origin));
        await denied(() => listing(0, 1, 0, 1000, pairs[0].origin, randomUUID(), 100, 7200));
        await query("UPDATE users SET status='SUSPENDED' WHERE id=$1", [user(1)]);
        await denied(() => listing());
      });
      await scenario(
        "an unsigned intent can expire without consuming a nonce or allowing a request replay",
        async () => {
          const key = randomUUID();
          const l = await listing(0, 1, 0, 3500, pairs[0].origin, key, 2);
          await query(
            "SELECT pg_sleep(greatest(0,extract(epoch FROM signature_deadline-clock_timestamp()))+0.02) FROM resale_listings WHERE id=$1",
            [l],
          );
          await denied(() => sign(l, "LIST"));
          assert.equal(await scalar("SELECT expire_resale_listing($1) AS value", [l]), "EXPIRED");
          await denied(() => listing(0, 1, 0, 3500, pairs[0].origin, key), "23505");
          assert.equal(await status(await listing()), "PENDING");
        },
      );
      await scenario(
        "registration requires a receipt and immutable deployment-bound signed bytes",
        async () => {
          const l = await listing();
          await denied(() => query("UPDATE resale_listings SET status='ACTIVE' WHERE id=$1", [l]));
          await denied(() => sign(l, "LIST", null, settler));
          await denied(() => sign(l, "LIST", null, relay, 1, randomUUID()));
          const attempt = await sign(l, "LIST");
          await denied(() => query("UPDATE resale_transaction_attempts SET nonce=23 WHERE id=$1", [attempt]));
          await denied(() => finish(attempt, "LIST", true, 99));
          await denied(() => hold(l));
          await finish(attempt, "LIST", false);
          assert.equal(await status(l), "FAILED");
          assert.equal(
            await scalar("SELECT cost_minor AS value FROM platform_gas_ledger WHERE attempt_uuid=$1", [
              attempt,
            ]),
            "30",
          );
          assert.equal(await status(await listing()), "PENDING");
        },
      );
      await scenario(
        "both standards share one signer nonce space within the deployment generation",
        async () => {
          const one = await listing(),
            two = await listing(1);
          const n = ++nonce;
          const attempt = await sign(one, "LIST", null, relay, n);
          await denied(() => sign(two, "LIST"), "23505");
          await finish(attempt, "LIST");
          await denied(() => sign(two, "LIST", null, relay, n), "23505");
          await finish(await sign(two, "LIST"), "LIST");
          await denied(
            () => listing(0, 1, 0, 3500, pairs[0].origin, randomUUID(), 100, 900, 101, 1),
            "23505",
          );
          assert.equal(await scalar("SELECT count(*) AS value FROM resale_available_listings"), "2");
        },
      );
      await scenario(
        "self-purchase, foreign cancellation, payment without quote and duplicate hold fail",
        async () => {
          const l = await active();
          await denied(() => hold(l, 1));
          await denied(() => hold(l, 2, "CANCEL"));
          const r = await hold(l);
          await denied(() => hold(l, 3), "23505");
          await denied(() => hold(l, 1, "CANCEL"), "23505");
          await denied(() => pay(r, randomUUID(), "100"));
          await denied(() => sign(l, "BUY", r));
          await denied(() => query("UPDATE resale_reservations SET status='COMPLETED' WHERE id=$1", [r]));
          assert.equal(await scalar("SELECT count(*) AS value FROM resale_available_listings"), "0");
        },
      );
      await scenario(
        "immutable buyer quote separates asking price, sponsored gas and buyer fees",
        async () => {
          const l = await active(),
            r = await hold(l);
          await denied(() => quote(r));
          await order(r);
          await denied(() => quote(r, 3501));
          await denied(() => quote(r, 3500, 31));
          await denied(() => quote(r, 3500, 10, 50, 121));
          const q = await quote(r);
          assert.equal(q.gas_fee_minor, "72");
          assert.equal(q.total_minor, "3632");
          await denied(() => query("UPDATE resale_fee_quotes SET price_minor=0"));
          await denied(() => pay(r, q.id, "3500"));
          await pay(r, q.id, q.total_minor, "DECLINED");
          assert.equal(await status(r), "DECLINED");
          await denied(() => pay(r, q.id, q.total_minor));
          await denied(() => sign(l, "BUY", r));
          assert.equal(await status(await hold(l, 3)), "HELD");
        },
      );
      await scenario(
        "a declined buyer cannot replay a reservation key or reuse an order reference",
        async () => {
          const l = await active(),
            key = randomUUID(),
            ref = hash();
          const r = await hold(l, 2, "BUY", a, 200, key);
          await order(r, ref);
          const q = await quote(r);
          await pay(r, q.id, q.total_minor, "DECLINED");
          await denied(() => hold(l, 2, "BUY", a, 200, key), "23505");
          const next = await hold(l);
          await denied(() => order(next, ref), "23505");
          await order(next);
          await denied(() => pay(next, q.id, q.total_minor));
        },
      );
      await scenario("zero asking price is valid and still itemizes service cost", async () => {
        const l = await active(0, 0),
          r = await hold(l);
        await order(r);
        assert.equal((await quote(r, 0, 0, 0)).total_minor, "72");
      });
      await scenario(
        "seller cancellation requires a matching signed quote and charges cancellation gas only",
        async () => {
          const l = await active(),
            r = await hold(l, 1, "CANCEL");
          await denied(() => order(r));
          await denied(() => quote(r, 0, 10, 0));
          await denied(() => quote(r, 0, 0, 1));
          const q = await quote(r, 0, 0, 0);
          assert.equal(q.total_minor, "72");
          await denied(() => pay(r, q.id, q.total_minor));
          await denied(() => consent(r, q.id, 0));
          await consent(r, q.id);
          const swapped = await quote(r, 0, 0, 0);
          await denied(() => pay(r, swapped.id, swapped.total_minor));
          await pay(r, q.id, q.total_minor);
          await denied(() => sign(l, "BUY", r));
          const tx = await sign(l, "CANCEL", r);
          await finish(tx, "CANCEL");
          assert.equal(await status(l), "CANCELLED");
          assert.equal(await status(r), "COMPLETED");
          await denied(() => hold(l, 3));
          await denied(() => listing(0, 1, 0, 3500, pairs[0].origin, randomUUID(), 100, 900, 111, 0));
          const next = await listing(0, 1, 0, 3500, pairs[0].origin, randomUUID(), 100, 900, 111, 2);
          assert.equal(await status(next), "PENDING");
          assert.equal(await scalar("SELECT count(*) AS value FROM resale_ownership_history"), "0");
          assert.equal(
            await scalar("SELECT sum(recovered_listing_minor) AS value FROM platform_gas_ledger"),
            "0",
          );
        },
      );
      await scenario(
        "a reverted cancellation reverses exactly once and leaves the listing usable",
        async () => {
          const l = await active(),
            r = await hold(l, 1, "CANCEL"),
            q = await quote(r, 0, 0, 0);
          await consent(r, q.id);
          await pay(r, q.id, q.total_minor);
          const tx = await sign(l, "CANCEL", r);
          await finish(tx, "CANCEL", false);
          assert.equal(await status(r), "REVERSED");
          assert.equal(await status(l), "ACTIVE");
          await denied(() => finish(tx, "CANCEL"));
          assert.equal(await status(await hold(l, 2)), "HELD");
        },
      );
      await scenario("overdue unsigned capture can be reversed once, never signed afterward", async () => {
        const l = await active(),
          r = await capture(l, 0.65, 0.5);
        await denied(() =>
          query(
            "INSERT INTO resale_payment_reversals VALUES($1,'EXPIRED_BEFORE_SIGNING',clock_timestamp())",
            [r],
          ),
        );
        await query("SELECT pg_sleep(0.7)");
        await denied(() => sign(l, "BUY", r));
        await query("SELECT expire_resale_listing($1)", [l]);
        await query("SELECT expire_resale_listing($1)", [l]);
        assert.equal(await status(r), "REVERSED");
        assert.equal(await scalar("SELECT count(*) AS value FROM resale_payment_reversals"), "1");
      });
      await scenario(
        "unknown signed purchase retains exclusivity past timeout, then a late revert compensates once",
        async () => {
          const l = await active(),
            r = await capture(l, 0.65, 0.5),
            tx = await sign(l, "BUY", r);
          await query("SELECT pg_sleep(0.7)");
          assert.equal(await scalar("SELECT expire_resale_listing($1) AS value", [l]), "RECONCILE");
          await denied(() =>
            query(
              "INSERT INTO resale_payment_reversals(reservation_uuid,reason) VALUES($1,'EXPIRED_BEFORE_SIGNING')",
              [r],
            ),
          );
          await denied(() => hold(l, 1, "CANCEL"), "23505");
          await denied(() => hold(l, 3), "23505");
          await denied(() => query("INSERT INTO platform_gas_ledger(attempt_uuid) VALUES($1)", [tx]));
          await finish(tx, "BUY", false);
          await denied(() => finish(tx, "BUY", false));
          assert.equal(await status(r), "REVERSED");
          assert.equal(await scalar("SELECT count(*) AS value FROM resale_payment_reversals"), "1");
          assert.equal(
            await scalar("SELECT sum(recovered_listing_minor) AS value FROM platform_gas_ledger"),
            "0",
          );
          assert.equal(await status(await hold(l, 3)), "HELD");
        },
      );
      await scenario("late success is applied once and a conflicting receipt is rejected", async () => {
        const l = await active(),
          r = await capture(l, 0.65, 0.5),
          tx = await sign(l, "BUY", r);
        const txHash = await scalar(
          "SELECT transaction_hash AS value FROM resale_transaction_attempts WHERE id=$1",
          [tx],
        );
        const receipt = hash();
        const finalize = (blockHash = receipt, sentHash = txHash) =>
          scalar("SELECT finalize_resale_attempt($1,$2,'CONFIRMED',111,$3,100000,1000000000,4,3) AS value", [
            tx,
            sentHash,
            blockHash,
          ]);
        await denied(() => finalize(receipt, hash()));
        await query("SELECT pg_sleep(0.7)");
        assert.equal(await scalar("SELECT expire_resale_listing($1) AS value", [l]), "RECONCILE");
        assert.equal(await finalize(), "APPLIED");
        assert.equal(await finalize(), "ALREADY_APPLIED");
        await denied(() => finalize(hash()));
        assert.equal(await status(l), "FILLED");
        assert.equal(await scalar("SELECT count(*) AS value FROM resale_ownership_history"), "1");
        assert.equal(await scalar("SELECT count(*) AS value FROM platform_gas_ledger"), "2");
        assert.equal(await scalar("SELECT count(*) AS value FROM resale_payment_reversals"), "0");
      });
      await scenario("expired quote cannot be charged and stale unpaid holds are released", async () => {
        const l = await active(),
          r = await hold(l, 2, "BUY", a, 0.8);
        await order(r);
        const q = await quote(r, 3500, 10, 50, 0.2);
        await query("SELECT pg_sleep(0.3)");
        await denied(() => pay(r, q.id, q.total_minor));
        await query("SELECT pg_sleep(0.6)");
        await hold(l, 3);
        assert.equal(await status(r), "EXPIRED");
      });
      for (const i of [0, 1])
        await scenario(
          pairs[i].variant + " confirmed sale transfers the ownership generation exactly once",
          async () => {
            const l = await active(i),
              r = await capture(l),
              tx = await sign(l, "BUY", r);
            await denied(() => finish(tx, "LIST", true, 111));
            await denied(() => finish(tx, "BUY", true, 110));
            await finish(tx, "BUY");
            assert.equal(await status(l), "FILLED");
            assert.equal(await status(r), "COMPLETED");
            assert.equal(
              await scalar("SELECT buyer_wallet AS value FROM resale_ownership_history"),
              wallet(2),
            );
            assert.equal(
              await scalar(
                "SELECT recovered_listing_minor AS value FROM platform_gas_ledger WHERE attempt_uuid=$1",
                [tx],
              ),
              "10",
            );
            await denied(() => finish(tx, "BUY"));
            await denied(() => listing(i, 1, 0));
            await denied(() => listing(i, 2, 0));
            await denied(() => listing(i, 2, 1)); // listing helper uses block 100, older than receipt 111
            const next = await listing(i, 2, 1, 3500, pairs[i].origin, randomUUID(), 100, 900, 111);
            await finish(await sign(next, "LIST"), "LIST", true, 112);
            const returning = await hold(next, 1);
            await order(returning);
            const q = await quote(returning, 3500, 10, 50, 90, 115);
            await pay(returning, q.id, q.total_minor);
            await finish(await sign(next, "BUY", returning), "BUY", true, 116);
            assert.equal(await scalar("SELECT count(*) AS value FROM resale_ownership_history"), "2");
            assert.equal(
              await scalar("SELECT buyer_wallet AS value FROM resale_ownership_history WHERE generation=2"),
              wallet(1),
            );
            await denied(() => listing(i, 1, 0, 3500, pairs[i].origin, randomUUID(), 100, 900, 116, 4));
            assert.equal(
              await status(await listing(i, 1, 2, 3500, pairs[i].origin, randomUUID(), 100, 900, 116)),
              "PENDING",
            );
            await denied(() => query("DELETE FROM platform_gas_ledger"));
            await denied(() => query("TRUNCATE resale_transaction_attempts CASCADE"));
          },
        );
      // Race on independent DB sessions. Both statements reach PostgreSQL before the first commits.
      for (const i of [0, 1])
        await t.test(i === 0 ? "two buyers race" : "purchase races cancellation", async () => {
          const l = await active(i);
          const b = await pool.connect();
          let pending: Promise<string> | undefined;
          try {
            await connect(b);
            const pid = (await b.query("SELECT pg_backend_pid() AS id")).rows[0].id;
            await query("BEGIN");
            const winner = await hold(l);
            pending = hold(l, i === 0 ? 3 : 1, i === 0 ? "BUY" : "CANCEL", b).then(
              () => "won",
              (e: { code: string }) => e.code,
            );
            let blocked = false;
            for (let n = 0; n < 100; n++) {
              blocked = await scalar("SELECT pg_backend_pid()=ANY(pg_blocking_pids($1)) AS value", [pid]);
              if (blocked) break;
              await sleep(10);
            }
            assert.equal(blocked, true);
            await query("COMMIT");
            assert.equal(await pending, "23505");
            assert.equal(await status(winner), "HELD");
          } catch (err) {
            await query("ROLLBACK");
            throw err;
          } finally {
            if (pending) await pending;
            b.release(true);
          }
        });
    } finally {
      try {
        if (created) {
          await query("ROLLBACK");
          await query("SET client_min_messages=warning");
          await query("DROP SCHEMA " + schema + " CASCADE");
        }
      } finally {
        a.release(true);
        await pool.end();
      }
    }
  },
);
