import "dotenv/config";
import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import { readReportMetrics } from "../src/services/organizerEventReport.js";

// Temporary tables shadow the application tables for this one transaction only.
// No application data is read, written or removed by this synthetic SQL test.
test(
  "SQL report isolates event/deployment, separates resale and VIP counts, and suppresses small support cohorts",
  {
    skip: process.env.RUN_ORGANIZER_REPORT_DB_TESTS !== "true",
    timeout: 20000,
  },
  async () => {
    assert.equal(process.env.PGHOST, "127.0.0.1");
    const pool = new pg.Pool(),
      db = await pool.connect();
    try {
      await db.query("BEGIN");
      await db.query("SET LOCAL search_path=pg_temp,public");
      await db.query(`
      CREATE TEMP TABLE primary_orders(id text,status text,expires_at timestamptz,face_value_minor bigint,event_uuid text,ticket_deployment_uuid text,event_id numeric);
      CREATE TEMP TABLE primary_issuance_attempts(order_uuid text,status text,ticket_deployment_uuid text,receipt_block_number bigint,token_id numeric);
      CREATE TEMP TABLE resale_listings(id text,status text,expires_at timestamptz,price_minor bigint,primary_order_uuid text,token_id numeric,marketplace_uuid text);
      CREATE TEMP TABLE resale_marketplaces(id text,ticket_deployment_uuid text);
      CREATE TEMP TABLE resale_reservations(id text,listing_uuid text,kind text,status text);
      CREATE TEMP TABLE resale_transaction_attempts(reservation_uuid text,listing_uuid text,operation text,status text,receipt_block_number bigint);
      CREATE TEMP TABLE admission_redemption_receipts(challenge text,benefit_bit int,token_id numeric,ticket_deployment_uuid text,controller_uuid text,receipt_block_number bigint);
      CREATE TEMP TABLE admission_challenges(challenge text,benefit_bit int,event_uuid text,manager_deployment_uuid text,event_id numeric,ticket_deployment_uuid text,controller_uuid text);
      CREATE TEMP TABLE admission_credential_claims(challenge text,token_id numeric,primary_order_uuid text);
      CREATE TEMP TABLE current_ticket_ownership(primary_order_uuid text,owner_user_id text,generation bigint,reservation_uuid text);
      CREATE TEMP TABLE primary_ticket_assistance(order_uuid text,assistance_mask int);
      CREATE TEMP TABLE resale_pending_assistance(reservation_uuid text,needs_mask int);
      CREATE TEMP TABLE resale_ticket_assistance(reservation_uuid text,assistance_mask int);
      CREATE TEMP TABLE resale_ownership_history(primary_order_uuid text,generation bigint,receipt_block_number bigint);
      INSERT INTO primary_orders SELECT 'o'||n,'ISSUED',now(),101,'event','ticket',1 FROM generate_series(1,11)n;
      INSERT INTO primary_issuance_attempts SELECT 'o'||n,'CONFIRMED','ticket',5,n FROM generate_series(1,11)n;
      INSERT INTO current_ticket_ownership SELECT 'o'||n,'u'||n,0,NULL FROM generate_series(1,11)n;
      INSERT INTO primary_ticket_assistance SELECT 'o'||n,1 FROM generate_series(1,6)n;
      UPDATE current_ticket_ownership SET generation=1,reservation_uuid='r5' WHERE primary_order_uuid='o5';
      UPDATE current_ticket_ownership SET generation=2,reservation_uuid='r6b' WHERE primary_order_uuid='o6';
      INSERT INTO resale_pending_assistance VALUES('r5',1),('r6a',1),('r6b',2);
      INSERT INTO resale_ticket_assistance VALUES('r5',0);
      INSERT INTO resale_ownership_history VALUES('o5',1,6),('o6',1,6),('o6',2,7);
      INSERT INTO primary_orders VALUES
        ('hold','RESERVED',now()+interval '1 hour',101,'event','ticket',1),
        ('expired','RESERVED',now()-interval '1 hour',101,'event','ticket',1),
        ('pending','PAYMENT_AUTHORIZED',now(),101,'event','ticket',1),
        ('failed','ISSUANCE_FAILED',now(),101,'event','ticket',1),
        ('future','ISSUED',now(),101,'event','ticket',1),
        ('foreign','ISSUED',now(),999999,'other-event','ticket',1),
        ('stale','ISSUED',now(),999999,'event','other-ticket',1);
      INSERT INTO primary_issuance_attempts VALUES ('future','CONFIRMED','ticket',99,99),
        ('foreign','CONFIRMED','ticket',5,1),('stale','CONFIRMED','other-ticket',5,1);
      INSERT INTO resale_marketplaces VALUES('market','ticket'),('foreign-market','other-ticket');
      INSERT INTO resale_listings VALUES
        ('l5','FILLED',now(),100,'o5',5,'market'),
        ('l6a','FILLED',now(),120,'o6',6,'market'),
        ('l6b','FILLED',now(),130,'o6',6,'market'),
        ('active','ACTIVE',now()+interval '1 hour',10,'o7',7,'market'),
        ('expired','ACTIVE',now()-interval '1 hour',10,'o8',8,'market'),
        ('pending','PENDING',now(),10,'o9',9,'market'),
        ('wrong','ACTIVE',now()+interval '1 hour',10,'o1',1,'foreign-market'),
        ('cancelled','CANCELLED',now(),10,'o10',10,'market');
      INSERT INTO resale_reservations VALUES ('r5','l5','BUY','COMPLETED'),('r6a','l6a','BUY','COMPLETED'),
        ('r6b','l6b','BUY','COMPLETED'),('cancel','cancelled','CANCEL','COMPLETED'),('reversed','active','BUY','REVERSED');
      INSERT INTO resale_transaction_attempts VALUES ('r5','l5','BUY','CONFIRMED',6),
        ('r6a','l6a','BUY','CONFIRMED',6),('r6b','l6b','BUY','CONFIRMED',7),
        ('cancel','cancelled','CANCEL','CONFIRMED',8),('reversed','active','BUY','REVERTED',8);
      INSERT INTO admission_redemption_receipts VALUES
        ('entry1',0,1,'ticket','controller',9),('entry2',0,2,'ticket','controller',9),
        ('vip1',1,1,'ticket','controller',10),('vip2',2,1,'ticket','controller',10),
        ('other',0,1,'other-ticket','other-controller',9),('future',0,3,'ticket','controller',99),
        ('wrong-event',0,4,'ticket','controller',9);
      INSERT INTO admission_challenges SELECT challenge,benefit_bit,
        CASE WHEN challenge='wrong-event' THEN 'other-event' ELSE 'event' END,
        'manager',1,ticket_deployment_uuid,controller_uuid FROM admission_redemption_receipts;
      INSERT INTO admission_credential_claims SELECT challenge,token_id,'o'||token_id FROM admission_redemption_receipts;
    `);
      const scope = {
        eventUuid: "event",
        managerDeploymentUuid: "manager",
        ticketDeploymentUuid: "ticket",
        controllerUuid: "controller",
        eventId: "1",
        verifiedBlock: "10",
      };
      const r = await readReportMetrics(db, scope, 100n, 100n);
      assert.deepEqual(
        { ...r, asOf: undefined },
        {
          asOf: undefined,
          capacity: 100,
          configuredCapacity: 100,
          issued: 11,
          reserved: 1,
          paymentPending: 1,
          primaryFaceValueMinor: "1111",
          pendingListings: 1,
          activeListings: 1,
          expiredUnreconciled: 1,
          completedResales: 3,
          resaleVolumeMinor: "350",
          entries: 2,
          benefitsConsumed: 2,
          assistanceBand: "5-9",
        },
      );
      // Multiple tickets owned by one requester don't count as multiple people.
      await db.query(
        "UPDATE current_ticket_ownership SET owner_user_id='u1' WHERE primary_order_uuid='o2'",
      );
      assert.equal(
        (await readReportMetrics(db, scope, 100n, 100n)).assistanceBand,
        "SUPPRESSED",
      );
      await db.query(
        "UPDATE current_ticket_ownership SET owner_user_id='u2' WHERE primary_order_uuid='o2'",
      );
      // Latest resale override, not the earlier owner's assistance, drives the aggregate.
      await db.query("INSERT INTO resale_ticket_assistance VALUES('r6b',0)");
      assert.equal(
        (await readReportMetrics(db, scope, 100n, 100n)).assistanceBand,
        "SUPPRESSED",
      );
      // All holders requesting must also be withheld, even for a large group.
      await db.query(
        "UPDATE primary_ticket_assistance SET assistance_mask=1; INSERT INTO primary_ticket_assistance SELECT 'o'||n,1 FROM generate_series(7,11)n; UPDATE resale_ticket_assistance SET assistance_mask=1",
      );
      assert.equal(
        (await readReportMetrics(db, scope, 100n, 100n)).assistanceBand,
        "SUPPRESSED",
      );
      const empty = await readReportMetrics(
        db,
        { ...scope, eventUuid: "none" },
        100n,
        0n,
      );
      assert.equal(empty.issued, 0);
      assert.equal(empty.completedResales, 0);
      assert.equal(empty.entries, 0);
      assert.equal(empty.assistanceBand, "SUPPRESSED");
    } finally {
      await db.query("ROLLBACK");
      db.release();
      await pool.end();
    }
  },
);
