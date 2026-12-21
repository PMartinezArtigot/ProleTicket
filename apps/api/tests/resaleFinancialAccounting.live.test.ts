import "dotenv/config";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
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
  "S3-11 PostgreSQL financial lifecycle",
  {
    skip: process.env.RUN_RESALE_FINANCE_TESTS !== "true",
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

      const historic = await active(),
        hr = await capture(historic);
      await finish(await sign(historic, "BUY", hr), "BUY");
      await query(await load("migrations/019_resale_financial_accounting.sql"));
      const prior = (await query("SELECT * FROM resale_financial_postings WHERE reservation_uuid=$1", [hr]))
        .rows[0];
      assert.equal(prior.seller_credit_minor, "3500");
      assert.equal(prior.gas_refund_minor, "42");
      assert.equal(await scalar("SELECT platform_net_minor AS value FROM resale_financial_overview"), "30");
      async function second() {
        return active(1);
      }
      await scenario(
        "historical payout is backfilled and future sale finalization is idempotent",
        async () => {
          const l = await second(),
            r = await capture(l);
          assert.equal(await scalar("SELECT pending_minor AS value FROM resale_financial_overview"), "3632");
          assert.equal(await scalar("SELECT count(*) AS value FROM resale_financial_postings"), "1");
          const tx = await sign(l, "BUY", r);
          const txHash = await scalar(
            "SELECT transaction_hash AS value FROM resale_transaction_attempts WHERE id=$1",
            [tx],
          );
          const blockHash = hash();
          const final = () =>
            scalar(
              "SELECT finalize_resale_attempt($1,$2,'CONFIRMED',111,$3,100000,1000000000,4,3) AS value",
              [tx, txHash, blockHash],
            );
          assert.equal(await final(), "APPLIED");
          assert.equal(await final(), "ALREADY_APPLIED");
          const f = (await query("SELECT * FROM resale_financial_postings WHERE reservation_uuid=$1", [r]))
            .rows[0];
          assert.equal(f.seller_credit_minor, "3500");
          assert.equal(f.gas_refund_minor, "42");
          assert.equal(f.reversal_minor, "0");
          assert.equal(f.listing_recovery_minor, "10");
          assert.equal(
            await scalar("SELECT platform_net_minor AS value FROM resale_financial_overview"),
            "60",
          );
          assert.equal(
            await scalar(
              "SELECT count(*) AS value FROM resale_financial_history WHERE kind='SALE' AND user_id=$1",
              [user(1)],
            ),
            "2",
          );
          assert.equal(
            await scalar(
              "SELECT count(*) AS value FROM resale_financial_history WHERE kind='SALE' AND user_id=$1",
              [user(2)],
            ),
            "0",
          );
          await denied(() => query("UPDATE resale_financial_postings SET seller_credit_minor=1"));
          await denied(() => query("DELETE FROM resale_financial_postings"));
          await denied(() => query("TRUNCATE resale_financial_postings"));
          await denied(
            () => query("INSERT INTO resale_financial_postings SELECT * FROM resale_financial_evidence"),
            "23505",
          );
        },
      );
      await scenario("actual gas above quote never increases charge or reduces seller credit", async () => {
        const l = await second(),
          r = await capture(l),
          tx = await sign(l, "BUY", r);
        await query(
          "UPDATE resale_transaction_attempts SET status='CONFIRMED',receipt_block_number=111,receipt_block_hash=$2,gas_used=400000,effective_gas_price=1000000000,log_index=4,ticket_log_index=3 WHERE id=$1",
          [tx, hash()],
        );
        const f = (await query("SELECT * FROM resale_financial_postings WHERE reservation_uuid=$1", [r]))
          .rows[0];
        assert.equal(f.gas_refund_minor, "0");
        assert.equal(f.seller_credit_minor, "3500");
        assert.equal(f.captured_minor, "3632");
        assert.equal(await scalar("SELECT platform_net_minor AS value FROM resale_financial_overview"), "12");
      });
      await scenario("cancellation refunds unused gas; failed sale reverses full amount", async () => {
        const l = await second(),
          r = await capture(l);
        await finish(await sign(l, "BUY", r), "BUY", false);
        const f = (await query("SELECT * FROM resale_financial_postings WHERE reservation_uuid=$1", [r]))
          .rows[0];
        assert.equal(f.reversal_minor, f.captured_minor);
        assert.equal(f.seller_credit_minor, "0");
        assert.equal(f.operation_gas_cost_minor, "30");
        const cancel = await hold(l, 1, "CANCEL"),
          q = await quote(cancel, 0, 0, 0);
        await consent(cancel, q.id);
        await pay(cancel, q.id, q.total_minor);
        await finish(await sign(l, "CANCEL", cancel), "CANCEL");
        assert.equal(
          await scalar(
            "SELECT gas_refund_minor AS value FROM resale_financial_postings WHERE reservation_uuid=$1",
            [cancel],
          ),
          "42",
        );
        assert.equal(
          await scalar("SELECT count(*) AS value FROM resale_financial_history WHERE kind='SALE'"),
          "1",
        );
        assert.equal(
          await scalar("SELECT platform_net_minor AS value FROM resale_financial_overview"),
          "-30",
        );
      });
      await scenario("decline posts no cash; expired unsigned capture reverses without gas", async () => {
        const l = await second(),
          r = await hold(l);
        await order(r);
        const q = await quote(r);
        await pay(r, q.id, q.total_minor, "DECLINED");
        assert.equal(
          await scalar(
            "SELECT charged_minor AS value FROM resale_financial_history WHERE reservation_id=$1",
            [r],
          ),
          "0",
        );
        const expired = await capture(l, 0.65, 0.5);
        await query("SELECT pg_sleep(.7)");
        await query("SELECT expire_resale_listing($1)", [l]);
        assert.equal(
          await scalar(
            "SELECT reversal_minor AS value FROM resale_financial_postings WHERE reservation_uuid=$1",
            [expired],
          ),
          "3632",
        );
        assert.equal(
          await scalar(
            "SELECT operation_gas_cost_minor AS value FROM resale_financial_postings WHERE reservation_uuid=$1",
            [expired],
          ),
          "0",
        );
        assert.equal(await scalar("SELECT platform_net_minor AS value FROM resale_financial_overview"), "0");
      });
      await query(await load("tests/resale_financial_accounting_schema.sql"));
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
