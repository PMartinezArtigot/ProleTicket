import "dotenv/config";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import pg from "pg";
import type { PoolClient } from "pg";
import { reconcileExpiredResaleListings } from "../src/blockchain/resaleExpiry.js";

const hash = () => "0x" + randomBytes(32).toString("hex");
const seller = "0x" + "1".repeat(40);
const buyer = "0x" + "2".repeat(40);
const relayer = "0x976ea74026e726554db657fa54763abd0c3a0aa9";
const settler = "0x14dc79964da2c08b23698b3d3cc7ca32193d9955";
const load = (name: string) =>
  readFile(new URL("../../../database/" + name, import.meta.url), "utf8");

test(
  "S3-08.1 automatic expiry reconciliation (isolated PostgreSQL schema)",
  {
    skip: process.env.RUN_RESALE_EXPIRY_TESTS !== "true",
    timeout: 90000,
  },
  async (t) => {
    assert.equal(process.env.NODE_ENV, "development");
    assert.equal(process.env.MOCK_PAYMENTS_ONLY, "true");
    assert.equal(process.env.PGHOST, "127.0.0.1");
    assert.equal(process.env.PGDATABASE, "proleticket");
    const pool = new pg.Pool({ max: 2, connectionTimeoutMillis: 5000 });
    const a = await pool.connect();
    const schema = "pt_resale_test_" + randomUUID().replaceAll("-", "");
    let created = false;
    const connect = async (c: PoolClient) => {
      await c.query("SET search_path TO " + schema);
      await c.query("SET statement_timeout='10s'");
      assert.equal(
        (await c.query("SELECT current_schema() AS name")).rows[0].name,
        schema,
      );
    };
    const query = (sql: string, args: unknown[] = []) => a.query(sql, args);
    const scalar = async (sql: string, args: unknown[] = []) =>
      (await query(sql, args)).rows[0].value;
    try {
      assert.equal(
        await scalar("SELECT current_database() AS value"),
        "proleticket",
      );
      await query("CREATE SCHEMA " + schema);
      created = true;
      await connect(a);
      await query(await load("tests/resale_tracking_parents.sql"));
      for (const migration of [
        "010_ticket_deployments",
        "011_primary_orders",
        "012_primary_checkout",
        "013_primary_issuance",
        "014_my_tickets_assistance",
        "015_resale_marketplaces",
        "016_resale_tracking",
      ])
        await query(await load("migrations/" + migration + ".sql"));
      await query(await load("tests/resale_tracking_seed.sql"));
      // Synthetic receipts/raw bytes exercise SQL guards only. No actual user,
      // ticket, marketplace, session, balance or on-chain transaction is touched.
      const pairs = (
        await query(`SELECT m.id,m.deployment_id,m.variant,o.id AS origin
      FROM resale_marketplaces m JOIN primary_orders o ON o.ticket_deployment_uuid=m.ticket_deployment_uuid
      ORDER BY m.variant DESC`)
      ).rows;
      assert.equal(pairs.length, 2);
      const ids = pairs.map((p) => p.id as string);
      const sellerId = await scalar(
        "SELECT user_id AS value FROM wallet_links WHERE address=$1",
        [seller],
      );
      const buyerId = await scalar(
        "SELECT user_id AS value FROM wallet_links WHERE address=$1",
        [buyer],
      );
      let txNonce = 0;
      async function listing(
        i: number,
        deadline = 100,
        expires = 900,
        nonce = 0,
        block = 100,
      ) {
        return (
          await query(
            `INSERT INTO resale_listings(marketplace_uuid,primary_order_uuid,token_id,
        owner_generation,seller_user_id,seller_wallet,request_key,listing_hash,price_minor,intent_nonce,
        signature,signature_deadline,expires_at,verified_block_number,verified_block_hash)
        VALUES($1,$2,1,0,$3,$4,$5,$6,3500,$7,'0x01',
          date_trunc('second',clock_timestamp())+$8*interval '1 second',
          date_trunc('second',clock_timestamp())+$9*interval '1 second',$10,$11)
        RETURNING id`,
            [
              ids[i],
              pairs[i].origin,
              sellerId,
              seller,
              randomUUID(),
              hash(),
              nonce,
              deadline,
              expires,
              block,
              hash(),
            ],
          )
        ).rows[0].id as string;
      }
      async function sign(
        id: string,
        i: number,
        reservation?: string,
        kind: "BUY" | "CANCEL" = "BUY",
      ) {
        return (
          await query(
            `INSERT INTO resale_transaction_attempts(listing_uuid,operation,reservation_uuid,
        deployment_id,signer,nonce,transaction_hash,signed_transaction,gas_limit,gas_price_wei,eth_eur_minor)
        VALUES($1,$2,$3,$4,$5,$6,$7,'0x0102',400000,1000000000,300000) RETURNING id`,
            [
              id,
              reservation ? kind : "LIST",
              reservation ?? null,
              pairs[i].deployment_id,
              reservation && kind === "BUY" ? settler : relayer,
              ++txNonce,
              hash(),
            ],
          )
        ).rows[0].id as string;
      }
      async function finish(id: string, success: boolean, block: number) {
        await query(
          `UPDATE resale_transaction_attempts SET status=$2,receipt_block_number=$3,
        receipt_block_hash=$4,gas_used=100000,effective_gas_price=1000000000,
        log_index=$5,ticket_log_index=NULL WHERE id=$1`,
          [
            id,
            success ? "CONFIRMED" : "REVERTED",
            block,
            hash(),
            success ? 4 : null,
          ],
        );
      }
      async function active(i: number, deadline = 100, expires = 900) {
        const id = await listing(i, deadline, expires);
        await finish(await sign(id, i), true, 101);
        return id;
      }
      async function reserve(id: string, seconds: number) {
        return (
          await query(
            `INSERT INTO resale_reservations(listing_uuid,actor_user_id,actor_wallet,kind,request_key,expires_at)
        VALUES($1,$2,$3,'BUY',$4,clock_timestamp()+$5*interval '1 second') RETURNING id`,
            [id, buyerId, buyer, randomUUID(), seconds],
          )
        ).rows[0].id as string;
      }
      async function capture(
        id: string,
        seconds: number,
        quoteSeconds: number,
      ) {
        const r = await reserve(id, seconds);
        await query(
          "INSERT INTO resale_orders(reservation_uuid,order_hash) VALUES($1,$2)",
          [r, hash()],
        );
        const q = (
          await query(
            `INSERT INTO resale_fee_quotes(reservation_uuid,quote_hash,price_minor,gas_units,gas_price_wei,
        eth_eur_minor,buffer_bps,admin_minor,listing_allocation_minor,block_number,block_hash,expires_at)
        VALUES($1,$2,3500,200000,1000000000,300000,2000,50,10,110,$3,
          clock_timestamp()+$4*interval '1 second') RETURNING id,total_minor`,
            [r, hash(), hash(), quoteSeconds],
          )
        ).rows[0];
        await query(
          `INSERT INTO resale_mock_payments(reservation_uuid,quote_uuid,mock_reference,decision,amount_minor)
        VALUES($1,$2,$3,'CAPTURED',$4)`,
          [r, q.id, randomUUID(), q.total_minor],
        );
        return r;
      }
      const status = (id: string) =>
        scalar(
          `SELECT status AS value FROM resale_listings WHERE id=$1
      UNION ALL SELECT status FROM resale_reservations WHERE id=$1
      UNION ALL SELECT status FROM resale_transaction_attempts WHERE id=$1`,
          [id],
        );
      const waitListings = async (list: string[], deadline = false) => {
        await query(
          `SELECT pg_sleep(greatest(0,extract(epoch FROM max(${deadline ? "signature_deadline" : "expires_at"})-clock_timestamp()))+0.05)
        FROM resale_listings WHERE id=ANY($1::uuid[])`,
          [list],
        );
      };
      async function scenario(name: string, fn: () => Promise<void>) {
        await t.test(name, async () => {
          await query("BEGIN");
          try {
            await fn();
          } finally {
            await query("ROLLBACK");
          }
        });
      }
      await scenario(
        "both confirmed variants expire with no hold, retain evidence, and can relist at the next nonce",
        async () => {
          const first = await active(0, 3, 4),
            second = await active(1, 3, 4);
          assert.deepEqual(await reconcileExpiredResaleListings(a, ids), []);
          await waitListings([first, second]);
          assert.deepEqual(await reconcileExpiredResaleListings(a, []), []);
          assert.deepEqual(
            await reconcileExpiredResaleListings(a, [randomUUID()]),
            [],
          );
          assert.deepEqual(await reconcileExpiredResaleListings(a, [ids[0]]), [
            { id: first, result: "EXPIRED" },
          ]);
          assert.equal(await status(second), "ACTIVE");
          assert.deepEqual(await reconcileExpiredResaleListings(a, ids), [
            { id: second, result: "EXPIRED" },
          ]);
          assert.deepEqual(await reconcileExpiredResaleListings(a, ids), []);
          assert.equal(
            await scalar("SELECT count(*) AS value FROM platform_gas_ledger"),
            "2",
          );
          assert.equal(
            await scalar(
              "SELECT count(*) AS value FROM resale_ownership_history",
            ),
            "0",
          );
          for (const i of [0, 1]) {
            assert.equal(await status([first, second][i]), "EXPIRED");
            const next = await listing(i, 100, 900, 1, 101);
            assert.equal(await status(next), "PENDING");
            await finish(await sign(next, i), true, 102);
            assert.equal(await status(next), "ACTIVE");
          }
          assert.equal(
            await scalar(
              "SELECT count(*) AS value FROM resale_available_listings",
            ),
            "2",
          );
          assert.equal(
            await scalar(
              "SELECT count(*) AS value FROM resale_ownership_history",
            ),
            "0",
          );
        },
      );
      await scenario(
        "expired unsigned PENDING intent releases its slot; signed intent stays PENDING",
        async () => {
          const first = await listing(0, 3, 20),
            second = await listing(1, 3, 20);
          const signed = await sign(second, 1);
          await waitListings([first, second], true);
          assert.deepEqual(await reconcileExpiredResaleListings(a, ids), [
            { id: first, result: "EXPIRED" },
          ]);
          assert.equal(await status(second), "PENDING");
          assert.equal(await status(signed), "SIGNED");
          assert.equal(await status(await listing(0)), "PENDING"); // no nonce consumed
        },
      );
      await scenario(
        "expired unpaid hold and unsigned captured payment release an otherwise live listing exactly once",
        async () => {
          const first = await active(0),
            second = await active(1);
          const hold = await reserve(first, 1.5),
            paid = await capture(second, 1.5, 1.0);
          await query("SELECT pg_sleep(1.6)");
          const results = await reconcileExpiredResaleListings(a, ids);
          assert.equal(results.length, 2);
          assert.ok(results.every((x) => x.result === "ACTIVE"));
          assert.equal(await status(hold), "EXPIRED");
          assert.equal(await status(paid), "REVERSED");
          assert.equal(
            await scalar(
              "SELECT reason AS value FROM resale_payment_reversals WHERE reservation_uuid=$1",
              [paid],
            ),
            "EXPIRED_BEFORE_SIGNING",
          );
          assert.deepEqual(await reconcileExpiredResaleListings(a, ids), []);
          assert.equal(
            await scalar(
              "SELECT count(*) AS value FROM resale_payment_reversals",
            ),
            "1",
          );
          assert.equal(
            await scalar(
              "SELECT count(*) AS value FROM resale_available_listings",
            ),
            "2",
          );
        },
      );
      await scenario(
        "expired listing with an unresolved signed BUY is untouched; unrelated expiry still works",
        async () => {
          const first = await active(0, 3, 5),
            second = await active(1, 3, 5);
          const paid = await capture(first, 1.5, 1.0),
            signed = await sign(first, 0, paid);
          await waitListings([first, second]);
          assert.deepEqual(await reconcileExpiredResaleListings(a, ids), [
            { id: second, result: "EXPIRED" },
          ]);
          assert.equal(await status(first), "ACTIVE");
          assert.equal(await status(paid), "CAPTURED");
          assert.equal(await status(signed), "SIGNED");
          assert.equal(
            await scalar(
              "SELECT count(*) AS value FROM resale_payment_reversals",
            ),
            "0",
          );
          // A verified revert is represented by the synthetic test receipt.
          await finish(signed, false, 111);
          assert.equal(await status(paid), "REVERSED");
          assert.deepEqual(await reconcileExpiredResaleListings(a, ids), [
            { id: first, result: "EXPIRED" },
          ]);
          assert.equal(
            await scalar(
              "SELECT count(*) AS value FROM resale_payment_reversals",
            ),
            "1",
          );
        },
      );
      await scenario(
        "an expired listing and its unsigned captured payment reconcile in the same guarded transition",
        async () => {
          const first = await active(0, 3, 5);
          const paid = await capture(first, 1.5, 1.0);
          await waitListings([first]);
          assert.deepEqual(await reconcileExpiredResaleListings(a, ids), [
            { id: first, result: "EXPIRED" },
          ]);
          assert.equal(await status(paid), "REVERSED");
          assert.equal(await status(first), "EXPIRED");
          assert.deepEqual(await reconcileExpiredResaleListings(a, ids), []);
          assert.equal(
            await scalar(
              "SELECT count(*) AS value FROM resale_payment_reversals",
            ),
            "1",
          );
        },
      );
      await scenario(
        "expired cancellation consent reverses an unsigned capture but never abandons signed bytes",
        async () => {
          const first = await active(0),
            second = await active(1);
          async function captureCancel(id: string) {
            const r = (
              await query(
                `INSERT INTO resale_reservations(listing_uuid,actor_user_id,actor_wallet,kind,request_key,expires_at)
              VALUES($1,$2,$3,'CANCEL',$4,clock_timestamp()+interval '60 seconds') RETURNING id`,
                [id, sellerId, seller, randomUUID()],
              )
            ).rows[0].id;
            const q = (
              await query(
                `INSERT INTO resale_fee_quotes(reservation_uuid,quote_hash,price_minor,gas_units,gas_price_wei,
              eth_eur_minor,buffer_bps,admin_minor,listing_allocation_minor,block_number,block_hash,expires_at)
              VALUES($1,$2,0,250000,1000000000,300000,2000,0,0,110,$3,clock_timestamp()+interval '30 seconds') RETURNING id,total_minor`,
                [r, hash(), hash()],
              )
            ).rows[0];
            await query(
              `INSERT INTO resale_cancellations(reservation_uuid,quote_uuid,intent_nonce,signature_deadline,intent_hash,signature)
              VALUES($1,$2,1,date_trunc('second',clock_timestamp())+interval '4 seconds',$3,'0x01')`,
              [r, q.id, hash()],
            );
            await query(
              "INSERT INTO resale_mock_payments(reservation_uuid,quote_uuid,mock_reference,decision,amount_minor) VALUES($1,$2,$3,'CAPTURED',$4)",
              [r, q.id, randomUUID(), q.total_minor],
            );
            return r as string;
          }
          const unsigned = await captureCancel(first),
            paid = await captureCancel(second),
            signed = await sign(second, 1, paid, "CANCEL");
          await query("SELECT pg_sleep(4.1)");
          assert.deepEqual(await reconcileExpiredResaleListings(a, ids), [
            { id: first, result: "ACTIVE" },
          ]);
          assert.equal(await status(unsigned), "REVERSED");
          assert.equal(await status(paid), "CAPTURED");
          assert.equal(await status(signed), "SIGNED");
          assert.equal(
            await scalar(
              "SELECT reason AS value FROM resale_payment_reversals WHERE reservation_uuid=$1",
              [unsigned],
            ),
            "EXPIRED_BEFORE_SIGNING",
          );
          assert.equal(
            await scalar(
              "SELECT count(*) AS value FROM resale_available_listings",
            ),
            "1",
          );
          // Synthetic verified revert proves the SQL reversal and ledger path.
          await finish(signed, false, 111);
          assert.equal(await status(paid), "REVERSED");
          assert.equal(await status(second), "ACTIVE");
          assert.equal(
            await scalar(
              "SELECT count(*) AS value FROM resale_available_listings",
            ),
            "2",
          );
          assert.equal(
            await scalar(
              "SELECT reason AS value FROM resale_payment_reversals WHERE reservation_uuid=$1",
              [paid],
            ),
            "VERIFIED_REVERT",
          );
          assert.deepEqual(await reconcileExpiredResaleListings(a, ids), []);
        },
      );
      // Independent sessions: take a real parent row lock; the worker should
      // skip that row without blocking, but still process a different listing.
      await t.test(
        "locked listing is skipped and picked up on a later pass",
        async () => {
          const first = await active(0, 3, 4),
            second = await active(1, 3, 4);
          await waitListings([first, second]);
          const b = await pool.connect();
          try {
            await connect(b);
            await query("BEGIN");
            await query(
              "SELECT id FROM resale_listings WHERE id=$1 FOR UPDATE",
              [first],
            );
            assert.deepEqual(await reconcileExpiredResaleListings(b, ids), [
              { id: second, result: "EXPIRED" },
            ]);
            await query("COMMIT");
            assert.deepEqual(await reconcileExpiredResaleListings(b, ids), [
              { id: first, result: "EXPIRED" },
            ]);
          } finally {
            await query("ROLLBACK");
            b.release(true);
          }
        },
      );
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
